import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { LiveServerPackageEntry, PoServerGraph } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBundlerService } from '../../src/builders/server/bundlerService';
import * as serverIndex from '../../src/builders/server/index';
import { createPackageUrls, snapshotFiles } from '../../src/builders/server/packageUrl';
import { prepareServerPackages, preparedServerReader } from '../../src/builders/server/preparedPackages';
import { parseServerGraph, preflightServerGraph, SERVER_GRAPH_FILE } from '../../src/builders/server/serverGraph';
import { comparePackageVersions, selectStartupPlugins } from '../../src/builders/server/startupPlugins';
const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = 'po-server-graph-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temporary.push(dir);
  return dir;
}

function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeDep(
  parentDir: string,
  name: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): string {
  const depDir = path.join(parentDir, 'node_modules', ...name.split('/'));
  writeFile(path.join(depDir, 'package.json'), JSON.stringify(manifest));
  for (const [rel, body] of Object.entries(files)) {
    writeFile(path.join(depDir, rel), body);
  }
  return depDir;
}

function makeGraph(
  packageName: string,
  entry: string,
  modules: PoServerGraph['modules'],
  scopes: PoServerGraph['scopes'] = {
    host: { provides: ['svc.a'], injects: [], follows: [], hooks: ['onReady'] },
  },
): PoServerGraph {
  return { version: 1, packageName, entry, modules, scopes };
}
describe('startup plugin selection', () => {
  const entry = (packageVersion: string, preset: string): LiveServerPackageEntry => ({
    packageName: 'shared',
    packageVersion,
    module: preset,
    url: 'file:///' + preset,
    entry: 'index',
    scopes: ['host', 'workspace'],
    required: false,
    owners: [{ preset, layer: 'default' }],
  });
  const host = entry('0.0.1-alpha.9', 'home');
  const workspace = entry('0.0.1-alpha.10', 'repo');
  const inventories = [
    { entries: [host], level: 'host' as const, ownerId: 'host', selection: { preset: 'home', activeLayers: [] } },
    {
      entries: [workspace],
      level: 'workspace' as const,
      ownerId: 'repo',
      selection: { preset: 'repo', activeLayers: [] },
    },
  ];
  it('projects the newest admitted package without combining selection rights', () => {
    const graph = selectStartupPlugins(inventories, () => true);
    expect(graph.entries).toEqual([workspace]);
    expect(graph.registrationOwners.get('shared')).toBe('host');
    expect(graph.project(host)).toEqual({ ...workspace, owners: host.owners });
    expect(graph.project(workspace)).toBe(workspace);
    expect(comparePackageVersions('1.0.0', '1.0.0-rc.12')).toBeGreaterThan(0);
    expect(comparePackageVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
    expect(comparePackageVersions('build#43', '1.0.0')).toBeLessThan(0);
  });
  it('picks one owner before any of 13 workspace copies mount, even for workspace-local builds', () => {
    const roots = Array.from({ length: 13 }, (_, i) => ({
      level: 'workspace' as const,
      ownerId: 'w' + i,
      selection: { preset: 'repo', activeLayers: [] },
      entries: [{ ...entry(i === 12 ? '2.0.0' : '1.0.0', 'repo'), url: 'file:///' + i }],
    }));
    const graph = selectStartupPlugins(roots, () => false);
    expect(graph.entries).toEqual(roots[12]!.entries);
    expect([...graph.registrationOwners]).toEqual([['shared', 'w12']]);
    expect(graph.project(roots[0]!.entries[0]!)).toBe(roots[0]!.entries[0]);
  });
  it('never lets version outrank source checks, preflight or eligibility', () => {
    expect(selectStartupPlugins(inventories, (item) => item === host).entries).toEqual([host]);
    for (const other of [entry('2.0.0', 'disabled'), { ...workspace, graphError: 'bad sidecar' }]) {
      const graph = selectStartupPlugins(
        [...inventories.slice(0, 1), { ...inventories[1]!, entries: [other] }],
        () => true,
      );
      expect(graph.entries).toEqual([host]);
      expect(graph.project(other)).toBe(other);
    }
  });
});
describe('parseServerGraph', () => {
  const validHash = sha256('export default 1;\n');

  it('accepts a valid contract and freezes output', () => {
    const raw = makeGraph('demo-pkg', 'dist/extensions/server.mjs', {
      'dist/extensions/server.mjs': { sha256: validHash, imports: ['node:path', './chunk.mjs'] },
      'dist/extensions/chunk.mjs': { sha256: validHash, imports: [] },
    });
    const parsed = parseServerGraph(raw, { packageName: 'demo-pkg', entry: 'dist/extensions/server.mjs' });
    expect(parsed.version).toBe(1);
    expect(parsed.packageName).toBe('demo-pkg');
    expect(parsed.entry).toBe('dist/extensions/server.mjs');
    expect(parsed.scopes.host?.hooks).toEqual(['onReady']);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.modules)).toBe(true);
  });

  it.each([
    ['wrong version', { version: 2, packageName: 'a', entry: 'dist/server.mjs', modules: {}, scopes: {} }],
    [
      'leading ./ on entry',
      {
        version: 1,
        packageName: 'a',
        entry: './dist/server.mjs',
        modules: { './dist/server.mjs': { sha256: validHash, imports: [] } },
        scopes: {},
      },
    ],
    [
      'leading ./ on module key',
      {
        version: 1,
        packageName: 'a',
        entry: 'dist/server.mjs',
        modules: {
          'dist/server.mjs': { sha256: validHash, imports: [] },
          './dist/chunk.mjs': { sha256: validHash, imports: [] },
        },
        scopes: {},
      },
    ],
    ['entry missing from modules', { version: 1, packageName: 'a', entry: 'dist/server.mjs', modules: {}, scopes: {} }],
    [
      'uppercase sha256',
      {
        version: 1,
        packageName: 'a',
        entry: 'dist/server.mjs',
        modules: { 'dist/server.mjs': { sha256: validHash.toUpperCase(), imports: [] } },
        scopes: {},
      },
    ],
    [
      'invalid scope name',
      {
        version: 1,
        packageName: 'a',
        entry: 'dist/server.mjs',
        modules: { 'dist/server.mjs': { sha256: validHash, imports: [] } },
        scopes: { global: { provides: [], injects: [], follows: [], hooks: [] } },
      },
    ],
    [
      'missing hooks array in scope',
      {
        version: 1,
        packageName: 'a',
        entry: 'dist/server.mjs',
        modules: { 'dist/server.mjs': { sha256: validHash, imports: [] } },
        scopes: { session: { provides: [], injects: [], follows: [] } },
      },
    ],
  ])('rejects %s', (_label, invalid) => {
    expect(() => parseServerGraph(invalid)).toThrow();
  });

  it('rejects packageName and entry mismatches', () => {
    const raw = makeGraph('demo-pkg', 'dist/extensions/server.mjs', {
      'dist/extensions/server.mjs': { sha256: validHash, imports: [] },
    });
    expect(() => parseServerGraph(raw, { packageName: 'other-pkg' })).toThrow(/packageName mismatch/);
    expect(() => parseServerGraph(raw, { entry: 'dist/other.mjs' })).toThrow(/entry mismatch/);
  });
});

describe('preflightServerGraph', () => {
  it('keeps bundled migration data private to preflight and rejects malformed metadata', async () => {
    const root = tempDir();
    const entry = 'dist/extensions/server.mjs';
    const body = 'throw new Error("not evaluated");';
    writeFile(path.join(root, entry), body);
    const graph = makeGraph('demo-pkg', entry, { [entry]: { sha256: sha256(body), imports: [] } });
    const files = createNodePlatform().env(root);
    const check = (migrationData: unknown) => {
      writeFile(path.join(root, SERVER_GRAPH_FILE), JSON.stringify({ ...graph, migrationData }));
      return preflightServerGraph(pathToFileURL(path.join(root, entry)).href, root, { files });
    };
    const data = [{ prefix: 'demo', migrations: { sqlite: [] } }];
    expect(await check(data)).toEqual({
      ok: true,
      serverGraph: graph,
      migrationData: { combined: JSON.stringify(data) },
    });
    expect(await check({ sqlite: data })).toEqual({
      ok: true,
      serverGraph: graph,
      migrationData: { sqlite: JSON.stringify(data) },
    });
    expect(await check({ sqlite: {} })).toMatchObject({
      ok: false,
      graphError: expect.stringContaining('migration data'),
    });
  });

  it('treats missing metadata as optional', async () => {
    const root = tempDir();
    const entry = path.join(root, 'dist/extensions/server.mjs');
    writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'opt-pkg', type: 'module' }));
    writeFile(entry, 'export default {};\n');

    const files = createNodePlatform().env(root);
    const result = await preflightServerGraph(pathToFileURL(entry).href, root, {
      files,
      expectedPackageName: 'opt-pkg',
    });
    expect(result).toEqual({ ok: true });
  });

  it('includes dist/po-server-graph.json in snapshot and preflights without evaluation', async () => {
    const root = tempDir();
    const pkgDir = path.join(root, 'pkg');
    // Top-level throw proves preflight never evaluates plugin or dependency modules.
    const entrySrc =
      "import 'node:crypto';\nimport './chunk.mjs';\nimport 'dep-pkg/sub';\nthrow new Error('EVALUATED');\n";
    const chunkSrc = "throw new Error('CHUNK_EVALUATED');\n";
    const depSrc = "throw new Error('DEP_EVALUATED');\n";

    writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'demo-pkg',
        type: 'module',
        exports: { './extensions/server': './dist/extensions/server.mjs' },
        poServer: { dist: './dist/extensions/server.mjs' },
      }),
    );
    const entryPath = path.join(pkgDir, 'dist/extensions/server.mjs');
    const chunkPath = path.join(pkgDir, 'dist/extensions/chunk.mjs');
    writeFile(entryPath, entrySrc);
    writeFile(chunkPath, chunkSrc);
    writeDep(
      pkgDir,
      'dep-pkg',
      {
        name: 'dep-pkg',
        type: 'module',
        exports: {
          './sub': {
            types: './dist/sub.d.ts',
            import: './dist/sub.mjs',
            require: './dist/sub.cjs',
          },
        },
      },
      { 'dist/sub.mjs': depSrc },
    );

    const graph = makeGraph('demo-pkg', 'dist/extensions/server.mjs', {
      'dist/extensions/server.mjs': {
        sha256: sha256(entrySrc),
        imports: ['node:crypto', './chunk.mjs', 'dep-pkg/sub'],
      },
      'dist/extensions/chunk.mjs': {
        sha256: sha256(chunkSrc),
        imports: [],
      },
    });
    writeFile(path.join(pkgDir, SERVER_GRAPH_FILE), JSON.stringify(graph));

    const files = createNodePlatform().env(root);
    const included = await snapshotFiles(pkgDir, entryPath, files);
    expect(included).toContain(SERVER_GRAPH_FILE);

    const urls = createPackageUrls({ files, settleMs: 1 });
    const pinnedUrl = await urls.urlFor(entryPath);
    const result = await preflightServerGraph(pinnedUrl, pkgDir, {
      files,
      expectedPackageName: 'demo-pkg',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.serverGraph).toEqual(graph);
    }
  });

  it('rejects sha256 mismatch and malformed JSON', async () => {
    const root = tempDir();
    const entryPath = path.join(root, 'dist/extensions/server.mjs');
    writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'bad-pkg', type: 'module' }));
    writeFile(entryPath, 'export const ok = true;\n');
    writeFile(
      path.join(root, SERVER_GRAPH_FILE),
      JSON.stringify(
        makeGraph('bad-pkg', 'dist/extensions/server.mjs', {
          'dist/extensions/server.mjs': { sha256: sha256('tampered'), imports: [] },
        }),
      ),
    );
    const files = createNodePlatform().env(root);
    const mismatch = await preflightServerGraph(pathToFileURL(entryPath).href, root, {
      files,
      expectedPackageName: 'bad-pkg',
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.graphError).toMatch(/sha256 mismatch/);

    writeFile(path.join(root, SERVER_GRAPH_FILE), '{not-json');
    const badJson = await preflightServerGraph(pathToFileURL(entryPath).href, root, {
      files,
      expectedPackageName: 'bad-pkg',
    });
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.graphError).toMatch(/Invalid server graph JSON/);
  });

  it('rejects missing relative import, unlisted local ESM import, and escaping symlink', async () => {
    const root = tempDir();
    const pkgDir = path.join(root, 'pkg');
    const outside = path.join(root, 'outside.mjs');
    writeFile(outside, 'export const secret = 1;\n');
    const entryPath = path.join(pkgDir, 'dist/extensions/server.mjs');
    const extraPath = path.join(pkgDir, 'dist/extensions/extra.mjs');
    writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'rel-pkg', type: 'module' }));
    writeFile(entryPath, "import './extra.mjs';\n");
    writeFile(extraPath, 'export const extra = 1;\n');

    const files = createNodePlatform().env(root);

    // Unlisted local ESM import
    writeFile(
      path.join(pkgDir, SERVER_GRAPH_FILE),
      JSON.stringify(
        makeGraph('rel-pkg', 'dist/extensions/server.mjs', {
          'dist/extensions/server.mjs': { sha256: sha256("import './extra.mjs';\n"), imports: ['./extra.mjs'] },
        }),
      ),
    );
    const unlisted = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'rel-pkg',
    });
    expect(unlisted.ok).toBe(false);
    if (!unlisted.ok) expect(unlisted.graphError).toMatch(/Unlisted local ESM import/);

    // Missing relative import
    writeFile(
      path.join(pkgDir, SERVER_GRAPH_FILE),
      JSON.stringify(
        makeGraph('rel-pkg', 'dist/extensions/server.mjs', {
          'dist/extensions/server.mjs': { sha256: sha256("import './extra.mjs';\n"), imports: ['./missing.mjs'] },
        }),
      ),
    );
    const missing = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'rel-pkg',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.graphError).toMatch(/Unresolved relative import/);

    // Escaping symlink
    fs.symlinkSync(outside, path.join(pkgDir, 'dist/extensions/escape.mjs'));
    writeFile(
      path.join(pkgDir, SERVER_GRAPH_FILE),
      JSON.stringify(
        makeGraph('rel-pkg', 'dist/extensions/server.mjs', {
          'dist/extensions/server.mjs': { sha256: sha256("import './extra.mjs';\n"), imports: ['./escape.mjs'] },
        }),
      ),
    );
    const escape = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'rel-pkg',
    });
    expect(escape.ok).toBe(false);
    if (!escape.ok) expect(escape.graphError).toMatch(/escapes snapshot root/);
  });

  it('enforces Node ESM exports, patterns, null exclusions, self-imports, and #imports', async () => {
    const root = tempDir();
    const pkgDir = path.join(root, 'pkg');
    const entrySrc = 'export default {};\n';
    const entryPath = path.join(pkgDir, 'dist/extensions/server.mjs');
    const internalPath = path.join(pkgDir, 'dist/extensions/internal.mjs');

    writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'esm-pkg',
        type: 'module',
        exports: { './self': './dist/extensions/internal.mjs' },
        imports: { '#internal': './dist/extensions/internal.mjs' },
      }),
    );
    writeFile(entryPath, entrySrc);
    writeFile(internalPath, 'export const internal = true;\n');
    writeDep(
      pkgDir,
      'lib-pkg',
      {
        name: 'lib-pkg',
        type: 'module',
        exports: {
          './feat/*': './dist/feat/*.mjs',
          './internal/*': null,
        },
      },
      {
        'dist/feat/alpha.mjs': 'export const a = 1;\n',
        'dist/internal/secret.mjs': 'export const s = 1;\n',
      },
    );

    const files = createNodePlatform().env(root);

    // Valid pattern export + self-import + #imports
    const okGraph = makeGraph('esm-pkg', 'dist/extensions/server.mjs', {
      'dist/extensions/server.mjs': {
        sha256: sha256(entrySrc),
        imports: ['lib-pkg/feat/alpha', 'esm-pkg/self', '#internal'],
      },
    });
    writeFile(path.join(pkgDir, SERVER_GRAPH_FILE), JSON.stringify(okGraph));
    const okRes = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'esm-pkg',
    });
    expect(okRes.ok).toBe(true);

    // Null-excluded export
    const blockedGraph = makeGraph('esm-pkg', 'dist/extensions/server.mjs', {
      'dist/extensions/server.mjs': {
        sha256: sha256(entrySrc),
        imports: ['lib-pkg/internal/secret'],
      },
    });
    writeFile(path.join(pkgDir, SERVER_GRAPH_FILE), JSON.stringify(blockedGraph));
    const blockedRes = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'esm-pkg',
    });
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok) expect(blockedRes.graphError).toMatch(/not defined by "exports"/);

    // Missing export subpath
    const missingGraph = makeGraph('esm-pkg', 'dist/extensions/server.mjs', {
      'dist/extensions/server.mjs': {
        sha256: sha256(entrySrc),
        imports: ['lib-pkg/does-not-exist'],
      },
    });
    writeFile(path.join(pkgDir, SERVER_GRAPH_FILE), JSON.stringify(missingGraph));
    const missingRes = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'esm-pkg',
    });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.graphError).toMatch(/not defined by "exports"/);
  });

  it('recovers from missing export when a custom resolver provides the resolved module', async () => {
    const root = tempDir();
    const pkgDir = path.join(root, 'pkg');
    const entrySrc = "import 'virtual-dep/missing';\nexport default {};\n";
    const entryPath = path.join(pkgDir, 'dist/extensions/server.mjs');
    const recoveredPath = path.join(root, 'recovered-dep/index.mjs');

    writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'recover-pkg', type: 'module' }));
    writeFile(entryPath, entrySrc);
    writeFile(recoveredPath, "throw new Error('MUST_NOT_EVALUATE');\n");
    writeFile(
      path.join(pkgDir, SERVER_GRAPH_FILE),
      JSON.stringify(
        makeGraph('recover-pkg', 'dist/extensions/server.mjs', {
          'dist/extensions/server.mjs': { sha256: sha256(entrySrc), imports: ['virtual-dep/missing'] },
        }),
      ),
    );

    const files = createNodePlatform().env(root);
    let exportAvailable = false;
    const customResolver = (specifier: string) => {
      if (specifier === 'virtual-dep/missing') {
        if (!exportAvailable) {
          const err = new Error('Package subpath \'./missing\' is not defined by "exports"') as Error & {
            code?: string;
          };
          err.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
          throw err;
        }
        return pathToFileURL(recoveredPath).href;
      }
      throw new Error('Unexpected specifier: ' + specifier);
    };

    // First pass: missing export fails preflight cleanly for this entry.
    const failed = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'recover-pkg',
      resolveSpecifier: customResolver,
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.graphError).toMatch(/not defined by "exports"/);

    // Recovery pass: resolver now returns the module URL; preflight succeeds without evaluation.
    exportAvailable = true;
    const recovered = await preflightServerGraph(pathToFileURL(entryPath).href, pkgDir, {
      files,
      expectedPackageName: 'recover-pkg',
      resolveSpecifier: customResolver,
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) expect(recovered.serverGraph?.packageName).toBe('recover-pkg');
  });

  it('reuses a pinned host inventory only for matching roots, generation and executable bytes', async () => {
    const root = tempDir();
    const home = path.join(root, 'home');
    const files = createNodePlatform().env(root);
    const entry = 'dist/server.mjs';
    const source = 'throw new Error("not imported during sync");';
    const graph = makeGraph('fixture', entry, { [entry]: { sha256: sha256(source), imports: [] } });
    const dir = writeDep(
      root,
      'fixture',
      {
        name: 'fixture',
        version: '1.0.0',
        poServer: { entry: './src/server.ts', dist: './' + entry, scopes: ['host'] },
      },
      { [entry]: source, [SERVER_GRAPH_FILE]: JSON.stringify(graph) },
    );
    const module = path.join(dir, entry);
    const selected = [
      { preset: { name: 'main' }, layers: [], selections: [], packageEntries: [module], fingerprint: 'main' },
    ];
    const pointer = {
      generation: 1,
      signature: 'current',
      catalogueHash: 'none',
      webKey: null,
      nativeKey: null,
      mcpKeys: [],
      roots: [],
      commands: [],
      fingerprints: { [home]: sha256('main') },
    };
    const current = path.join(home, 'build/current.json');
    writeFile(current, JSON.stringify(pointer));
    const pin = await prepareServerPackages(files, home, root, pointer, selected, [dir]);
    const read = (key = pin) =>
      preparedServerReader(files, home, root, key)(home, selected, [dir], new Map([[dir, '']]));
    expect((await read())?.graphs.get(pathToFileURL(module).href)).toMatchObject({ ok: true, serverGraph: graph });
    expect(await read('0'.repeat(64))).toBeUndefined();
    selected[0]!.fingerprint = 'other';
    expect(await read()).toBeUndefined();
    selected[0]!.fingerprint = 'main';
    writeFile(current, JSON.stringify({ ...pointer, generation: 2 }));
    expect(await read()).toBeUndefined();
    writeFile(current, JSON.stringify(pointer));
    writeFile(module, source.replace('sync', 'test'));
    expect(await read()).toBeUndefined();
    writeFile(module, source);
    const file = path.join(home, 'build/server-packages.json');
    fs.appendFileSync(file, ' ');
    expect(await read()).toBeUndefined();
    fs.unlinkSync(file);
    expect(await read()).toBeUndefined();
  });
  it('wires serverGraph and graphError per entry in createBundlerService without failing the whole bundle', async () => {
    const root = tempDir();
    const home = path.join(root, 'home');
    const goodDir = path.join(root, 'packages/good-ext');
    const badDir = path.join(root, 'packages/bad-ext');
    const goodSrc = 'export default { name: "good-ext" };\n';
    const badSrc = "import 'missing-dep/sub';\nexport default { name: 'bad-ext' };\n";
    const migrationData = [{ prefix: 'good-ext', migrations: { sqlite: [] } }];
    const migrations = {
      version: 1,
      dist: './dist/extensions/migrations.mjs',
      namespaces: [{ prefix: 'good-ext', dialects: ['sqlite'] }],
    };
    writeFile(path.join(goodDir, migrations.dist), 'export default ' + JSON.stringify(migrationData));
    writeFile(
      path.join(goodDir, 'package.json'),
      JSON.stringify({
        name: 'good-ext',
        version: '1.0.0',
        type: 'module',
        exports: { './extensions/server': './dist/extensions/server.mjs' },
        poServer: { entry: './src/server.ts', dist: './dist/extensions/server.mjs', scopes: ['host'], migrations },
      }),
    );
    writeFile(path.join(goodDir, 'dist/extensions/server.mjs'), goodSrc);
    const goodGraph = makeGraph('good-ext', 'dist/extensions/server.mjs', {
      'dist/extensions/server.mjs': { sha256: sha256(goodSrc), imports: ['node:path'] },
    });
    writeFile(path.join(goodDir, SERVER_GRAPH_FILE), JSON.stringify({ ...goodGraph, migrationData }));

    writeFile(
      path.join(badDir, 'package.json'),
      JSON.stringify({
        name: 'bad-ext',
        version: '1.0.0',
        type: 'module',
        exports: { './extensions/server': './dist/extensions/server.mjs' },
        poServer: { entry: './src/server.ts', dist: './dist/extensions/server.mjs', scopes: ['host'] },
      }),
    );
    writeFile(path.join(badDir, 'dist/extensions/server.mjs'), badSrc);
    writeFile(
      path.join(badDir, SERVER_GRAPH_FILE),
      JSON.stringify(
        makeGraph('bad-ext', 'dist/extensions/server.mjs', {
          'dist/extensions/server.mjs': { sha256: sha256(badSrc), imports: ['missing-dep/sub'] },
        }),
      ),
    );

    const configHome = path.join(home, '.po');
    writeFile(
      path.join(configHome, 'presets.yaml'),
      JSON.stringify({
        default: { packages: [goodDir, badDir] },
        defaultPreset: 'main',
        preset: { main: [] },
      }),
    );

    const notices: string[] = [];
    let depAvailable = false;
    const recoveredDep = path.join(root, 'recovered-missing-dep.mjs');
    writeFile(recoveredDep, 'export const sub = true;\n');
    const spy = vi.spyOn(serverIndex, 'serverPackageBundle').mockResolvedValue({
      candidates: [
        {
          declaration: {
            packageName: 'good-ext',
            packageDir: goodDir,
            entry: './src/server.ts',
            scopes: ['host'],
            required: false,
            migrations,
          },
          module: path.join(goodDir, 'dist/extensions/server.mjs'),
          owners: [{ preset: 'main', layer: 'default' }],
        },
        {
          declaration: {
            packageName: 'bad-ext',
            packageDir: badDir,
            entry: './src/server.ts',
            scopes: ['host'],
            required: false,
          },
          module: path.join(badDir, 'dist/extensions/server.mjs'),
          owners: [{ preset: 'main', layer: 'default' }],
        },
      ],
      inventory: { providers: [] },
    } as never);
    try {
      const bundler = createBundlerService({
        files: createNodePlatform().env(root),
        homeDirectory: home,
        environment: {},
        onNotice: (message) => notices.push(message),
        resolveServerGraphSpecifier: (specifier) => {
          if (specifier === 'missing-dep/sub' && depAvailable) return pathToFileURL(recoveredDep).href;
          if (specifier === 'missing-dep/sub') {
            const err = new Error("Cannot find package 'missing-dep'") as Error & { code?: string };
            err.code = 'ERR_MODULE_NOT_FOUND';
            throw err;
          }
          throw new Error('Unexpected specifier: ' + specifier);
        },
      });

      // First call: bad-ext fails preflight, good-ext still succeeds in the same bundle.
      const first = await bundler.packageEntries(root);
      const good = first.find((entry) => entry.packageName === 'good-ext');
      const bad = first.find((entry) => entry.packageName === 'bad-ext');
      expect(good).toBeDefined();
      expect(bad).toBeDefined();
      expect(good?.serverGraph).toEqual(goodGraph);
      expect(good?.migrationSnapshot?.bundledData).toBe(JSON.stringify(migrationData));
      expect(Object.isFrozen(good?.migrationSnapshot)).toBe(true);
      expect(good?.graphError).toBeUndefined();
      expect(bad?.serverGraph).toBeUndefined();
      expect(bad?.graphError).toMatch(/Cannot find package 'missing-dep'/);
      expect(notices.some((note) => note.includes('bad-ext') && note.includes('server graph preflight failed'))).toBe(
        true,
      );

      // Recovery without invalidate(): failed graphError results are not retained in memo.
      depAvailable = true;
      const second = await bundler.packageEntries(root);
      const recoveredBad = second.find((entry) => entry.packageName === 'bad-ext');
      expect(recoveredBad?.graphError).toBeUndefined();
      expect(recoveredBad?.serverGraph?.packageName).toBe('bad-ext');
      const warm = await bundler.packageEntries(root);
      const pin = second.find((entry) => entry.packageName === 'good-ext')?.migrationSnapshot;
      expect(pin).toBeDefined();
      expect(warm.find((entry) => entry.packageName === 'good-ext')?.migrationSnapshot).toBe(pin);
    } finally {
      spy.mockRestore();
    }
  });
});
