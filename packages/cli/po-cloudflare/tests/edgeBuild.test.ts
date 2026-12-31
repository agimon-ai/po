// Phase 1 proof: the Worker build, tsc and vitest each pick `.edge` variants, and the
// bundle gate fails on a banned import with the importer chain.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { PluginMarketplaceCatalog } from '@agimon-ai/po-core/apiContracts';
import { PoHeadlessHost, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { PO_OPERATION_REVIEWERS_CONTRACT } from '@agimon-ai/po-core/operationHook';
import { PoServerScope, createPoServerHost } from '@agimon-ai/po-core/serverPlugin';
import { HeadlessHost } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { build } from 'tsdown';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { buildComposition, bundleResources, edgeInputOptions, selectedPackages, workspaceSources } from '../edgeBuild';
import { COMPOSED_PACKAGES } from '../src/composition/composedPackages';
import { runtimePluginPackages, type RuntimePlugin } from '../src/composition/runtimePlugins';

const fixtures = path.resolve(import.meta.dirname, 'fixtures');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-build-'));

afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

async function edgeBuild(entry: string, outDir: string, external: string[] = []): Promise<void> {
  const options = edgeInputOptions([]);
  await build({
    entry: { entry },
    outDir,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...options,
    inputOptions: { ...options.inputOptions, external },
  });
}

it.each([
  'better-sqlite3',
  'drizzle-kit',
  'sqlite3',
  'pg-native',
  'pg',
  '@libsql/client',
  'sharp',
  'sharp/lib/index.js',
  '@agimon-ai/po-pi-extension',
])('rejects Node-only import %s in Worker builds', async (specifier) => {
  const dir = fs.mkdtempSync(path.join(out, 'native-'));
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(entry, 'import ' + JSON.stringify(specifier) + ';');
  await expect(edgeBuild(entry, path.join(dir, 'dist'))).rejects.toThrow('Node-only package');
});

it.each([
  '@agimon-ai/po-db-postgres',
  '@agimon-ai/po-db-postgres/schema',
  '@agimon-ai/po-approval/extensions/models.postgres',
  '@agimon-ai/po-approval/extensions/migrations.postgres',
  '../../../packages/foundations/po-approval/generated/migrations.postgres',
  'drizzle-orm/pg-core',
  'drizzle-orm/node-postgres',
  '@electric-sql/pglite',
])('rejects a PostgreSQL leak through %s', async (specifier) => {
  const dir = fs.mkdtempSync(path.join(out, 'postgres-'));
  const entry = path.join(dir, 'entry.ts');
  // Reached through a dynamic import, as a lazily loaded dialect would be.
  fs.writeFileSync(path.join(dir, 'lazy.ts'), 'export * from ' + JSON.stringify(specifier) + ';');
  fs.writeFileSync(entry, "export const load = () => import('./lazy');");
  await expect(edgeBuild(entry, path.join(dir, 'dist'))).rejects.toThrow(/PostgreSQL module[\s\S]+lazy\.ts/u);
});

it('loads the portable Help entry in workerd', async () => {
  const { createTestHarness } = await import('wrangler');
  const entry = path.join(out, 'help.ts');
  const root = path.join(out, 'help-worker');
  fs.writeFileSync(
    entry,
    "import { DefaultHelpActivationService } from '@agimon-ai/po-help';" +
      'export default { fetch() { return new Response(typeof DefaultHelpActivationService); } };',
  );
  await edgeBuild(entry, root);
  fs.writeFileSync(
    path.join(root, 'wrangler.json'),
    JSON.stringify({
      name: 'help-edge-test',
      main: 'entry.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat'],
    }),
  );
  const server = createTestHarness({ root, workers: [{ configPath: 'wrangler.json' }] });
  try {
    await server.listen();
    expect(await (await server.fetch('/')).text()).toBe('function');
  } finally {
    await server.close();
  }
}, 60000);
describe('offline plugin selection', () => {
  const selectionFile = path.join(out, 'plugins.json');
  const select = (value: unknown) => {
    fs.writeFileSync(selectionFile, JSON.stringify(value));
    return selectedPackages(selectionFile);
  };

  it('omits the personal exclusions from both inventories without changing the full build', async () => {
    const personal = await buildComposition(undefined, { personal: true });
    const full = selectedPackages();
    for (const name of ['voice', 'style-system', 'workflow', 'log']) {
      const id = '@agimon-ai/po-' + name;
      expect(personal.serverPackages).not.toContain(id);
      expect(personal.webPackages).not.toContain(id);
      expect(personal.contentRevisions).not.toHaveProperty(id);
      expect(full).toContain(id);
    }
    expect(personal.serverPackages).toContain('@agimon-ai/po-codemode');
  });

  it('canonicalizes layers but binds the exact selection bytes and Nx input at the same path', async () => {
    const digest = () =>
      execFileSync(process.execPath, [path.join(import.meta.dirname, '../scripts/selectionDigest.mjs')], {
        env: { ...process.env, PO_CLOUDFLARE_PERSONAL: undefined, PO_PLUGIN_SELECTION: selectionFile },
        encoding: 'utf8',
      }).trim();
    const packages = select(['template', 'team', 'template']);
    const before = await buildComposition(selectionFile);
    expect(before.layers).toEqual(['team', 'template']);
    expect(before.webPackages).toEqual(packages);
    expect(before.serverPackages).not.toContain('@agimon-ai/po-template-elegant');
    expect(Object.keys(before.contentRevisions)).toEqual(packages);
    expect(before.selectionSha256).toBe(digest());
    fs.appendFileSync(selectionFile, ' ');
    const after = await buildComposition(selectionFile);
    expect(after.selectionSha256).toBe(digest());
    expect(after.selectionSha256).not.toBe(before.selectionSha256);
    expect(after).toEqual({ ...before, selectionSha256: digest() });
  });

  it('keeps foundations while selecting only complete admitted layers', () => {
    const none = select([]);
    expect(none).toContain('@agimon-ai/po-config');
    expect(none).not.toContain('@agimon-ai/po-team');
    expect(none).not.toContain('@agimon-ai/po-backdrop-bamboo');
    const selected = select(['team', 'web-search', 'template']);
    expect(selected).toContain('@agimon-ai/po-team');
    expect(selected).toContain('@agimon-ai/po-web-search');
    expect(selected).toContain('@agimon-ai/po-template-elegant');
    expect(selected).not.toContain('@agimon-ai/po-template-3d');
    expect(selected).not.toContain('@agimon-ai/po-calendar');
    const studio3d = select(['template-3d']);
    expect(studio3d).toContain('@agimon-ai/po-template-3d');
    expect(studio3d).not.toContain('@agimon-ai/po-template-elegant');
    const guidance = select(['model-guidance']);
    expect(guidance).toContain('@agimon-ai/po-model-guidance');
    expect(guidance).not.toContain('@agimon-ai/po-gateway');
    expect(() => select(['llm'])).toThrow('not admitted');
    expect(() => select(['team', 'llm'])).toThrow(/gateway.*model-guidance/);
    expect(() => select(['not-real'])).toThrow('not admitted');
    expect(() => select({ layers: ['team'] })).toThrow('JSON array');
    expect(() => select([1])).toThrow('JSON array');
  });

  it('omits excluded executable imports and resources from the generated modules', async () => {
    const moduleText = async (packages: string[], id: string) => {
      const plugin = bundleResources(packages);
      const load = plugin.load as unknown as (this: { addWatchFile(): void }, id: string) => Promise<string> | string;
      return await load.call({ addWatchFile() {} }, id);
    };
    // Exercise selection with just the packages under test, not repeated content hashing of all foundations.
    const teamPackage = '@agimon-ai/po-team';
    const none = select([]).filter((name) => name === teamPackage);
    const team = select(['team']).filter((name) => name === teamPackage);
    const serverModule = await moduleText(team, 'virtual:po-server-packages');
    const revisions = JSON.parse(serverModule.match(/contentRevisions = (.*?);/)![1]!);
    expect(Object.hasOwn(revisions, '@agimon-ai/po-team')).toBe(true);
    expect(
      Object.values(revisions).every(
        (revision) => revision === null || (typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)),
      ),
    ).toBe(true);
    expect(await moduleText(team, 'virtual:po-server-packages')).toBe(serverModule);
    expect(await moduleText(none, 'virtual:po-server-packages')).not.toContain('@agimon-ai/po-team');
    expect(serverModule).toContain('@agimon-ai/po-team/extensions/server');
    expect(await moduleText(none, '\0virtual:po-bundle')).not.toContain('/bundle/po-team/');
    expect(await moduleText(team, '\0virtual:po-bundle')).toContain('/bundle/po-team/');
    const templates = select(['template', 'template-3d']).filter((name) => name.startsWith('@agimon-ai/po-template-'));
    expect(templates).toContain('@agimon-ai/po-template-elegant');
    expect(templates).toContain('@agimon-ai/po-template-3d');
    expect(await moduleText(templates, 'virtual:po-server-packages')).not.toContain('po-template');
  });

  it('bundles catalogs only for selected packages and selected language packs', async () => {
    const load = async (packages: string[]) => {
      const plugin = bundleResources(packages);
      const loadModule = plugin.load as unknown as (
        this: { addWatchFile(file: string): void },
        id: string,
      ) => Promise<string>;
      const watched = new Set<string>();
      const context = { addWatchFile: (file: string) => watched.add(file) };
      const source = await loadModule.call(context, 'virtual:po-server-packages');
      expect(source).not.toContain('packageLocales');
      const tables = await loadModule.call(context, 'virtual:po-package-locales');
      const url = (text: string) => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64');
      const { localePacks: packs } = await import(/* @vite-ignore */ url(source));
      const { packageLocales: catalogs } = await import(/* @vite-ignore */ url(tables));
      return { packs, catalogs, watched };
    };
    const team = '@agimon-ai/po-team';
    const zh = '@agimon-ai/po-lang-zh';
    const selected = await load([team, zh]);
    expect(selected.packs).toEqual({ [zh]: 'zh-CN' });
    const catalogFile = [...selected.watched].find((file) => file.endsWith('/po-team/locales/zh-CN.json'));
    expect(catalogFile).toBeDefined();
    expect(selected.catalogs).toEqual({ [team]: { 'zh-CN': JSON.parse(fs.readFileSync(catalogFile!, 'utf8')) } });
    const viPack = '@agimon-ai/po-lang-vi';
    const both = await load([team, zh, viPack]);
    expect(both.catalogs).toEqual({
      [team]: { ...selected.catalogs[team], ...(await load([team, viPack])).catalogs[team] },
    });
    expect(Object.keys(both.catalogs[team])).toHaveLength(2);
    expect(await load([team])).toMatchObject({ packs: {}, catalogs: {} });
    expect(await load([zh])).toMatchObject({ packs: { [zh]: 'zh-CN' }, catalogs: {} });
  });
});

describe('runtime operation hook dispatch', () => {
  async function mounted(call: RuntimePlugin['call']) {
    const notices = vi.fn();
    const packages = await runtimePluginPackages(
      [
        {
          name: 'policy',
          hooks: ['operation_before', 'operation_after'],
          tools: [{ name: 'send', description: 'Sends.', parameters: { type: 'object' } }],
          call,
        },
      ],
      notices,
      () => undefined,
    );
    const scope = await PoServerScope.open('session');
    const server = createPoServerHost({
      scope: 'session',
      context: { scope: 'session', sessionId: 's', onNotice: notices },
    });
    await scope.serve({ host: server, platform: createNodePlatform() });
    await scope.bind(PO_OPERATION_REVIEWERS_CONTRACT, {
      lint: {
        sessionId: 's',
        review: vi.fn(),
        toJSON: () => {
          throw new Error('Live service serialized');
        },
      },
    } as unknown as typeof PO_OPERATION_REVIEWERS_CONTRACT.Service);
    let tools: readonly PoHeadlessTool[] = [];
    const errors = vi.fn();
    const host = new HeadlessHost(scope, {
      candidates: packages.map((entry) => entry.declaration),
      selection: { preset: 'default', activeLayers: [], domains: [] },
      context: (selection) => ({ selection, sessionId: 's' }) as never,
      applyTools: (value) => {
        tools = value;
      },
      applyResources: () => undefined,
      onError: errors,
    });
    host.setAvailableSources(packages.map((entry) => entry.declaration.packageName));
    await scope.bind(PoHeadlessHost, host);
    await scope.install(packages);
    await host.select({});
    return {
      host,
      notices,
      errors,
      direct: () =>
        tools
          .find((tool) => tool.name === 'send')!
          .execute('call', { to: 'ann' }, undefined, undefined, { sessionId: 's', caller: 'main' } as never),
      close: async () => {
        await scope.dispose();
        server.dispose();
      },
    };
  }

  it('mounts remote hooks on real direct-tool and code-mode dispatch, with patches, metadata and no rich context', async () => {
    const seen: Record<string, unknown>[] = [];
    const effects = vi.fn();
    const test = await mounted(async (request) => {
      if (request.kind === 'tool') {
        effects(request.input);
        return 'sent';
      }
      const event = request.event as Record<string, unknown>;
      seen.push(event);
      return request.index === 0
        ? { args: [{ to: 'bob' }], meta: { checked: true }, notes: ['before'] }
        : {
            result:
              event.operation && (event.operation as { kind: string }).kind === 'tool'
                ? { content: [{ type: 'text', text: 'reviewed' }] }
                : 'reviewed',
            notes: ['after'],
          };
    });
    try {
      expect(await test.direct()).toMatchObject({
        content: [{ text: 'reviewed' }, { text: 'before' }, { text: 'after' }],
      });
      expect(effects).toHaveBeenCalledWith({ to: 'bob' });
      const result = await test.host.runOperation(
        {
          operation: { kind: 'codemode', name: 'mail.send' },
          callId: 'member',
          args: [{ to: 'ann' }],
          recheck: async () => true,
          capture: async () => undefined,
          evidence: async () => ({ artifacts: [], unavailable: false }),
          validateArgs: () => undefined,
        },
        async (args) => {
          effects(args);
          return 'sent';
        },
      );
      expect(result).toMatchObject({ status: 'executed', value: 'reviewed', notes: ['before', 'after'] });
      expect(seen).toHaveLength(4);
      expect(seen[1]).toMatchObject({ outcome: 'executed', beforeMeta: { checked: true }, args: [{ to: 'bob' }] });
      for (const event of seen)
        for (const field of ['lint', 'validateArgs', 'recheck', 'capture', 'evidence'])
          expect(event).not.toHaveProperty(field);
      expect(test.errors).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it.each([
    'bad',
    [],
    { approval: { requirement: 'human', pin: 'x' } },
    { args: {} },
    { block: { reason: 42 } },
    { terminate: 'yes' },
    { notes: [42] },
    { meta: [] },
  ])('blocks invalid JSON operation responses instead of failing open: %j', async (invalid) => {
    const effect = vi.fn();
    const test = await mounted(async (request) => (request.kind === 'hook' ? invalid : effect()));
    try {
      const result = await test.host.runOperation(
        {
          operation: { kind: 'codemode', name: 'mail.send' },
          callId: 'c',
          args: [],
        },
        async () => {
          effect();
          return 'sent';
        },
      );
      expect(result).toMatchObject({ status: 'blocked', code: 'operation/runtime-plugin-failed' });
      expect(effect).not.toHaveBeenCalled();
      expect(test.notices).toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it('reports transport failures before and after effects, and preserves explicit blocks and termination', async () => {
    let before: unknown = { block: { reason: 'No', code: 'policy/no', terminate: true } };
    const test = await mounted(async (request) => {
      if (request.kind === 'tool') return 'sent';
      if (request.index === 0 && before !== undefined) return before;
      throw new Error('Worker unavailable');
    });
    const effect = vi.fn(async () => 'sent');
    const call = () =>
      test.host.runOperation({ operation: { kind: 'codemode', name: 'send' }, callId: 'c', args: [] }, effect);
    try {
      expect(await call()).toMatchObject({ status: 'blocked', reason: 'No', code: 'policy/no', terminate: true });
      before = undefined;
      expect(await call()).toMatchObject({ status: 'blocked', code: 'operation/runtime-plugin-failed' });
      expect(effect).not.toHaveBeenCalled();
      before = {};
      expect(await call()).toMatchObject({ status: 'executed', failureCode: 'operation/runtime-plugin-failed' });
      expect(effect).toHaveBeenCalledOnce();
    } finally {
      await test.close();
    }
  });
});

describe('edge build', () => {
  it('measures runtime proxy implementations, changes their identity with emitted code, and refuses unmeasured plugins', async () => {
    const entry = path.join(out, 'runtime-revision.ts');
    const helper = path.resolve(import.meta.dirname, '../src/composition/runtimePlugins.ts');
    const compile = async (version: number) => {
      fs.writeFileSync(
        entry,
        `
        import { runtimePluginPackages } from ${JSON.stringify(helper)};
        export async function probe() {
          const base = { hooks: [], tools: [], call: async () => ${version} };
          const packages = await runtimePluginPackages([
            { ...base, name: 'measured', contentRevision: '${'a'.repeat(64)}' },
            { ...base, name: 'unmeasured' },
          ], () => {}, () => {});
          return packages.map(entry => entry.declaration.contentRevision);
        }
      `,
      );
      const directory = path.join(out, `runtime-revision-${version}`);
      await edgeBuild(entry, directory);
      const module = await import(pathToFileURL(path.join(directory, 'entry.js')).href);
      return (await module.probe()) as (string | null)[];
    };
    const first = await compile(1);
    expect(first).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/), null, expect.stringMatching(/^[a-f0-9]{64}$/)]);
    const second = await compile(2);
    expect(second[0]).not.toBe(first[0]);
    expect(second[1]).toBeNull();
    expect(second[2]).not.toBe(first[2]);
  });

  it('rewrites literal CJS builtin requires to workerd ESM imports', async () => {
    const entry = path.join(out, 'cjs-entry.cjs');
    fs.writeFileSync(
      entry,
      `const crypto = require('node:crypto'); exports.digest = crypto.createHash('sha256').update('identity').digest('hex');`,
    );
    const outDir = path.join(out, 'cjs-builtin');
    await edgeBuild(entry, outDir);
    const file = path.join(
      outDir,
      fs.readdirSync(outDir).find((name) => name.startsWith('entry.'))!,
    );
    const code = fs.readFileSync(file, 'utf8');
    expect(code).toContain('import * as __poBuiltin');
    expect(code).not.toContain('__require("node:crypto")');
    const module = (await import(file)) as { default: { digest: string } };
    expect(module.default.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rolldown picks x.edge.ts and dir/index.edge.ts', async () => {
    const outDir = path.join(out, 'variants');
    await edgeBuild(path.join(fixtures, 'variants/entry.ts'), outDir);
    const [file] = fs.readdirSync(outDir).filter((f) => f.startsWith('entry.'));
    const mod = await import(path.join(outDir, file as string));
    expect(mod.picked).toBe('edge/edge');
    expect(mod.narrationLimit).toBe(4_096);
  });

  it('tsc picks the .edge variants through moduleSuffixes', () => {
    // entry.ts only typechecks when both imports resolve to the string-typed edge files.
    execFileSync('pnpm', ['exec', 'tsc', '-p', path.join(fixtures, 'edgeTsc/tsconfig.json')], { stdio: 'pipe' });
  });

  it('gates original specifiers first, then resolves the generated host entry', () => {
    const names = edgeInputOptions([]).plugins.map((plugin) => (plugin as { name: string }).name);
    expect(names.slice(0, 2)).toEqual(['po-edge-gate', 'po-host-entry']);
  });

  it('fails on a banned host import and prints the importer chain', async () => {
    const error = await edgeBuild(path.join(fixtures, 'banned/entry.ts'), path.join(out, 'banned')).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain('host-capability module "node:fs"');
    expect(error?.message).toMatch(/banned\/helper\.ts\s+<- .*banned\/entry\.ts/);
  });

  it.each([
    ['node:fs', 'host-capability module'],
    ['readline/promises', 'host-capability module'],
    ['@agimon-ai/po-host-node/subpath', 'Node-only package'],
    ['unbundled-driver/native', 'Unsupported Worker external'],
  ])('rejects a dynamic import externalized before resolution: %s', async (source, reason) => {
    const entry = path.join(out, 'external-entry.ts');
    fs.writeFileSync(entry, `export const load = () => import('${source}');`);
    await expect(edgeBuild(entry, path.join(out, 'external'), [source])).rejects.toThrow(reason);
  });

  it.each(['yauzl/index.js', 'yauzl/fd-slicer.js', 'yazl/index.js'])(
    'rejects filesystem access from legacy ZIP importer %s',
    async (importer) => {
      const entry = path.join(out, 'node_modules', importer);
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, `export const read = () => require('fs').stat('file');`);
      await expect(edgeBuild(entry, path.join(out, 'archive'))).rejects.toThrow('host-capability module "fs"');
    },
  );

  it('bundles portable ZIP writing and bounded reading without filesystem imports', async () => {
    const entry = path.join(out, 'archive.ts');
    const dest = path.join(out, 'portable-archive');
    const author = path.resolve(
      import.meta.dirname,
      '../../../foundations/po-author/src/services/structuredDocuments/ooxmlArchive.shared.ts',
    );
    fs.writeFileSync(
      entry,
      `
      import { writeOoxmlArchive } from ${JSON.stringify(author)};
      import { readBoundedZip } from '@agimon-ai/po-domain/agentArchive';
      export async function roundTrip() {
        const entry = { name: 'test.txt', data: new TextEncoder().encode('portable'), compressionMethod: 8 };
        const bytes = await writeOoxmlArchive({ entries: [entry], byName: new Map([[entry.name, entry]]) }, new Map());
        const members = [];
        for await (const member of readBoundedZip(bytes)) members.push([member.path, new TextDecoder().decode(member.bytes)]);
        return members;
      }
    `,
    );
    await edgeBuild(entry, dest);
    const file = path.join(dest, 'entry.js');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('node:fs');
    const { roundTrip } = await import(pathToFileURL(file).href);
    expect(await roundTrip()).toEqual([['test.txt', 'portable']]);
  });

  it('keeps the SAML fs exemption local to the reviewed importer', async () => {
    const dir = path.join(out, 'node_modules/samlify/build/src');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'metadata.js'), `export * from 'fs';`);
    const entry = path.join(out, 'saml-entry.ts');
    fs.writeFileSync(entry, `export * from './node_modules/samlify/build/src/metadata.js'; export * from 'node:fs';`);
    await expect(edgeBuild(entry, path.join(out, 'saml'), ['node:fs'])).rejects.toThrow(
      /host-capability module "node:fs"[\s\S]*saml-entry\.ts/,
    );
  });

  it('bundles federation from both public entries without the Node roster link', async () => {
    const entry = path.join(out, 'federation-entry.ts');
    const outDir = path.join(out, 'federation-entry');
    fs.writeFileSync(
      entry,
      `
      import { normalizeFederationOperations as core } from '@agimon-ai/po-core';
      import { normalizeFederationOperations as mesh } from '@agimon-ai/po-mesh/federation';
      export const forwarded = core === mesh;
    `,
    );
    await edgeBuild(entry, outDir);
    const [file] = fs.readdirSync(outDir).filter((name) => name.startsWith('entry.'));
    expect((await import(path.join(outDir, file!))).forwarded).toBe(true);
  });

  it('bundles portable roster links without Node crypto', async () => {
    const entry = path.join(out, 'portable-entry.ts');
    fs.writeFileSync(entry, "export * from '@agimon-ai/po-mesh/rosterPeerLink';");
    const root = path.join(out, 'portable-roster');
    await edgeBuild(entry, root);
    const code = fs
      .readdirSync(root)
      .map((name) => fs.readFileSync(path.join(root, name), 'utf8'))
      .join('');
    expect(code).toContain('createRosterPeerLink');
    expect(code).toContain('subtle.deriveBits');
    expect(code).not.toMatch(/['"](?:node:)?crypto['"]|services\/nodeSealedChannel|createECDH/);
  });

  it('rejects the Node sealed channel and reports its importer chain', async () => {
    const entry = path.join(out, 'channel-node-entry.ts');
    fs.writeFileSync(entry, `export * from './channel-node-helper';`);
    fs.writeFileSync(
      path.join(out, 'channel-node-helper.ts'),
      `export * from '@agimon-ai/po-web-security/nodeSealedChannel';`,
    );
    await expect(edgeBuild(entry, path.join(out, 'channel-node'))).rejects.toThrow(
      /Node-only package "@agimon-ai\/po-web-security\/nodeSealedChannel"[\s\S]*channel-node-helper\.ts\s+<- .*channel-node-entry\.ts/,
    );
  });

  it('fails on the Node Pi extension server subpath', async () => {
    const entry = path.join(out, 'pi-extension-entry.ts');
    fs.writeFileSync(entry, `export * from '@agimon-ai/po-pi-extension/extensions/server';`);
    await expect(edgeBuild(entry, path.join(out, 'piExtension'))).rejects.toThrow(
      'Node-only package "@agimon-ai/po-pi-extension"',
    );
  });

  it('fails on the Node SQLite driver', async () => {
    const entry = path.join(out, 'sqlite-node-entry.ts');
    fs.writeFileSync(entry, `export { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';`);
    const error = await edgeBuild(entry, path.join(out, 'sqliteNode')).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain('Node-only package "@agimon-ai/po-host-node"');
  });
});

describe('history recovery gate', () => {
  it('bundles the history engine and the autocompact session server without Node-only history helpers', async () => {
    const entry = path.join(out, 'history-entry.ts');
    const outDir = path.join(out, 'history-entry');
    fs.writeFileSync(
      entry,
      `
      import { searchSessionHistory, sliceLines } from '@agimon-ai/po-session/historyQuery';
      export const engine = typeof searchSessionHistory === 'function' && sliceLines('a\\nb', { lineLimit: 1 }).nextLineOffset;
    `,
    );
    await edgeBuild(entry, outDir);
    const [file] = fs.readdirSync(outDir).filter((name) => name.startsWith('entry.'));
    const bundle = fs.readFileSync(path.join(outDir, file!), 'utf8');
    expect(bundle).not.toContain('sqliteTranscriptReader');
    expect(bundle).not.toContain('sessionWorkspaceMove');
    expect((await import(path.join(outDir, file!))).engine).toBe(1);
    await edgeBuild(
      path.resolve(import.meta.dirname, '../../../foundations/po-autocompact/generated/server.ts'),
      path.join(out, 'autocompactServer'),
    );
  }, 180_000);
});

describe('session peer gate', () => {
  it('bundles the real session server and its sealed peer routes without host capabilities', async () => {
    await edgeBuild(
      path.resolve(import.meta.dirname, '../../../foundations/po-network/generated/server.ts'),
      path.join(out, 'sessionPeer'),
    );
  }, 180_000);
});

describe('session manager gate', () => {
  // Phase 3 proof: the real session manager, hub and protocol bundle for a Worker without host modules.
  it('bundles the session manager, hub, protocol and package loader through the edge gate', async () => {
    const outDir = path.join(out, 'sessionManager');
    await edgeBuild(path.join(fixtures, 'sessionManager/entry.ts'), outDir);
    const bundle = fs
      .readdirSync(outDir)
      .map((file) => fs.readFileSync(path.join(outDir, file), 'utf8'))
      .join('\n');
    const imports = new Set([...bundle.matchAll(/from "(node:[^"]+)"/gu)].map((match) => match[1]));
    expect([...imports]).toEqual([]);
    expect(bundle).not.toMatch(/from "@earendil-works\/pi-coding-agent/u);
    // The host itself is inlined, not left external.
    expect(bundle).toContain('function createHeadlessSessionManager(');
  }, 180_000);
});

describe('provider auth gate', () => {
  it('bundles the provider auth owner and its routes through the edge gate', async () => {
    const entry = path.join(out, 'provider-auth-entry.ts');
    fs.writeFileSync(entry, `export * from '@agimon-ai/po-core/providerAuth';`);
    const outDir = path.join(out, 'providerAuth');
    await edgeBuild(entry, outDir);
    const bundle = fs
      .readdirSync(outDir)
      .map((file) => fs.readFileSync(path.join(outDir, file), 'utf8'))
      .join('\n');
    const imports = new Set([...bundle.matchAll(/from "(node:[^"]+)"/gu)].map((match) => match[1]));
    // fs, child_process and readline are the Anthropic SDK modules admitted in UNREACHABLE.
    expect([...imports].sort()).toEqual([
      'node:child_process',
      'node:crypto',
      'node:fs',
      'node:fs/promises',
      'node:path',
      'node:readline',
      'node:stream',
      'node:util',
    ]);
    expect(bundle).toContain('function createProviderAuthOwner(');
  }, 180_000);
});

describe('OAuth flow gate', () => {
  it('bundles the OAuth flows with a loopback server that refuses to start', async () => {
    const outDir = path.join(out, 'oauthFlows');
    await edgeBuild(path.join(fixtures, 'oauthFlows/entry.ts'), outDir);
    const bundle = fs
      .readdirSync(outDir)
      .map((file) => fs.readFileSync(path.join(outDir, file), 'utf8'))
      .join('\n');
    expect(bundle).not.toMatch(/from "node:http"/u);
    expect(bundle).toContain('No loopback OAuth callback server on the edge');
    expect(bundle).toContain('registerBundledOAuthFlowLoaders');
  }, 180_000);
});

describe('Worker gate', () => {
  it('keeps the Durable Object providers when no optional plugin layers are selected', async () => {
    const selection = path.join(out, 'no-layers.json');
    fs.writeFileSync(selection, '[]');
    const composed = selectedPackages(selection);
    expect(composed).not.toContain('@agimon-ai/po-calendar');
    expect(composed).not.toContain('@agimon-ai/po-auth-server');
    const outDir = path.join(out, 'worker-no-layers');
    await build({
      entry: { worker: path.resolve(import.meta.dirname, '../src/bin/worker.ts') },
      outDir,
      config: false,
      clean: true,
      dts: false,
      format: 'esm',
      platform: 'neutral',
      logLevel: 'silent',
      ...edgeInputOptions(composed),
    });
    const bundle = fs
      .readdirSync(outDir)
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(outDir, file), 'utf8'))
      .join('\n');
    expect(bundle).toContain('function createCalendarCloudAuthority');
    expect(bundle).toContain('function createIdentityHome');
    expect(bundle).not.toContain('po_wasm_bg.wasm');
  }, 300_000);

  // The deployed artifact: every composed package through the edge gate, as `po-cloudflare:build` runs it.
  it('bundles the real Worker with the Photon wasm and only portable or exempt node modules', async () => {
    const outDir = path.join(out, 'worker');
    await build({
      entry: { worker: path.resolve(import.meta.dirname, '../src/bin/worker.ts') },
      outDir,
      config: false,
      clean: true,
      dts: false,
      format: 'esm',
      platform: 'neutral',
      logLevel: 'silent',
      ...edgeInputOptions(COMPOSED_PACKAGES),
    });
    const files = fs.readdirSync(outDir);
    expect(files).toContain('photon_rs_bg.wasm');
    const bundle = files
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(outDir, file), 'utf8'))
      .join('\n');
    const imports = new Set([...bundle.matchAll(/from "(node:[^"]+)"/gu)].map((match) => match[1]));
    // fs, child_process and readline come only from the third-party modules admitted in UNREACHABLE.
    expect([...imports].filter((name) => !PORTABLE_NODE.has(name!)).sort()).toEqual([
      'node:child_process',
      'node:fs',
      'node:fs/promises',
      'node:readline',
    ]);
    expect(bundle).not.toMatch(/from "@earendil-works\/pi-coding-agent/u);
    // Check plugin implementations, not package names or host-side contracts.
    expect(bundle).toContain('Image generation requires the owning session.');
    expect(bundle).toContain('Portable design requires PO_FS_CONTRACT.');
    // po-browse composes only its edge entry: none of browse-tool or its Playwright driver.
    expect(bundle).toContain('Browser namespace belongs to another session.');
    expect(bundle).not.toMatch(/po-browse-tool|playwright-core|patchright/u);
    // Only the SQLite half of every composed owner ships. Rolldown names each inlined module in a comment, so this reads
    // what was emitted, not template text that mentions a dialect.
    const modules = [...bundle.matchAll(/^\/\/ (?:#region )?(\S+\.[cm]?[jt]sx?)$/gmu)].map((match) => match[1]!);
    for (const kind of ['models', 'migrations'])
      expect(modules.some((file) => file.endsWith(`/po-approval/dist/extensions/${kind}.sqlite.mjs`))).toBe(true);
    expect(
      modules.filter((file) =>
        /(?:models|migrations|schema)\.postgres|po-db-postgres\/|\/(?:pg|pg-[a-z-]+|pglite)\//u.test(file),
      ),
    ).toEqual([]);
    // Statements only: bundled scaffold templates quote PostgreSQL imports inside strings.
    const statements = [...bundle.matchAll(/^(?:import|export)\b[^\n]*\bfrom "([^"]+)";?$/gmu)].map(
      (match) => match[1]!,
    );
    expect(statements.length).toBeGreaterThan(0);
    expect(
      statements.filter((source) =>
        /^(?:pg|pg-[a-z-]+|@electric-sql\/pglite|@agimon-ai\/po-db-postgres)(?:\/|$)/u.test(source),
      ),
    ).toEqual([]);
    // The generated host entry composes the Cloudflare layer, never the Node host.
    // Bundled scaffold templates may mention it as text, so match an import, inlined source or its definition.
    expect(bundle).not.toMatch(/from "@agimon-ai\/po-host-node|hosts\/po-host-node\/src|function createNodePlatform/u);
  }, 300_000);
});

/** Modules workerd's nodejs_compat provides. */
const PORTABLE_NODE = new Set([
  'node:async_hooks',
  'node:buffer',
  'node:crypto',
  'node:events',
  'node:path',
  'node:stream',
  'node:string_decoder',
  'node:timers',
  'node:url',
  'node:util',
  'node:zlib',
]);
describe('workspaceSources', () => {
  const plugin = workspaceSources();
  const resolve = (source: string) =>
    (plugin.resolveId as (s: string) => string | undefined).call(
      {
        error: (m: string) => {
          throw new Error(m);
        },
      },
      source,
    );

  it('maps workspace subpaths to source entries instead of dist', () => {
    expect(resolve('@agimon-ai/po-di/lifecycle')).toMatch(/core\/po-di\/src\/exports\/lifecycle\.ts$/);
    expect(resolve('@agimon-ai/po-di/transaction')).toMatch(/core\/po-di\/src\/exports\/transaction\.ts$/);
    expect(resolve('@agimon-ai/po-core')).toMatch(/core\/po-core\/src\/exports\/index\.ts$/);
    expect(resolve('@agimon-ai/po-core/headlessHub')).toMatch(/core\/po-core\/src\/server\/headlessHub\.ts$/);
    expect(resolve('@agimon-ai/po-core/serverPlugin')).toMatch(/core\/po-core\/src\/exports\/serverPlugin\.ts$/);
    expect(resolve('@agimon-ai/po-core/telemetry')).toMatch(/core\/po-core\/src\/exports\/telemetry\.ts$/);
    expect(resolve('@agimon-ai/po-session/narration')).toMatch(/core\/po-session\/src\/exports\/narration\.ts$/);
    expect(resolve('@agimon-ai/po-session/historyQuery')).toMatch(/core\/po-session\/src\/exports\/historyQuery\.ts$/);
    expect(resolve('@agimon-ai/po-autocompact/extensions/server')).toMatch(
      /foundations\/po-autocompact\/generated\/server\.ts$/,
    );
    expect(resolve('@agimon-ai/po-network/extensions/server')).toMatch(
      /foundations\/po-network\/generated\/server\.ts$/,
    );
    expect(resolve('tsdown')).toBeUndefined();
  });
});

describe('bundleResources', () => {
  const plugin = bundleResources(['@agimon-ai/po-config']);
  const ctx = { addWatchFile: () => undefined };
  const call = <T>(hook: unknown, ...args: unknown[]): T => (hook as (...a: unknown[]) => T).apply(ctx, args);

  it('serves a composed package prompt from the virtual module', () => {
    expect(call(plugin.resolveId, 'virtual:po-bundle')).toBe('\0virtual:po-bundle');
    const code = call<string>(plugin.load, '\0virtual:po-bundle');
    const files = JSON.parse(code.slice('export default '.length, -1)) as Record<string, string>;
    const skill = files['/bundle/po-config/src/prompts/help-how-to-config/SKILL.md'];
    expect(skill?.length).toBeGreaterThan(0);
  });

  it('excludes repo-local test scripts from template bundles while keeping .liquid templates', () => {
    const scaffold = bundleResources(['@agimon-ai/po-scaffold']);
    const code = call<string>(scaffold.load, '\0virtual:po-bundle');
    const files = JSON.parse(code.slice('export default '.length, -1)) as Record<string, string>;
    expect(files['/bundle/po-scaffold/templates/po-extension/tests/scaffold.test.mjs']).toBeUndefined();
    expect(files['/bundle/po-scaffold/templates/po-extension/scaffold.yaml']?.length).toBeGreaterThan(0);
    expect(
      files['/bundle/po-scaffold/templates/po-extension/tests/contract/packageShape.test.ts.liquid']?.length,
    ).toBeGreaterThan(0);
  });

  it('serves only complete compiled layers without install targets', () => {
    const watched: string[] = [];
    const selected = bundleResources(['@agimon-ai/po-team', '@agimon-ai/po-browse', '@agimon-ai/po-backdrop-bamboo']);
    const code = (selected.load as (id: string) => string).call(
      { addWatchFile: (file: string) => watched.push(file) },
      'virtual:po-plugin-catalog',
    );
    const catalog = JSON.parse(code.slice('export default '.length, -1)) as PluginMarketplaceCatalog;
    expect(call(selected.resolveId, 'virtual:po-plugin-catalog')).toBe('virtual:po-plugin-catalog');
    expect(catalog).toMatchObject({ supportedScopes: ['host'] });
    expect(catalog.layers.map(({ id }) => id)).toEqual(['team', 'browser']);
    expect(catalog.layers[0]).toMatchObject({
      id: 'team',
      packages: ['@agimon-ai/po-team'],
      installed: true,
      installable: false,
    });
    expect(watched).toContain(path.resolve(import.meta.dirname, '../../../../scripts/po-plugin-catalog.json'));
    expect(code).not.toContain('integrity');
  });

  it('does not advertise layers when no packages are composed', () => {
    const empty = bundleResources([]);
    const code = call<string>(empty.load, 'virtual:po-plugin-catalog');
    expect(JSON.parse(code.slice('export default '.length, -1))).toEqual({ layers: [], supportedScopes: ['host'] });
  });

  it('rewrites import.meta.url only inside composed packages', () => {
    const pkgDir = path.resolve(import.meta.dirname, '../../../foundations/po-config');
    const inside = path.join(pkgDir, 'src/x/y.ts');
    expect(call<{ code: string }>(plugin.transform, 'f(import.meta.url)', inside).code).toBe(
      'f("bundle:///po-config/src/x/y.ts")',
    );
    expect(call(plugin.transform, 'f(import.meta.url)', path.join(fixtures, 'variants/x.ts'))).toBeUndefined();
  });
});
