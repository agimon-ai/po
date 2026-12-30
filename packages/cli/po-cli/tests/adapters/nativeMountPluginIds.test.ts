import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWebCompositions } from '@agimon-ai/po-host-node/webCompositions';
import { describe, expect, it, vi } from 'vitest';

import {
  ensureGlobalNativeBuild,
  type GlobalNativeBuildRecord,
  mountNativeBuild,
  readGlobalNativeBuildRecord,
  readGlobalNativeBuildStatus,
} from '../../src/builders/native';
import { createPluginMountPublisher } from '../../src/builders/server/pluginMountPublisher';

/** The build's module files by plugin id, as a mount of these roots gets them. */
const entriesOf = (build: GlobalNativeBuildRecord, roots: readonly string[]) =>
  mountNativeBuild(build, roots).build.pluginEntries;

describe('mount native build', () => {
  it('gives plugin ids in build order with the module of the first copy the mount selects', () => {
    const build = {
      key: 'k',
      pluginsDirectory: '/n',
      pluginEntries: { shell: 'shell.js', 'alpha.1': 'alpha-1.js', 'alpha.2': 'alpha-2.js' },
      plugins: [
        { pluginId: 'shell', slot: 'shell', packageDir: '/host', isHost: true },
        { pluginId: 'alpha', slot: 'alpha.1', packageDir: '/pkg/alpha-1', isHost: false },
        { pluginId: 'alpha', slot: 'alpha.2', packageDir: '/pkg/alpha-2', isHost: false },
        { pluginId: 'beta', slot: 'beta.1', packageDir: '/pkg/beta', isHost: false },
      ],
    };
    // beta failed to build: the mount still names it, without a module.
    expect(mountNativeBuild(build, ['/pkg/alpha-1', '/pkg/alpha-2', '/pkg/beta'])).toEqual({
      build: { ...build, pluginEntries: { shell: 'shell.js', alpha: 'alpha-1.js' } },
      pluginIds: ['shell', 'alpha', 'beta'],
    });
    expect(entriesOf(build, ['/pkg/alpha-2'])).toEqual({ shell: 'shell.js', alpha: 'alpha-2.js' });
  });
});

describe('global native build', () => {
  it('reuses byte-identical packages after rewrites and relocation, but invalidates changed bytes and identity', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-content-')));
    try {
      const original = path.join(root, 'original');
      const relocated = path.join(root, 'relocated');
      const poHome = path.join(root, 'home');
      fs.mkdirSync(path.join(original, 'dist'), { recursive: true });
      const manifest = {
        name: 'fixture',
        poNative: { pluginId: 'alpha', client: './dist/native.mjs', scopes: ['host'] },
      };
      fs.writeFileSync(path.join(original, 'package.json'), JSON.stringify(manifest));
      fs.writeFileSync(path.join(original, 'dist/native.mjs'), "export { nativePlugin } from './chunk.mjs';");
      const chunk = path.join(original, 'dist/chunk.mjs');
      fs.writeFileSync(chunk, "export const nativePlugin = { id: 'alpha', value: 'a' };");
      const built = await ensureGlobalNativeBuild({ poHome, pluginRoots: [original] });
      if (built.status !== 'built') throw new Error(JSON.stringify(built));
      fs.writeFileSync(chunk, fs.readFileSync(chunk));
      fs.utimesSync(chunk, new Date(0), new Date(0));
      const rewritten = await ensureGlobalNativeBuild({ poHome, pluginRoots: [original] });
      expect(rewritten.status).toBe('cached');
      fs.cpSync(original, relocated, { recursive: true });
      fs.rmSync(original, { recursive: true });
      const cached = await ensureGlobalNativeBuild({ poHome, pluginRoots: [relocated] });
      if (cached.status !== 'cached') throw new Error(JSON.stringify(cached));
      expect(cached.build.key).toBe(built.build.key);
      expect(mountNativeBuild(cached.build, [relocated]).pluginIds).toEqual(['alpha']);
      expect(entriesOf(built.build, [original])).toEqual({ alpha: expect.stringMatching(/^[a-f0-9]{32}\.js$/u) });
      expect(entriesOf(cached.build, [relocated])).toEqual(entriesOf(built.build, [original]));
      expect(await readGlobalNativeBuildRecord(poHome, built.build.key)).toEqual(cached.build);
      expect(await readGlobalNativeBuildStatus({ poHome, pluginRoots: [relocated] })).toEqual({
        status: 'current',
        key: built.build.key,
      });
      const relocatedChunk = path.join(relocated, 'dist/chunk.mjs');
      const stat = fs.statSync(relocatedChunk);
      fs.writeFileSync(relocatedChunk, fs.readFileSync(relocatedChunk, 'utf8').replace("value: 'a'", "value: 'b'"));
      fs.utimesSync(relocatedChunk, stat.atime, stat.mtime);
      const changed = await readGlobalNativeBuildStatus({ poHome, pluginRoots: [relocated] });
      expect(changed.status).toBe('missing');
      if (changed.status !== 'missing') throw new Error(JSON.stringify(changed));
      expect(changed.key).not.toBe(built.build.key);
      manifest.poNative.pluginId = 'beta';
      fs.writeFileSync(path.join(relocated, 'package.json'), JSON.stringify(manifest));
      const renamed = await readGlobalNativeBuildStatus({ poHome, pluginRoots: [relocated] });
      expect(renamed.status).toBe('missing');
      if (renamed.status !== 'missing') throw new Error(JSON.stringify(renamed));
      expect(renamed.key).not.toBe(changed.key);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs each workspace its own copy of one plugin and keeps a relocated copy mounted', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-copies-')));
    const poHome = path.join(root, 'home');
    const compositions = createWebCompositions(path.join(root, 'state'), () => {});
    try {
      // Workspaces a and c have byte-identical copies.
      const roots = [
        ['a', 'v1'],
        ['b', 'v2'],
        ['c', 'v1'],
      ].map(([name, version]) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({
            name: 'workflow',
            poNative: { pluginId: 'workflows', client: './native.mjs', scopes: ['workspace', 'session'] },
          }),
        );
        fs.writeFileSync(
          path.join(dir, 'native.mjs'),
          `export const nativePlugin = { id: 'workflows', version: '${version}' };`,
        );
        return dir;
      });
      const result = await ensureGlobalNativeBuild({ poHome, pluginRoots: roots });
      if (result.status !== 'built') throw new Error(`build ${result.status}: ${JSON.stringify(result)}`);
      expect(Object.keys(result.build.pluginEntries)).toEqual(result.build.plugins.map((plugin) => plugin.slot));
      // One module per distinct copy, plus the shared UI.
      expect(fs.readdirSync(result.build.pluginsDirectory)).toHaveLength(3);
      expect(mountNativeBuild(result.build, []).pluginIds).toEqual([]);

      let build: GlobalNativeBuildRecord = result.build;
      const announce = vi.fn();
      const publisher = createPluginMountPublisher({
        packageRoots: (workspaceRoot) => [workspaceRoot],
        getHostPackageRoots: () => [],
        getWebBuild: () => undefined,
        getNativeBuild: () => build,
        getCompositions: () => compositions,
        getChannelTypes: () => [],
        getHostLocales: () => undefined,
        clientInventoryFor: () => ({ available: false, packages: [] }),
        shippedPackages: undefined,
        globalRoot: root,
        reportPublishes: () => {},
        announce,
      });
      const mounts = () =>
        roots.map((dir, index) => ({
          root: dir,
          mount: { scope: 'workspace', workspaceId: String(index) } as const,
        }));
      const served = () => mounts().map(({ mount }) => compositions.getNative(mount)!);
      const versions = () =>
        Promise.all(
          served().map(async ({ rawAssetBaseUrl, pluginEntries }) => {
            expect(pluginEntries).toEqual([['workflows', expect.any(String)]]);
            const response = await compositions.request(
              new Request(`http://local${rawAssetBaseUrl}${pluginEntries[0]![1]}`),
            );
            const module = { exports: {} as { nativePlugin?: { version: string } } };
            const source = await response!.text();
            // oxlint-disable-next-line typescript/no-implied-eval -- evaluates the build the way the native shell does.
            new Function('require', 'module', 'exports', source)(() => ({}), module, module.exports);
            return module.exports.nativePlugin?.version;
          }),
        );
      expect(await compositions.prepare(undefined, build)).toBe(true);
      expect(publisher.publishSharedMounts('refresh', mounts())).toHaveLength(3);
      expect(await versions()).toEqual(['v1', 'v2', 'v1']);

      const before = served();
      const moved = path.join(root, 'b-moved');
      fs.renameSync(roots[1]!, moved);
      roots[1] = moved;
      const cached = await ensureGlobalNativeBuild({ poHome, pluginRoots: roots });
      if (cached.status !== 'cached') throw new Error(JSON.stringify(cached));
      expect(cached.build.key).toBe(build.key);
      build = (await readGlobalNativeBuildRecord(poHome, build.key))!;
      announce.mockClear();
      expect(publisher.publishSharedMounts('refresh', mounts())).toEqual([]);
      expect(announce).not.toHaveBeenCalled();
      expect(served()).toEqual(before);
      expect(await versions()).toEqual(['v1', 'v2', 'v1']);
    } finally {
      await compositions.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps serving a build recorded before copies had slots', async () => {
    const poHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-legacy-'));
    try {
      const directory = path.join(poHome, 'build', 'native', 'old');
      fs.mkdirSync(directory, { recursive: true });
      const plugins = ['/a', '/b'].map((packageDir) => ({ pluginId: 'workflows', packageDir, isHost: false }));
      fs.writeFileSync(
        path.join(directory, 'build.json'),
        JSON.stringify({ key: 'old', pluginEntries: { workflows: 'shared.js' }, uiEntry: 'ui.js', plugins }),
      );
      const record = await readGlobalNativeBuildRecord(poHome, 'old');
      for (const packageDir of ['/a', '/b'])
        expect(entriesOf(record!, [packageDir])).toEqual({ workflows: 'shared.js' });
      expect(mountNativeBuild(record!, []).pluginIds).toEqual([]);
    } finally {
      fs.rmSync(poHome, { recursive: true, force: true });
    }
  });

  it('bundles each plugin into its own module and leaves out one that cannot build', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-build-'));
    try {
      const pluginRoot = (name: string, source: string) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name, poNative: { pluginId: name, client: './native.mjs', scopes: ['host'] } }),
        );
        fs.writeFileSync(path.join(dir, 'native.mjs'), source);
        return dir;
      };
      const notices: string[] = [];
      const pluginRoots = [
        pluginRoot('alpha', "export const nativePlugin = { id: 'alpha' };"),
        pluginRoot('broken', "import pad from 'left-pad';\nexport const nativePlugin = { id: pad };"),
        pluginRoot('gamma', "export const nativePlugin = { id: 'gamma' };"),
      ];
      const result = await ensureGlobalNativeBuild({
        poHome: path.join(root, 'home'),
        pluginRoots,
        onNotice: (message) => notices.push(message),
      });
      if (result.status !== 'built') throw new Error(`build ${result.status}: ${JSON.stringify(result)}`);
      expect(Object.keys(entriesOf(result.build, pluginRoots))).toEqual(['alpha', 'gamma']);
      expect(result.build.uiEntry).toBe('ui.js');
      const ui = fs.readFileSync(path.join(result.build.pluginsDirectory, result.build.uiEntry!), 'utf8');
      expect(Buffer.byteLength(ui)).toBeLessThan(4 * 1024 * 1024);
      expect(ui).toContain('CountBadge');
      expect(ui).toContain('@agimon-ai/po-native-components/shell');
      expect(notices.join('\n')).toMatch(/native plugin 'broken' from \S+ could not be built: .*left-pad/su);
      const ids = Object.values(result.build.pluginEntries).map((file) => {
        expect(file).toMatch(/^[a-f0-9]{32}\.js$/u);
        const source = fs.readFileSync(path.join(result.build.pluginsDirectory, file), 'utf8');
        const module = { exports: {} as { nativePlugin?: { id: string } } };
        // oxlint-disable-next-line typescript/no-implied-eval -- evaluates the build the way the native shell does.
        new Function('require', 'module', 'exports', source)(() => ({}), module, module.exports);
        return module.exports.nativePlugin?.id;
      });
      expect(ids).toEqual(['alpha', 'gamma']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('guards named, default, namespace and re-export imports before any module body runs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-imports-'));
    try {
      const sources = {
        named:
          "import { CountBadge as Badge } from '@agimon-ai/po-native-components'; probe.ran = true; export const nativePlugin = { id: Badge };",
        namespace:
          "import * as UI from '@agimon-ai/po-native-components'; export const nativePlugin = { id: UI.CountBadge };",
        default: "import React from 'react'; export const nativePlugin = { id: React };",
        reexport: "export { CountBadge as nativePlugin } from '@agimon-ai/po-native-components';",
        dynamic:
          "import * as UI from '@agimon-ai/po-native-components'; export const nativePlugin = UI[globalThis.key];",
        commonjs: "const UI = require('@agimon-ai/po-native-components'); exports.nativePlugin = UI.CountBadge;",
        deferred: "export const nativePlugin = { load: () => import('@agimon-ai/po-native-components') };",
        escaped:
          "import * as UI from '@agimon-ai/po-native-components'; export const nativePlugin = { id: Object.keys(UI) };",
      };
      const pluginRoots = Object.entries(sources).map(([name, source]) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name, poNative: { pluginId: name, client: './native.mjs', scopes: ['host'] } }),
        );
        fs.writeFileSync(path.join(dir, 'native.mjs'), source);
        return dir;
      });
      const notices: string[] = [];
      const result = await ensureGlobalNativeBuild({
        poHome: path.join(root, 'home'),
        pluginRoots,
        onNotice: (message) => notices.push(message),
      });
      if (result.status !== 'built') throw new Error(JSON.stringify(result));
      const pluginEntries = entriesOf(result.build, pluginRoots);
      expect(Object.keys(pluginEntries).sort()).toEqual(['default', 'named', 'namespace', 'reexport']);
      expect(notices.join('\n')).toContain('dynamic member access');
      expect(notices.join('\n')).toContain('CommonJS require is unsupported');
      expect(notices.join('\n')).toContain('dynamic imports are unsupported');
      expect(notices.join('\n')).toContain('must use static member access');
      const evaluate = (id: string, value: unknown, probe = { ran: false }, hermes = false) => {
        const source = fs.readFileSync(path.join(result.build.pluginsDirectory, pluginEntries[id]), 'utf8');
        const module = { exports: {} as { nativePlugin?: unknown } };
        // Hermes dynamic Function shares the loop binding across iterations, unlike Node.
        const code = hermes ? source.replaceAll('for (let ', 'for (var ') : source;
        // oxlint-disable-next-line typescript/no-implied-eval -- runs the signed native module format.
        new Function('require', 'module', 'exports', 'probe', code)(() => value, module, module.exports, probe);
        return module.exports.nativePlugin;
      };
      const probe = { ran: false };
      expect(() => evaluate('named', {}, probe)).toThrow(
        expect.objectContaining({
          code: 'PO_INCOMPATIBLE',
          module: '@agimon-ai/po-native-components',
          export: 'CountBadge',
        }),
      );
      expect(probe.ran).toBe(false);
      expect(() => evaluate('namespace', {})).toThrow('CountBadge');
      expect(() => evaluate('reexport', {})).toThrow('CountBadge');
      expect(evaluate('named', { CountBadge: 'host-owned' })).toEqual({ id: 'host-owned' });
      expect(evaluate('namespace', { CountBadge: 'host-owned' })).toEqual({ id: 'host-owned' });
      expect(evaluate('namespace', { CountBadge: 'host-owned', last: 'other' }, probe, true)).toEqual({
        id: 'host-owned',
      });
      expect(evaluate('default', { version: 'cjs' })).toEqual({ id: { version: 'cjs' } });
      expect(evaluate('default', { __esModule: true, default: 'esm' })).toEqual({ id: 'esm' });
      expect(() => evaluate('default', { __esModule: true })).toThrow('default');
      expect(() => evaluate('default', { __esModule: true, default: undefined })).toThrow('default');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('emits signed hostApiRange preamble, invalidates build key on range edit, and rejects invalid ranges', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-range-'));
    try {
      const pkg = path.join(root, 'pkg');
      const poHome = path.join(root, 'home');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, 'native.mjs'),
        'probe.ran = true;\nexport const nativePlugin = { id: "ranged" };\n',
      );
      const writeRange = (hostApiRange: string) =>
        fs.writeFileSync(
          path.join(pkg, 'package.json'),
          JSON.stringify({
            name: 'ranged-pkg',
            poNative: { pluginId: 'ranged', client: './native.mjs', scopes: ['host'], hostApiRange },
          }),
        );

      writeRange('>=1.1.0 <2.0.0');
      const first = await ensureGlobalNativeBuild({ poHome, pluginRoots: [pkg] });
      if (first.status !== 'built') throw new Error(JSON.stringify(first));
      const firstSource = fs.readFileSync(
        path.join(first.build.pluginsDirectory, entriesOf(first.build, [pkg]).ranged),
        'utf8',
      );

      const evaluateWithHostVersion = (source: string, hostVersion: string | undefined) => {
        const probe = { ran: false };
        const module = { exports: {} as { nativePlugin?: unknown } };
        const req = (id: string) =>
          id === '@agimon-ai/po-core/native'
            ? hostVersion === undefined
              ? {}
              : { NATIVE_HOST_API_VERSION: hostVersion }
            : {};
        try {
          // oxlint-disable-next-line typescript/no-implied-eval -- runs exactly the signed native module format.
          new Function('require', 'module', 'exports', 'probe', source)(req, module, module.exports, probe);
          return { plugin: module.exports.nativePlugin, probe };
        } catch (error) {
          return { error, probe };
        }
      };

      // Older unversioned app (baseline 1.0.0) fails before body executes with PO_INCOMPATIBLE.
      const unversioned = evaluateWithHostVersion(firstSource, undefined);
      expect(unversioned.probe.ran).toBe(false);
      expect(unversioned.error).toMatchObject({
        code: 'PO_INCOMPATIBLE',
        module: '@agimon-ai/po-core/native',
        export: 'NATIVE_HOST_API_VERSION',
        reason: 'app-too-old',
        requiredRange: '>=1.1.0 <2.0.0',
      });

      // App 1.0.0 -> app-too-old.
      const tooOld = evaluateWithHostVersion(firstSource, '1.0.0');
      expect(tooOld.probe.ran).toBe(false);
      expect(tooOld.error).toMatchObject({
        code: 'PO_INCOMPATIBLE',
        reason: 'app-too-old',
        hostVersion: '1.0.0',
      });

      // App 1.1.0 -> compatible.
      const ok = evaluateWithHostVersion(firstSource, '1.1.0');
      expect(ok.probe.ran).toBe(true);
      expect(ok.plugin).toEqual({ id: 'ranged' });

      expect(evaluateWithHostVersion(firstSource, '1.2.0').plugin).toEqual({ id: 'ranged' });

      // App 2.0.0 -> plugin-too-old.
      const pluginOld = evaluateWithHostVersion(firstSource, '2.0.0');
      expect(pluginOld.probe.ran).toBe(false);
      expect(pluginOld.error).toMatchObject({
        code: 'PO_INCOMPATIBLE',
        reason: 'plugin-too-old',
        requiredRange: '>=1.1.0 <2.0.0',
        hostVersion: '2.0.0',
      });

      // Range-only edit changes build key and compiled bytes.
      writeRange('>=1.0.0 <2.0.0');
      const second = await ensureGlobalNativeBuild({ poHome, pluginRoots: [pkg] });
      if (second.status !== 'built') throw new Error(JSON.stringify(second));
      expect(second.build.key).not.toBe(first.build.key);
      const secondSource = fs.readFileSync(
        path.join(second.build.pluginsDirectory, entriesOf(second.build, [pkg]).ranged),
        'utf8',
      );
      expect(secondSource).not.toBe(firstSource);
      // On older unversioned app, >=1.0.0 <2.0.0 falls through cleanly.
      expect(evaluateWithHostVersion(secondSource, undefined).plugin).toEqual({ id: 'ranged' });

      // Malformed range is rejected during manifest validation and excluded from the build.
      writeRange('^1.0.0');
      const notices: string[] = [];
      const invalid = await ensureGlobalNativeBuild({
        poHome,
        pluginRoots: [pkg],
        onNotice: (message) => notices.push(message),
      });
      expect(invalid.status).toBe('skipped');
      expect(notices.join('\n')).toContain('hostApiRange');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
