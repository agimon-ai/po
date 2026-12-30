import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import { declaredServerPackagesOf } from '../../../src/schemas/serverPlugin';
import {
  type LiveServerPackageEntry,
  loadServerPackages,
  verifiedParticipantImport,
} from '../../../src/server/serverPackages';
import { bindServerPluginGraph, startupInstallOrder } from '../../../src/server/serverPluginGraph';
const serverPlugin = (name: string) => ({ default: defineEffectServerPlugin({ name }) });

function packageEntry(packageName: string, overrides: Partial<LiveServerPackageEntry> = {}): LiveServerPackageEntry {
  return {
    packageName,
    entry: './src/server.ts',
    module: `/pkgs/${packageName}/dist/server.mjs`,
    url: `file:///pkgs/${packageName}/dist/server.mjs`,
    scopes: ['session', 'workspace'],
    owners: [{ preset: 'code', layer: 'default' }],
    required: false,
    ...overrides,
  };
}

it('binds startup dependencies once and leases a shared module only on demand', async () => {
  const importer = vi.fn(async (url: string) => ({ url }));
  const source = (name: string, provides: string[], injects: string[]) =>
    packageEntry(name, {
      scopes: ['host', 'workspace'],
      serverGraph: {
        version: 1,
        packageName: name,
        entry: 'server',
        modules: {},
        scopes: { workspace: { provides, injects, follows: [], hooks: [] } },
      },
    });
  const reader = source('reader', [], ['svc']);
  const store = source('store', ['svc'], []);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const graph = yield* bindServerPluginGraph([reader, store], importer);
        expect(importer).not.toHaveBeenCalled();
        const results = yield* Effect.promise(() =>
          Promise.all(Array.from({ length: 13 }, () => graph.importer(store.url))),
        );
        expect(new Set(results).size).toBe(1);
        expect(importer).toHaveBeenCalledExactlyOnceWith(store.url);
        const candidates = [
          { name: 'reader', provides: [], injects: ['svc'] },
          { name: 'store', provides: ['svc'], injects: [] },
        ];
        for (let i = 0; i < 13; i++) {
          const declarations = [{ ...reader }, { ...store }];
          for (const item of declarations) graph.admitted(item);
          expect(startupInstallOrder(declarations, candidates)?.order).toEqual(['store', 'reader']);
        }
        expect(startupInstallOrder([reader, store], candidates)).toBeUndefined();
        expect(importer).toHaveBeenCalledTimes(1);
      }),
    ),
  );
});

describe('loadServerPackages', () => {
  it('cannot attest a redirected Voice URL changed during another import', async () => {
    const voice = packageEntry('@agimon-ai/po-voice');
    const redirected = { ...voice, url: 'file:///untrusted.mjs' };
    const loaded = await loadServerPackages('session', {
      entries: [packageEntry('first'), redirected],
      preset: 'code',
      activeLayers: [],
      trustedParticipantSources: new Map([[voice.packageName, { module: voice.module, url: voice.url }]]),
      importer: async (url) => {
        if (url === 'file:///untrusted.mjs') return serverPlugin(voice.packageName);
        redirected.url = voice.url;
        return serverPlugin('first');
      },
    });
    const { plugin, declaration } = loaded.packages[1]!;
    expect(verifiedParticipantImport(plugin, declaration)).toBe(false);
  });

  it('rejects incomplete graphs before import, then recovers at the same URL without poisoning', async () => {
    const importer = vi.fn(async () => serverPlugin('a'));
    const options = { preset: 'code', activeLayers: [], importer, poisoned: new Set<string>() };
    const entry = packageEntry('a', { graphError: 'missing static export' });
    expect((await loadServerPackages('session', { ...options, entries: [entry] })).packages).toEqual([]);
    await expect(
      loadServerPackages('session', { ...options, entries: [{ ...entry, required: true }] }),
    ).rejects.toThrow('missing static export');
    expect(importer).not.toHaveBeenCalled();
    expect(options.poisoned.size).toBe(0);
    const hooks = ['agent_start'];
    const session = { provides: [], injects: [], follows: [], hooks };
    const graph = {
      version: 1 as const,
      packageName: 'a',
      entry: 'dist/server.mjs',
      modules: { 'dist/server.mjs': { sha256: 'a'.repeat(64), imports: [] } },
      scopes: { session },
    };
    const recovered = packageEntry('a', { serverGraph: graph, required: true });
    const result = await loadServerPackages('session', { ...options, entries: [recovered] });
    expect(importer).toHaveBeenCalledExactlyOnceWith(entry.url);
    hooks.push('agent_end');
    expect(result.packages[0]?.declaration.serverGraph?.scopes.session?.hooks).toEqual(['agent_start']);
    await expect(
      loadServerPackages('session', {
        ...options,
        entries: [
          { ...recovered, serverGraph: { ...graph, scopes: { session: { ...session, injects: ['undeclared'] } } } },
        ],
      }),
    ).rejects.toThrow('session.injects mismatch');
  });

  it('imports eligible packages of the scope from their URLs and skips the rest', async () => {
    const importer = vi.fn(async (url: string) => serverPlugin(url));
    const entries = [
      packageEntry('a', { contentRevision: '1234567890abcdef1234567890abcdef' }),
      packageEntry('b', { owners: [{ preset: 'plan', layer: 'default' }] }),
      packageEntry('c', { owners: [{ preset: 'code', layer: 'team' }] }),
      packageEntry('d', { scopes: ['session'] }),
    ];
    const loaded = await loadServerPackages('workspace', {
      entries,
      preset: 'code',
      activeLayers: ['team'],
      importer,
    });
    expect(loaded.packages.map((item) => item.declaration.packageName)).toEqual(['a', 'c']);
    expect(importer.mock.calls.map(([url]) => url)).toEqual([entries[0]!.url, entries[2]!.url]);
    expect(loaded.entries).toBe(entries);
    expect(loaded.packages[0]!.retained).toBeUndefined();
    expect(loaded.packages[0]!.declaration).toBe(entries[0]);
    expect(loaded.packages[0]!.declaration.contentRevision).toBe('1234567890abcdef1234567890abcdef');
    expect(loaded.packages[1]!.declaration.contentRevision).toBeUndefined();
  });

  it('retains ineligible session candidates with their initial eligibility', async () => {
    const loaded = await loadServerPackages('session', {
      entries: [packageEntry('a'), packageEntry('b', { owners: [{ preset: 'plan', layer: 'default' }] })],
      preset: 'code',
      activeLayers: [],
      retainCandidates: true,
      importer: async (url) => serverPlugin(url),
    });
    expect(
      loaded.packages.map((item) => [item.declaration.packageName, item.retained, item.initiallyEligible]),
    ).toEqual([
      ['a', true, true],
      ['b', true, false],
    ]);
  });

  it('throws for an eligible required package and reports any other failure', async () => {
    const onNotice = vi.fn();
    const importer = async (url: string) => {
      if (url.includes('/bad/') || url.includes('/required/')) throw new Error('boom');
      return url.includes('/shape/') ? { default: 42 } : serverPlugin(url);
    };
    const failed: [string, string][] = [];
    const loaded = await loadServerPackages('workspace', {
      entries: [packageEntry('bad'), packageEntry('shape'), packageEntry('ok')],
      preset: 'code',
      activeLayers: [],
      importer,
      onNotice,
      onPackageFailed: (name, reason) => failed.push([name, reason]),
    });
    expect(loaded.packages.map((item) => item.declaration.packageName)).toEqual(['ok']);
    expect(onNotice).toHaveBeenCalledWith("Server package 'bad' could not load (boom)");
    expect(onNotice).toHaveBeenCalledWith(
      "Server package 'shape' could not load (default export is not a server plugin)",
    );
    expect(failed).toEqual([
      ['bad', 'boom'],
      ['shape', 'default export is not a server plugin'],
    ]);
    await expect(
      loadServerPackages('workspace', {
        entries: [packageEntry('required', { required: true })],
        preset: 'code',
        activeLayers: [],
        importer,
      }),
    ).rejects.toThrow("Server package 'required' could not load (boom)");
  });

  it('reports a branded plugin that fails ABI admission instead of loading it', async () => {
    const failed: [string, string][] = [];
    const loaded = await loadServerPackages('workspace', {
      entries: [packageEntry('malformed'), packageEntry('ok')],
      preset: 'code',
      activeLayers: [],
      importer: async (url) =>
        url.includes('/malformed/')
          ? { default: { ...defineEffectServerPlugin({ name: 'm' }), name: '' } }
          : serverPlugin(url),
      onPackageFailed: (name, reason) => failed.push([name, reason]),
    });
    expect(loaded.packages.map((item) => item.declaration.packageName)).toEqual(['ok']);
    expect(failed).toEqual([['malformed', expect.stringMatching(/is not admissible: .*name/s)]]);
  });
});

describe('live import guard', () => {
  it('times out a hanging import, poisons its URL and retries only a new URL', async () => {
    const poisoned = new Set<string>();
    const onNotice = vi.fn();
    const importer = vi.fn(async (url: string): Promise<unknown> =>
      url.includes('/hang/') ? new Promise<never>(() => {}) : serverPlugin(url),
    );
    const load = (entries: LiveServerPackageEntry[]) =>
      loadServerPackages('workspace', {
        entries,
        preset: 'code',
        activeLayers: [],
        importer: async (url) => importer(url),
        importTimeoutMs: 20,
        poisoned,
        onNotice,
      });

    const first = await load([packageEntry('hang'), packageEntry('ok')]);
    expect(first.packages.map((item) => item.declaration.packageName)).toEqual(['ok']);
    expect(onNotice.mock.calls[0]![0]).toMatch(/'hang' could not load \(import timed out after 20 ms\)/);
    expect([...poisoned]).toEqual([packageEntry('hang').url]);

    await load([packageEntry('hang')]);
    expect(importer.mock.calls.filter(([url]) => url.includes('/hang/'))).toHaveLength(1);
    expect(onNotice.mock.calls[1]![0]).toMatch(/skipped: this package content failed to load earlier/);

    const changed = packageEntry('hang', {
      url: 'file:///pkgs/hang-v2/dist/server.mjs',
    });
    importer.mockImplementation(async (url: string) => serverPlugin(url));
    const retried = await load([changed]);
    expect(retried.packages.map((item) => item.declaration.packageName)).toEqual(['hang']);
  });

  it('fails a poisoned required package as a load failure does', async () => {
    const poisoned = new Set([packageEntry('req').url]);
    const importer = vi.fn(async (url: string) => serverPlugin(url));
    await expect(
      loadServerPackages('workspace', {
        entries: [packageEntry('req', { required: true })],
        preset: 'code',
        activeLayers: [],
        importer,
        poisoned,
      }),
    ).rejects.toThrow(/Server package 'req' could not load \(skipped/);
    expect(importer).not.toHaveBeenCalled();
  });

  describe('real ESM transient missing dependencies', () => {
    const liveImportUrl = new URL('../../../src/server/liveImport.ts', import.meta.url).href;
    const runRealEsm = (body: string) => {
      const script = [
        "import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';",
        "import { tmpdir } from 'node:os';",
        "import { join } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        'import { guardedImport } from ' + JSON.stringify(liveImportUrl) + ';',
        "const dir = mkdtempSync(join(tmpdir(), 'po-live-import-'));",
        'const evals = new Map();',
        'globalThis.__poEvals = evals;',
        "const bump = (id) => 'globalThis.__poEvals.set(' + JSON.stringify(id) + ', (globalThis.__poEvals.get(' + JSON.stringify(id) + ') ?? 0) + 1);';",
        'const capture = async (fn) => { try { return { ok: true, value: await fn() }; } catch (error) { return { ok: false, code: error?.code, message: error?.message ?? String(error) }; } };',
        'try {',
        body,
        '} finally { rmSync(dir, { recursive: true, force: true }); }',
      ].join('\n');
      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        cwd: fileURLToPath(new URL('../../..', import.meta.url)),
      });
      return JSON.parse(stdout);
    };

    it('recovers an unchanged consumer after a static missing package dependency is restored', () => {
      const result = runRealEsm(
        [
          "const consumerDir = join(dir, 'po-skill');",
          "const depDir = join(consumerDir, 'node_modules', '@test', 'codemode');",
          "mkdirSync(join(consumerDir, 'dist'), { recursive: true });",
          "mkdirSync(join(depDir, 'dist'), { recursive: true });",
          "writeFileSync(join(consumerDir, 'package.json'), JSON.stringify({ name: 'po-skill', type: 'module' }));",
          "writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: '@test/codemode', type: 'module', exports: { './codemodeContract': './dist/codemodeContract.mjs' } }));",
          "const consumerFile = join(consumerDir, 'dist', 'server.mjs');",
          "writeFileSync(consumerFile, bump('consumer') + \" import { PO_CODEMODE_CONTRACT } from '@test/codemode/codemodeContract'; export default PO_CODEMODE_CONTRACT;\");",
          "const url = pathToFileURL(consumerFile).href + '?v=unchanged-1';",
          'const poisoned = new Set();',
          'const nativeImport = (u) => import(u);',
          'const first = await capture(() => guardedImport(url, nativeImport, { poisoned }));',
          'const poisonedAfterFirst = poisoned.has(url);',
          "const evalsAfterFirst = evals.get('consumer') ?? 0;",
          "writeFileSync(join(depDir, 'dist', 'codemodeContract.mjs'), 'export const PO_CODEMODE_CONTRACT = { version: 1 };');",
          'const second = await capture(() => guardedImport(url, nativeImport, { poisoned }));',
          "console.log(JSON.stringify({ first, poisonedAfterFirst, evalsAfterFirst, second: second.ok ? { ok: true, value: second.value.default } : second, poisonedAfterSecond: poisoned.has(url), evalsAfterSecond: evals.get('consumer') ?? 0 }));",
        ].join('\n'),
      );

      expect(result.first).toMatchObject({ ok: false, code: 'ERR_MODULE_NOT_FOUND' });
      expect(result.poisonedAfterFirst).toBe(false);
      expect(result.evalsAfterFirst).toBe(0);
      expect(result.second).toEqual({ ok: true, value: { version: 1 } });
      expect(result.poisonedAfterSecond).toBe(false);
      expect(result.evalsAfterSecond).toBe(1);
    });

    it('poisons a dynamic missing import thrown during module evaluation', () => {
      const result = runRealEsm(
        [
          "const entry = join(dir, 'dynamic.mjs');",
          "writeFileSync(entry, bump('dynamic') + \" await import('./missing.mjs'); export default 1;\");",
          "const url = pathToFileURL(entry).href + '?v=unchanged-2';",
          'const poisoned = new Set();',
          'let calls = 0;',
          'const importer = (u) => { calls += 1; return import(u); };',
          'const first = await capture(() => guardedImport(url, importer, { poisoned }));',
          'const poisonedAfterFirst = poisoned.has(url);',
          "writeFileSync(join(dir, 'missing.mjs'), 'export const recovered = true;');",
          'const second = await capture(() => guardedImport(url, importer, { poisoned }));',
          "console.log(JSON.stringify({ first, poisonedAfterFirst, second, calls, evals: evals.get('dynamic') ?? 0 }));",
        ].join('\n'),
      );

      expect(result.first).toMatchObject({ ok: false, code: 'ERR_MODULE_NOT_FOUND' });
      expect(result.poisonedAfterFirst).toBe(true);
      expect(result.second).toMatchObject({ ok: false, message: expect.stringMatching(/^skipped:/) });
      expect(result.calls).toBe(1);
      expect(result.evals).toBe(1);
    });

    it('never replays evaluated code when a dynamic import fails to statically link a subgraph', () => {
      const result = runRealEsm(
        [
          "const sub = join(dir, 'sub.mjs');",
          "const entry = join(dir, 'entry.mjs');",
          "writeFileSync(sub, bump('sub') + \" import './missing.mjs'; export const ok = true;\");",
          "writeFileSync(entry, bump('entry') + \" await import('./sub.mjs'); export default 1;\");",
          "const url = pathToFileURL(entry).href + '?v=unchanged-3';",
          'const poisoned = new Set();',
          'const nativeImport = (u) => import(u);',
          'const first = await capture(() => guardedImport(url, nativeImport, { poisoned }));',
          "writeFileSync(join(dir, 'missing.mjs'), 'export const recovered = true;');",
          'const second = await capture(() => guardedImport(url, nativeImport, { poisoned }));',
          "console.log(JSON.stringify({ first, second, entryEvals: evals.get('entry') ?? 0, subEvals: evals.get('sub') ?? 0 }));",
        ].join('\n'),
      );

      expect(result.first).toMatchObject({ ok: false, code: 'ERR_MODULE_NOT_FOUND' });
      expect(result.second).toMatchObject({ ok: false, code: 'ERR_MODULE_NOT_FOUND' });
      expect(result.entryEvals).toBe(1);
      expect(result.subEvals).toBe(0);
    });

    it('preserves poisoning for module evaluation errors', () => {
      const result = runRealEsm(
        [
          "const entry = join(dir, 'throws.mjs');",
          "writeFileSync(entry, bump('eval') + \" throw new Error('eval boom');\");",
          "const url = pathToFileURL(entry).href + '?v=unchanged-4';",
          'const poisoned = new Set();',
          'let calls = 0;',
          'const importer = (u) => { calls += 1; return import(u); };',
          'const first = await capture(() => guardedImport(url, importer, { poisoned }));',
          'const poisonedAfterFirst = poisoned.has(url);',
          'const second = await capture(() => guardedImport(url, importer, { poisoned }));',
          "console.log(JSON.stringify({ first, poisonedAfterFirst, second, calls, evals: evals.get('eval') ?? 0 }));",
        ].join('\n'),
      );

      expect(result.first).toMatchObject({ ok: false, message: 'eval boom' });
      expect(result.poisonedAfterFirst).toBe(true);
      expect(result.second).toMatchObject({ ok: false, message: expect.stringMatching(/^skipped:/) });
      expect(result.calls).toBe(1);
      expect(result.evals).toBe(1);
    });
  });
});

describe('server migration admission', () => {
  const manifest = (owner: string) =>
    ({
      version: 1,
      dist: './dist/extensions/migrations.mjs',
      namespaces: [{ prefix: sanitizePluginDbPrefix(owner), dialects: ['sqlite', 'postgres'] }],
    }) as const;
  const migrations = manifest('notes');
  const declare = (value: unknown, name?: string) =>
    declaredServerPackagesOf('/pkg', {
      name,
      poServer: { entry: './src/server.ts', dist: './dist/server.mjs', scopes: ['session'], migrations: value },
    });

  describe('per-dialect artifacts', () => {
    const sha = 'a'.repeat(64);
    const artifacts = (dialect: string, checksums: readonly unknown[] = [sha]) => ({
      models: `./dist/extensions/models.${dialect}.mjs`,
      migrations: `./dist/extensions/migrations.${dialect}.mjs`,
      checksums,
    });
    const split = {
      version: 2,
      namespaces: migrations.namespaces,
      models: [{ name: 'notes', contract: sha }],
      dialects: { sqlite: artifacts('sqlite'), postgres: artifacts('postgres') },
    };
    const sqliteOnly = {
      ...split,
      namespaces: [{ prefix: migrations.namespaces[0].prefix, dialects: ['sqlite'] }],
      dialects: { sqlite: artifacts('sqlite') },
    };

    it('accepts paired and SQLite-only packages', () => {
      expect(declare(split, 'notes')[0]!.migrations).toEqual(split);
      expect(declare(sqliteOnly, 'notes')[0]!.migrations).toEqual(sqliteOnly);
    });

    it.each<[string, object, RegExp]>([
      ['no SQLite artifacts', { dialects: { postgres: artifacts('postgres') } }, /require SQLite/],
      [
        'an unknown dialect',
        { dialects: { ...split.dialects, mysql: artifacts('mysql') } },
        /invalid migrations manifest/,
      ],
      [
        'unpaired revisions',
        { dialects: { ...split.dialects, postgres: artifacts('postgres', [sha, sha]) } },
        /unpaired/,
      ],
      ['no revisions', { dialects: { sqlite: artifacts('sqlite', []) } }, /checksums/],
      ['a malformed checksum', { dialects: { sqlite: artifacts('sqlite', ['x']) } }, /checksums/],
      [
        'an escaping path',
        { dialects: { sqlite: { ...artifacts('sqlite'), models: './../m.mjs' } } },
        /sqlite\.models/,
      ],
      [
        'an extra artifact field',
        { dialects: { sqlite: { ...artifacts('sqlite'), other: 1 } } },
        /sqlite migrations artifacts/,
      ],
      ['dialects the namespace does not name', { dialects: sqliteOnly.dialects }, /invalid migrations dialects/],
      ['no models', { models: [] }, /invalid migrations manifest/],
      ['a repeated model', { models: [split.models[0], split.models[0]] }, /duplicate migrations model/],
      ['a malformed contract', { models: [{ name: 'notes', contract: 'x' }] }, /model contract/],
    ])('rejects %s', (_, change, message) => {
      expect(() => declare({ ...split, ...change }, 'notes')).toThrow(message);
    });

    it('binds the namespace to the package that declares it', () => {
      expect(() => declare(split, 'other')).toThrow(/prefix/);
    });
  });

  it('requires one canonical dual-dialect namespace bound to the manifest owner', () => {
    expect(declare(migrations, 'notes')[0]).toMatchObject({ packageName: 'notes', migrations });
    expect(() => declare(migrations)).toThrow(/package name/);
    expect(() => declare({ ...migrations, packageName: 'other' }, 'notes')).toThrow(/manifest/);
    expect(() =>
      declare({ ...migrations, namespaces: [...migrations.namespaces, migrations.namespaces[0]] }, 'notes'),
    ).toThrow(/manifest/);
    expect(() => declare(migrations, 'other')).toThrow(/prefix/);
    for (const dialects of [['sqlite'], ['postgres'], ['sqlite', 'sqlite'], ['sqlite', 'postgres', 'other']]) {
      expect(() =>
        declare({ ...migrations, namespaces: [{ ...migrations.namespaces[0], dialects }] }, 'notes'),
      ).toThrow(/dialects/);
    }
    expect(() => declare({ ...migrations, version: 2 }, 'notes')).toThrow(/manifest/);
  });

  it.each(['/outside', '../outside', './a/../b', './%2e%2e/b', './\\outside', './', './a?b'])(
    'rejects unsafe dist %s',
    (dist) => {
      expect(() => declare({ ...migrations, dist }, 'notes')).toThrow(/migrations.dist/);
    },
  );

  it('revalidates a bundled migration path during plugin admission', async () => {
    await expect(
      loadServerPackages('session', {
        entries: [packageEntry('notes', { migrations: { ...migrations, dist: '../escape' }, required: true })],
        preset: 'code',
        activeLayers: [],
        importer: async () => serverPlugin('notes'),
      }),
    ).rejects.toThrow(/migrations.dist/);
  });

  it('exposes migrations only for selected admitted packages without importing migration modules', async () => {
    const entries = [
      packageEntry('selected', { migrations: manifest('selected') }),
      packageEntry('rejected', { migrations }),
      packageEntry('disabled', { migrations, owners: [{ preset: 'code', layer: 'off' }] }),
    ];
    const importer = vi.fn(async (url: string) => serverPlugin(url.includes('/disabled/') ? 'disabled' : 'selected'));
    const loaded = await loadServerPackages('session', {
      entries,
      preset: 'code',
      activeLayers: [],
      retainCandidates: true,
      importer,
    });
    expect(loaded.packages.map(({ declaration }) => [declaration.packageName, declaration.migrations])).toEqual([
      ['selected', manifest('selected')],
      ['disabled', undefined],
    ]);
    expect(importer.mock.calls.map(([url]) => url)).toEqual(entries.map((entry) => entry.url));
  });
});
