import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { build } from 'tsdown';
import { afterEach, describe, expect, it } from 'vitest';

import { BUILD_TARGET_PLATFORMS, GENERATED_ENTRY_FILENAMES, GENERATED_ENTRY_NAMES } from '../src/constants/layout';
import { StaleGeneratedError } from '../src/dataTypes/StaleGeneratedError';
import { defaultPluginId, generateExtension } from '../src/services/generate';
import { extensionSourceEntries, poExtension } from '../src/services/tsdownPreset';
import { writeGenerated } from '../src/services/writeGenerated';
import { setupModel, route } from './modelFixture';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const EMPTY = 'export default {};\n';

function packageWith(
  files: Record<string, string>,
  name = '@agimon-ai/po-plan',
  manifest: Record<string, unknown> = {},
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-generate-'));
  created.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...manifest, name }));
  for (const relative of Object.keys(files)) {
    const absolute = path.join(dir, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, files[relative] as string);
  }
  return dir;
}

const read = (dir: string, relative: string): string => fs.readFileSync(path.join(dir, relative), 'utf8');
const exists = (dir: string, relative: string): boolean => fs.existsSync(path.join(dir, relative));

describe('defaultPluginId', () => {
  it('strips the scope and the po prefix', () => {
    expect(defaultPluginId('@agimon-ai/po-plan')).toBe('plan');
    expect(defaultPluginId('@acme/my-extension')).toBe('my-extension');
    expect(defaultPluginId('po-grep')).toBe('grep');
  });
});

describe('generateExtension', () => {
  it('writes an entry for each host the tree contributes to', () => {
    const dir = packageWith({
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
      'src/extensions/(frontend)/tool/grep.web.tsx': EMPTY,
    });
    const result = generateExtension({ packageDir: dir });

    expect(result.targets).toEqual(['server', 'web']);
    for (const entry of ['server.ts', 'web.ts']) expect(exists(dir, `generated/${entry}`)).toBe(true);
  });

  it('writes no cockpit entry for a package with no browser half', () => {
    const dir = packageWith({
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
    });
    const result = generateExtension({ packageDir: dir });

    expect(result.targets).toEqual(['server']);
    expect(exists(dir, 'generated/web.ts')).toBe(false);
  });

  it('writes a host entry when the host has only a scope root', () => {
    const dir = packageWith({ 'src/extensions/workspaces/sessions/(backend)/root.server.ts': EMPTY });
    const result = generateExtension({ packageDir: dir });

    expect(result.targets).toEqual(['server']);
    expect(exists(dir, 'generated/server.ts')).toBe(true);
    expect(exists(dir, 'generated/web.ts')).toBe(false);
  });

  it('rejects a routed file naming the retired terminal platform, and writes nothing', () => {
    const dir = packageWith({
      'src/extensions/(backend)/tool/grep.cli.ts': EMPTY,
      'src/extensions/(backend)/tool/read.server.ts': EMPTY,
    });
    expect(() => generateExtension({ packageDir: dir })).toThrow(
      /the \.cli platform is retired[\s\S]*\(backend\)\/tool\/grep\.cli\.ts/u,
    );
    expect(exists(dir, 'generated/server.ts')).toBe(false);
  });

  it('deletes the stale terminal entry a package generated before the terminal host was removed', () => {
    const dir = packageWith({ 'src/extensions/(backend)/tool/grep.server.ts': EMPTY, 'generated/pi.ts': EMPTY });
    const result = generateExtension({ packageDir: dir });

    expect(result.changed).toContain('generated/pi.ts');
    expect(exists(dir, 'generated/pi.ts')).toBe(false);
    expect(exists(dir, 'generated/server.ts')).toBe(true);
  });

  it('builds a template-only package as a cockpit entry without agent capabilities', () => {
    const route = 'src/extensions/(frontend)/template/example-layout.web.tsx';
    const dir = packageWith({ [route]: EMPTY }, '@example/independent-template');
    const result = generateExtension({ packageDir: dir });
    expect(result.targets).toEqual(['web']);
    expect(result.notices).toEqual([]);
    expect(read(dir, 'generated/web.ts')).toContain("get templates(): WebPluginContributions['templates']");
    expect(read(dir, 'generated/web.ts')).toContain("id: 'example-layout'");
    expect(exists(dir, 'generated/server.ts')).toBe(false);
    fs.rmSync(path.join(dir, route));
    generateExtension({ packageDir: dir });
    expect(exists(dir, 'generated/web.ts')).toBe(false);
  });
  it('writes no backend entries for a cockpit-only package', () => {
    const dir = packageWith({ 'src/extensions/(frontend)/tab/Panel.web.tsx': EMPTY });
    const result = generateExtension({ packageDir: dir });

    expect(result.targets).toEqual(['web']);
    expect(exists(dir, 'generated/server.ts')).toBe(false);
  });

  it('takes the package name and plugin id from package.json', () => {
    const dir = packageWith({ 'src/extensions/(frontend)/tab/Panel.web.tsx': EMPTY }, '@agimon-ai/po-task');
    const result = generateExtension({ packageDir: dir });

    expect(result.packageName).toBe('@agimon-ai/po-task');
    expect(result.pluginId).toBe('task');
    expect(read(dir, 'generated/web.ts')).toContain("id: 'task',");
  });

  it('reports a second run as unchanged, so a watcher is not retriggered', () => {
    const dir = packageWith({
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
      'src/extensions/(frontend)/tool/grep.web.tsx': EMPTY,
    });
    expect(generateExtension({ packageDir: dir }).changed).toHaveLength(2);
    expect(generateExtension({ packageDir: dir }).changed).toEqual([]);
  });

  it('fails the build on a misplaced routed file', () => {
    const dir = packageWith({
      'src/extensions/(frontend)/tabs/Panel.tsx': EMPTY,
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
    });

    expect(() => generateExtension({ packageDir: dir })).toThrow(
      /misplaced routed files[\s\S]*src\/extensions\/\(frontend\)\/tabs/u,
    );
    expect(exists(dir, 'generated/server.ts')).toBe(false);
  });

  it('gathers scan and resolution notices instead of throwing with strictLayout: false', () => {
    const dir = packageWith({
      'src/extensions/(frontend)/tabs/Panel.tsx': EMPTY,
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
    });
    const result = generateExtension({ packageDir: dir, strictLayout: false });

    expect(result.notices).toHaveLength(1);
    expect(exists(dir, 'generated/server.ts')).toBe(true);
  });

  it('reports a platform this build has no host for, once, without dropping the rest', () => {
    const dir = packageWith({
      'src/extensions/(frontend)/tab/Panel.ios.tsx': EMPTY,
      'src/extensions/(frontend)/tab/Panel.web.tsx': EMPTY,
    });
    const result = generateExtension({ packageDir: dir });

    expect(result.notices).toEqual([
      {
        path: 'src/extensions/(frontend)/tab/Panel.ios.tsx',
        message:
          "'ios' is a forward-looking platform with no build target; this file is not emitted for server, web, native or mcp",
      },
    ]);
    expect(read(dir, 'generated/web.ts')).not.toContain('Panel.ios');
  });

  it('writes a native entry from .native files, and keeps them out of the cockpit entry', () => {
    const dir = packageWith({
      'src/extensions/workspaces/sessions/(frontend)/tool/task.native.tsx': EMPTY,
      'src/extensions/workspaces/sessions/(frontend)/tool/task.web.tsx': EMPTY,
    });
    const result = generateExtension({ packageDir: dir });

    expect(result.targets).toEqual(['web', 'native']);
    expect(result.notices).toEqual([]);
    expect(read(dir, 'generated/native.ts')).toContain('export const nativePlugin = defineNativePlugin({');
    expect(read(dir, 'generated/native.ts')).toContain('tool/task.native');
    expect(read(dir, 'generated/web.ts')).not.toContain('task.native');
  });

  it('writes no native entry from unsuffixed frontend files', () => {
    const dir = packageWith({ 'src/extensions/(frontend)/tab/Panel.tsx': EMPTY });
    const result = generateExtension({ packageDir: dir, strictLayout: false });

    expect(result.targets).toEqual(['web']);
    expect(exists(dir, 'generated/native.ts')).toBe(false);
  });

  it('removes an obsolete native entry when its last .native file disappears', () => {
    const file = 'src/extensions/(frontend)/tab/Panel.native.tsx';
    const dir = packageWith({ [file]: EMPTY });
    generateExtension({ packageDir: dir });
    expect(exists(dir, 'generated/native.ts')).toBe(true);

    fs.rmSync(path.join(dir, file));
    const result = generateExtension({ packageDir: dir });

    expect(result.changed).toEqual(['generated/native.ts']);
    expect(exists(dir, 'generated/native.ts')).toBe(false);
  });

  it('manages one generated file per build target, plus the retired entry and both clients', () => {
    expect(Object.keys(GENERATED_ENTRY_FILENAMES).sort()).toEqual([...BUILD_TARGET_PLATFORMS].sort());
    expect([...GENERATED_ENTRY_NAMES].sort()).toEqual(
      [
        ...Object.values(GENERATED_ENTRY_FILENAMES),
        'pi',
        'migrations',
        'migrations.postgres',
        'migrations.sqlite',
        'models.postgres',
        'models.sqlite',
        'client',
        'client.native',
      ].sort(),
    );
  });

  it('does nothing at all for a package with no routing root', () => {
    const dir = packageWith({ 'src/services/thing/index.ts': EMPTY });
    const result = generateExtension({ packageDir: dir });

    expect(result.targets).toEqual([]);
    expect(result.changed).toEqual([]);
  });

  it('removes an obsolete generated target when its last contribution disappears', () => {
    const dir = packageWith({ 'src/extensions/(frontend)/tab/Panel.web.tsx': EMPTY });
    generateExtension({ packageDir: dir });
    expect(exists(dir, 'generated/web.ts')).toBe(true);

    fs.rmSync(path.join(dir, 'src/extensions/(frontend)/tab/Panel.web.tsx'));
    const result = generateExtension({ packageDir: dir });

    expect(result.changed).toEqual(['generated/web.ts']);
    expect(exists(dir, 'generated/web.ts')).toBe(false);
  });

  it('removes a stale MCP entry when the package no longer has an MCP build', () => {
    const dir = packageWith({
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
      'generated/mcp.ts': EMPTY,
    });

    generateExtension({ packageDir: dir });

    expect(exists(dir, 'generated/mcp.ts')).toBe(false);
  });
});

describe('poExtension', () => {
  it('builds a browser-only package without an empty node config and syncs its manifest', async () => {
    const dir = packageWith({
      'src/extensions/(frontend)/template/example.web.ts': EMPTY,
      'tsconfig.web.json': '{}\n',
    });
    const config = poExtension({ packageDir: dir });
    expect(Array.isArray(config)).toBe(true);
    if (!Array.isArray(config)) throw new Error('expected browser config');
    expect(config).toHaveLength(1);
    expect(config[0]?.entry).toEqual({ 'extensions/web': 'generated/web.ts' });
    for (const entry of config) await build({ ...entry, cwd: dir, config: false, logLevel: 'silent' });
    expect(exists(dir, 'dist/extensions/web.mjs')).toBe(true);
    expect(JSON.parse(read(dir, 'package.json')).poWeb.client).toBe('./dist/extensions/web.mjs');
  });

  it.each(['webClient', 'apiContracts'])('keeps the named %s export when it is the only node entry', async (name) => {
    const dir = packageWith({ [`src/exports/${name}.ts`]: 'export const value = 1;\n' });
    const config = poExtension({ packageDir: dir });
    expect(Array.isArray(config)).toBe(false);
    if (Array.isArray(config)) throw new Error('expected one node config');
    await build({ ...config, cwd: dir, config: false, dts: false, logLevel: 'silent' });
    const manifest = JSON.parse(read(dir, 'package.json'));
    expect(manifest.exports[`./${name}`].import).toBe(`./dist/${name}.mjs`);
    expect(manifest.exports['.'].import).toBe(`./dist/${name}.mjs`);
  });
  it('removes the final MCP target without passing an empty entry to tsdown', async () => {
    const file = 'src/extensions/workspaces/sessions/(backend)/tool/example.mcp.ts';
    const dir = packageWith({
      [file]: EMPTY,
      'dist/extensions/mcp.mjs': EMPTY,
      'dist/extensions/mcp.cjs.map': EMPTY,
      'dist/extensions/mcp.d.mts': EMPTY,
      'dist/extensions/mcp.d.cts.map': EMPTY,
      'dist/extensions/server.mjs': EMPTY,
      'generated/server.ts': EMPTY,
    });
    const config = poExtension({ packageDir: dir, target: 'mcp' });
    expect(Array.isArray(config)).toBe(false);
    if (Array.isArray(config)) throw new Error('expected MCP config');
    await config.hooks?.['build:done']();
    expect(JSON.parse(read(dir, 'package.json')).poMcp).toBeDefined();
    // Simulate the artifacts emitted by the first build.
    for (const suffix of ['mjs', 'cjs.map', 'd.mts', 'd.cts.map']) {
      fs.writeFileSync(path.join(dir, `dist/extensions/mcp.${suffix}`), EMPTY);
    }
    fs.rmSync(path.join(dir, file));
    const empty = poExtension({ packageDir: dir, target: 'mcp' });
    expect(Array.isArray(empty)).toBe(false);
    if (Array.isArray(empty)) throw new Error('expected no-op MCP config');
    expect(empty.write).toBe(false);
    await build({ ...empty, cwd: dir, config: false, logLevel: 'silent' });
    expect(JSON.parse(read(dir, 'package.json')).poMcp).toBeUndefined();
    expect(exists(dir, 'generated/mcp.ts')).toBe(false);
    expect(fs.readdirSync(path.join(dir, 'dist/extensions'))).toEqual(['server.mjs']);
    expect(read(dir, 'generated/server.ts')).toBe(EMPTY);
  });

  it('keeps normal unbundled modules after an MCP-only build', async () => {
    const dir = packageWith({
      'src/exports/index.ts': "export { cliValue } from '../services/shared';\n",
      'src/services/shared.ts': "export const cliValue = 'cli';\nexport const mcpValue = 'mcp';\n",
      'src/extensions/workspaces/sessions/(backend)/tool/example.mcp.ts':
        "import { mcpValue } from '../../../../../services/shared';\nexport default mcpValue;\n",
    });
    const normal = poExtension({ packageDir: dir });
    const mcp = poExtension({ packageDir: dir, target: 'mcp' });
    expect(Array.isArray(normal)).toBe(false);
    expect(Array.isArray(mcp)).toBe(false);
    if (Array.isArray(normal) || Array.isArray(mcp)) throw new Error('expected node configs');

    await build({ ...normal, cwd: dir, config: false, dts: false, logLevel: 'silent' });
    await build({ ...mcp, cwd: dir, config: false, dts: false, logLevel: 'silent' });

    expect(exists(dir, 'dist/extensions/mcp.mjs')).toBe(true);
    await expect(import(pathToFileURL(path.join(dir, 'dist/index.mjs')).href)).resolves.toMatchObject({
      cliValue: 'cli',
    });
  });

  it('cleans renamed MCP modules and maps while preserving normal build outputs', async () => {
    const dir = packageWith({
      'src/extensions/workspaces/sessions/(backend)/tool/renamed.mcp.ts': EMPTY,
      'dist/extensions/mcp.mjs': EMPTY,
      'dist/tool/deleted.mcp.mjs': EMPTY,
      'dist/tool/deleted.mcp.mjs.map': EMPTY,
      'dist/tool/deleted.mcp.d.mts': EMPTY,
      'dist/tool/deleted.mcp.d.mts.map': EMPTY,
      'dist/tool/deleted.mcp.cjs': EMPTY,
      'dist/tool/deleted.mcp.d.cts': EMPTY,
      'dist/tool/normal.server.mjs': EMPTY,
      'dist/tool/mcp.mjs': EMPTY,
      'dist/tool/deleted.mcp.json': EMPTY,
      'dist/index.mjs': EMPTY,
    });
    const config = poExtension({ packageDir: dir, target: 'mcp' });
    expect(Array.isArray(config)).toBe(false);
    if (Array.isArray(config)) throw new Error('expected single MCP config');
    expect(read(dir, 'generated/mcp.ts')).toContain('renamed.mcp');
    // Previous MCP outputs remain available until build:done promotes the staged build.
    expect(exists(dir, 'dist/tool/deleted.mcp.mjs')).toBe(true);
    expect(exists(dir, 'dist/extensions/mcp.mjs')).toBe(true);
    if (!config.outDir) throw new Error('expected staged outDir');
    fs.mkdirSync(path.join(dir, config.outDir, 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(dir, config.outDir, 'extensions/mcp.mjs'), EMPTY);
    await config.hooks?.['build:done']();
    expect(fs.readdirSync(path.join(dir, 'dist/tool')).sort()).toEqual([
      'deleted.mcp.json',
      'mcp.mjs',
      'normal.server.mjs',
    ]);
    expect(read(dir, 'dist/index.mjs')).toBe(EMPTY);
  });

  it('keeps discovered export entry names in camel case', () => {
    const dir = packageWith({
      'src/exports/apiContracts.ts': EMPTY,
      'src/exports/logSinkTelemetry.ts': EMPTY,
    });
    const config = poExtension({ packageDir: dir });

    expect(Array.isArray(config)).toBe(true);
    if (!Array.isArray(config)) throw new Error('expected isolated API contracts config');
    expect(config[0]).toMatchObject({ hash: 'content' });
    expect(config.map((entry) => entry.entry)).toEqual([
      { apiContracts: 'src/exports/apiContracts.ts' },
      { logSinkTelemetry: 'src/exports/logSinkTelemetry.ts' },
    ]);
  });

  it('exports root skills and theme resources without treating them as build entries', () => {
    const dir = packageWith({
      'src/exports/index.ts': EMPTY,
      'skills/workflow-recovery/SKILL.md': '# Recovery\n',
      'themes/po-dark.json': '{}\n',
    });
    const config = poExtension({ packageDir: dir });
    expect(Array.isArray(config)).toBe(false);
    if (Array.isArray(config) || typeof config.exports === 'boolean') throw new Error('expected generated exports');

    expect(config.exports.customExports({ '.': { import: './dist/index.mjs' } })).toMatchObject({
      './skills/workflow-recovery/SKILL.md': './skills/workflow-recovery/SKILL.md',
      './themes/po-dark.json': './themes/po-dark.json',
    });
  });

  it('publishes ./extensions/server when a package has only a server extension entry', () => {
    const dir = packageWith({
      'src/extensions/workspaces/sessions/(backend)/command/metrics.server.ts': EMPTY,
    });
    const config = poExtension({ packageDir: dir });
    if (Array.isArray(config) || typeof config.exports === 'boolean') throw new Error('expected generated exports');

    expect(
      config.exports.customExports({
        '.': { import: './dist/extensions/server.mjs', require: './dist/extensions/server.cjs' },
      }),
    ).toMatchObject({
      './extensions/server': { import: './dist/extensions/server.mjs', require: './dist/extensions/server.cjs' },
    });
  });

  it('loads browser query assets asynchronously before emitting their bytes', async () => {
    const dir = packageWith({
      'src/extensions/(frontend)/template/example.web.tsx': EMPTY,
      'image.png': 'image-bytes',
    });
    const configs = poExtension({ packageDir: dir });
    if (!Array.isArray(configs)) throw new Error('expected frontend configs');
    const browser = configs.find((config) => config.platform === 'browser');
    if (browser?.platform !== 'browser') throw new Error('expected browser config');
    const plugin = browser.plugins[0]!;
    const emitted: unknown[] = [];
    const context = {
      emitFile(file: unknown) {
        emitted.push(file);
        return 'asset';
      },
    };
    expect(await plugin.load.call(context, `${path.join(dir, 'image.png')}?url`)).toContain('ROLLUP_FILE_URL_asset');
    // An explicit content-hashed fileName keeps asset reference ids independent of parallel load order.
    expect(emitted).toEqual([
      { type: 'asset', fileName: 'assets/image-LIZI0QPj.png', source: Buffer.from('image-bytes') },
    ]);
    expect(await plugin.load.call(context, 'plain.ts')).toBeUndefined();
  });

  it('uses the browser tsconfig when bundling frontend routes', () => {
    const dir = packageWith({
      'src/extensions/(frontend)/template/example.web.tsx': 'export default {};\n',
    });
    const config = poExtension({ packageDir: dir });

    expect(Array.isArray(config)).toBe(true);
    if (!Array.isArray(config)) throw new Error('expected browser config');
    expect(config.find((entry) => 'extensions/web' in entry.entry)).toMatchObject({
      dts: false,
      tsconfig: 'tsconfig.web.json',
    });
  });

  it('bundles the native half separately, through the Unistyles transform and the native tsconfig', () => {
    const dir = packageWith({
      'src/extensions/(frontend)/tab/Panel.native.tsx': EMPTY,
      'src/extensions/(frontend)/tab/Panel.web.tsx': EMPTY,
    });
    const config = poExtension({ packageDir: dir });

    expect(Array.isArray(config)).toBe(true);
    if (!Array.isArray(config)) throw new Error('expected frontend configs');
    const native = config.find((entry) => 'extensions/native' in entry.entry);
    expect(native).toMatchObject({
      entry: { 'extensions/native': 'generated/native.ts' },
      dts: false,
      exports: false,
      format: ['esm'],
      platform: 'neutral',
      fixedExtension: true,
      unbundle: false,
      tsconfig: 'tsconfig.native.json',
    });
    if (
      native === undefined ||
      !('deps' in native) ||
      !('neverBundle' in native.deps) ||
      typeof native.deps.neverBundle !== 'function'
    ) {
      throw new Error('expected the native config');
    }
    expect(native.plugins.map((plugin) => plugin.name)).toEqual(['po-unistyles-babel', 'po-di-driver-gate']);
    expect(native.deps.neverBundle('react-native')).toBe(true);
    expect(native.deps.neverBundle('react-native-unistyles/components/native/View')).toBe(true);
    expect(native.deps.neverBundle('effect')).toBe(false);
    expect(native.deps.neverBundle('effect/Data')).toBe(false);
    expect(native.deps.neverBundle('effect-other')).toBe(true);
    expect(native.deps.neverBundle('./generated/native.ts')).toBe(false);
    expect(native.deps.neverBundle(path.join(dir, 'src/extensions/(frontend)/tab/Panel.native.tsx'))).toBe(false);
    if (!('alwaysBundle' in native.deps)) throw new Error('expected native alwaysBundle');
    expect(native.deps.alwaysBundle.some((pattern) => pattern.test('effect'))).toBe(true);
    expect(native.deps.alwaysBundle.some((pattern) => pattern.test('effect/Data'))).toBe(true);
    expect(native.deps.alwaysBundle.some((pattern) => pattern.test('effect-other'))).toBe(false);
    expect(native.deps.alwaysBundle.some((pattern) => pattern.test('react-native'))).toBe(false);
    expect(config.find((entry) => 'extensions/web' in entry.entry)).toBeDefined();
  });

  it('syncs the manifest from the native build when a package has nothing else to build', async () => {
    const dir = packageWith({ 'src/extensions/(frontend)/tab/Panel.native.tsx': EMPTY });
    const config = poExtension({ packageDir: dir });

    expect(Array.isArray(config)).toBe(true);
    if (!Array.isArray(config)) throw new Error('expected the native config');
    expect(config).toHaveLength(1);
    expect(config[0]?.entry).toEqual({ 'extensions/native': 'generated/native.ts' });
    const out = path.join(dir, config[0]!.outDir!, 'extensions');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'native.mjs'), EMPTY);
    await config[0]?.hooks?.['build:done']();
    expect(JSON.parse(read(dir, 'package.json')).poNative.client).toBe('./dist/extensions/native.mjs');
  });

  it('shares one manifest sync between the esm and cjs builds finishing together', async () => {
    const dir = packageWith({ 'src/exports/index.ts': EMPTY });
    const config = poExtension({ packageDir: dir });
    if (Array.isArray(config)) throw new Error('expected one node config');
    const done = config.hooks!['build:done'];
    const esm = done();
    expect(done()).toBe(esm);
    await esm;
    const rebuild = done();
    expect(rebuild).not.toBe(esm);
    await rebuild;
    expect(() => JSON.parse(read(dir, 'package.json'))).not.toThrow();
  });
  it('does not clean outputs or change metadata in check mode', () => {
    const dir = packageWith({ 'dist/extensions/mcp.mjs': EMPTY });
    const manifest = read(dir, 'package.json');
    expect(poExtension({ packageDir: dir, target: 'mcp', check: true })).toMatchObject({ write: false });
    expect(read(dir, 'dist/extensions/mcp.mjs')).toBe(EMPTY);
    expect(read(dir, 'package.json')).toBe(manifest);
  });

  it('drops stale normal outputs on build:done while keeping the MCP build files', async () => {
    const dir = packageWith({
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
      'dist/extensions/pi.mjs': EMPTY,
      'dist/extensions/mcp.mjs': EMPTY,
      'dist/tool/read.mcp.d.mts': EMPTY,
    });
    const normal = poExtension({ packageDir: dir });
    if (Array.isArray(normal) || !normal.outDir) throw new Error('expected staged single node config');
    // Nothing is deleted at config load time.
    expect(exists(dir, 'dist/extensions/pi.mjs')).toBe(true);
    expect(exists(dir, 'dist/extensions/mcp.mjs')).toBe(true);
    expect(exists(dir, 'dist/tool/read.mcp.d.mts')).toBe(true);

    fs.mkdirSync(path.join(dir, normal.outDir, 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(dir, normal.outDir, 'extensions/server.mjs'), EMPTY);
    await normal.hooks?.['build:done']();
    expect(exists(dir, 'dist/extensions/pi.mjs')).toBe(false);
    expect(exists(dir, 'dist/extensions/server.mjs')).toBe(true);
    expect(exists(dir, 'dist/extensions/mcp.mjs')).toBe(true);
    expect(exists(dir, 'dist/tool/read.mcp.d.mts')).toBe(true);

    const mcp = poExtension({ packageDir: dir, target: 'mcp' });
    if (Array.isArray(mcp)) throw new Error('expected single MCP config');
    expect(exists(dir, 'dist/extensions/mcp.mjs')).toBe(true);
    await mcp.hooks?.['build:done']();
    expect(exists(dir, 'dist/extensions/mcp.mjs')).toBe(false);
    expect(exists(dir, 'dist/tool/read.mcp.d.mts')).toBe(false);
    expect(exists(dir, 'dist/extensions/server.mjs')).toBe(true);
  });
  it('generates ignored entries during CI builds unless check mode is explicit', () => {
    const dir = packageWith({
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
    });
    const previous = process.env.CI;
    process.env.CI = '1';
    try {
      expect(() => poExtension({ packageDir: dir })).not.toThrow();
      expect(exists(dir, 'generated/server.ts')).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.CI;
      else process.env.CI = previous;
    }
  });
});

describe('the staleness contract', () => {
  it('throws under check when a generated entry is out of date, and writes nothing', () => {
    const dir = packageWith({ 'src/extensions/(backend)/tool/grep.server.ts': EMPTY });
    generateExtension({ packageDir: dir });

    fs.writeFileSync(path.join(dir, 'generated/server.ts'), '// hand-edited\n');
    expect(() => generateExtension({ packageDir: dir, check: true })).toThrow(StaleGeneratedError);
    expect(read(dir, 'generated/server.ts')).toBe('// hand-edited\n');
  });

  it('passes under check when the committed entries match the tree', () => {
    const dir = packageWith({ 'src/extensions/(backend)/tool/grep.server.ts': EMPTY });
    generateExtension({ packageDir: dir });
    expect(() => generateExtension({ packageDir: dir, check: true })).not.toThrow();
  });

  it('names every stale file so the message is actionable', () => {
    const dir = packageWith({ 'src/extensions/(backend)/tool/grep.server.ts': EMPTY });
    try {
      writeGenerated(
        dir,
        new Map([
          ['a.ts', 'x'],
          ['b.ts', 'y'],
        ]),
        true,
      );
      expect.unreachable('expected a StaleGeneratedError');
    } catch (error) {
      expect((error as StaleGeneratedError).stale).toEqual(['a.ts', 'b.ts']);
    }
  });

  it('creates missing directories when it writes', () => {
    const dir = packageWith({});
    writeGenerated(dir, new Map([['deep/nested/file.ts', 'contents']]));
    expect(read(dir, 'deep/nested/file.ts')).toBe('contents');
  });
});

describe('extensionSourceEntries', () => {
  it('maps public subpaths to their source files, including the generated server entry', () => {
    const dir = packageWith({
      'src/exports/index.ts': EMPTY,
      'src/exports/apiContracts.ts': EMPTY,
      'src/exports/types.d.ts': EMPTY,
      'src/extensions/(backend)/tool/grep.server.ts': EMPTY,
    });
    expect(extensionSourceEntries(dir)).toEqual({
      index: 'src/exports/index.ts',
      apiContracts: 'src/exports/apiContracts.ts',
    });
    generateExtension({ packageDir: dir });
    expect(extensionSourceEntries(dir)['extensions/server']).toBe('generated/server.ts');
  });
});

describe('onboarding routing', () => {
  it('generates platform-specific setup with path-derived ids and no native web fallback', () => {
    const dir = packageWith({
      'src/extensions/(frontend)/onboarding/setup.web.tsx': EMPTY,
      'src/extensions/(frontend)/onboarding/setup.native.tsx': EMPTY,
      'src/extensions/(frontend)/onboarding/web-only.web.tsx': EMPTY,
    });
    expect(generateExtension({ packageDir: dir }).targets).toEqual(['web', 'native']);
    for (const target of ['web', 'native']) {
      const entry = read(dir, `generated/${target}.ts`);
      expect(entry).toContain(`onboarding/setup.${target}`);
      expect(entry).not.toContain(`onboarding/setup.${target === 'web' ? 'native' : 'web'}`);
      expect(entry).toContain("get onboarding(): WebPluginContributions['onboarding']");
      expect(entry).toContain("{ id: 'setup' }");
      expect(entry).toContain("packageName: '@agimon-ai/po-plan'");
    }
    expect(read(dir, 'generated/native.ts')).not.toContain('web-only');
  });
});

it('ships only declarative migrations in a separate bundle and removes stale namespaces', async () => {
  const abi = 'node_modules/@agimon-ai/po-core';
  const fixture = () =>
    packageWith(
      {
        [`${abi}/package.json`]: JSON.stringify({ type: 'module', exports: { './pluginAbi': './abi.js' } }),
        [`${abi}/abi.js`]: `
      export const defineEffectServerPlugin = value => value;
      export const gateRoot = () => value => value;
    `,
        'src/extensions/(backend)/root.server.ts': `
      import { writeFileSync } from 'node:fs';
      writeFileSync('loaded', 'runtime');
      export default () => { throw new Error('mounted'); };
    `,
      },
      'po-fixture',
      { version: '1.0.0', type: 'module', files: ['dist'], pi: { extensions: ['./dist/custom.mjs'] } },
    );
  const dir = fixture();
  setupModel(dir);
  async function rebuild(dir: string) {
    for (const config of [poExtension({ packageDir: dir })].flat()) {
      await build({ ...config, cwd: dir, config: false, dts: false, logLevel: 'silent' });
    }
    return JSON.parse(read(dir, 'package.json'));
  }
  const manifest = await rebuild(dir);
  const dists = ['migrations.sqlite', 'migrations.postgres', 'models.sqlite', 'models.postgres'].map(
    (name) => `./dist/extensions/${name}.mjs`,
  );
  const [dist, postgresDist] = dists as [string, string];
  expect(manifest.pi).toEqual({ extensions: ['./dist/custom.mjs'] });
  const sha256 = expect.stringMatching(/^[0-9a-f]{64}$/u);
  expect(manifest.poServer.migrations).toEqual({
    version: 2,
    namespaces: [{ prefix: sanitizePluginDbPrefix('po-fixture'), dialects: ['sqlite', 'postgres'] }],
    models: [{ name: 'items', contract: sha256 }],
    dialects: {
      sqlite: { migrations: dists[0], models: dists[2], checksums: [sha256] },
      postgres: { migrations: dists[1], models: dists[3], checksums: [sha256] },
    },
  });
  expect(manifest.exports['./extensions/models.sqlite']).toEqual({
    types: './dist/extensions/models.sqlite.d.mts',
    default: './dist/extensions/models.sqlite.mjs',
  });
  for (const file of dists) {
    const other = file.includes('sqlite') ? /postgres|pg-core/u : /sqlite/u;
    expect(read(dir, file), file).not.toMatch(other);
  }
  expect(read(dir, 'generated/server.ts')).not.toContain('/model/');
  const identity = JSON.parse(read(dir, 'dist/po-runtime-identity.json'));
  expect(identity.sourceFiles).toContain('generated/migrations.sqlite.ts');
  for (const file of dists) expect(identity.outputFiles).toContain(file.slice(2));
  const output = read(dir, dist);
  expect(output).not.toContain('@agimon-ai/po-core/pluginAbi');
  const other = fixture();
  setupModel(other);
  expect((await rebuild(other)).poServer.migrations).toEqual(manifest.poServer.migrations);
  const artifacts = [...fs.globSync('drizzle/**/*.*', { cwd: dir }), 'generated/migrations.ts', ...dists];
  expect(artifacts).toHaveLength(10);
  for (const file of artifacts)
    expect(fs.readFileSync(path.join(dir, file)).equals(fs.readFileSync(path.join(other, file))), file).toBe(true);
  await rebuild(dir);
  expect(read(dir, dist)).toBe(output);
  fs.unlinkSync(path.join(dir, 'loaded'));
  const npm = (...args: string[]) =>
    execFileSync('npm', [...args, '--ignore-scripts', '--offline', '--silent'], { cwd: dir, encoding: 'utf8' });
  const tarball = npm('pack').trim();
  execFileSync('tar', ['-xzf', tarball], { cwd: dir });
  const installed = 'package';
  const packed = JSON.parse(read(dir, `${installed}/package.json`)).poServer.migrations;
  expect(packed).toEqual(manifest.poServer.migrations);
  const values = (paths: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'console.log(JSON.stringify(await Promise.all(process.argv.slice(1).map(async file => (await import(file)).default))))',
          ...paths,
        ],
        { cwd: dir, encoding: 'utf8' },
      ),
    );
  const [workspace, postgres] = values([dist, postgresDist]);
  expect(workspace).toHaveLength(1);
  expect(workspace[0].ownerPackage).toBe('po-fixture');
  expect(workspace[0].migrations.sqlite[0].statements.at(-1)).toContain('SELECT 1; SELECT 2; END');
  expect(Object.keys(workspace[0].migrations)).toEqual(['sqlite']);
  expect(values([`./${installed}/${packed.dialects.sqlite.migrations}`])).toEqual([workspace]);
  const migrationData = { sqlite: workspace, postgres };
  expect(JSON.parse(read(dir, 'dist/po-server-graph.json')).migrationData).toEqual(migrationData);
  expect(JSON.parse(read(dir, installed + '/dist/po-server-graph.json')).migrationData).toEqual(migrationData);
  expect(exists(dir, 'loaded')).toBe(false);
  fs.rmSync(path.join(dir, route), { recursive: true });
  const next = await rebuild(dir);
  expect(next.poServer.migrations).toBeUndefined();
  expect(JSON.parse(read(dir, 'dist/po-server-graph.json')).migrationData).toBeUndefined();
  expect(Object.keys(next.exports).filter((name) => /models|migrations/u.test(name))).toEqual([]);
  for (const file of dists) expect(exists(dir, file)).toBe(false);
  expect(exists(dir, 'generated/migrations.ts')).toBe(false);
}, 120000);

it('removes migration metadata when the last declaration was the only server file', async () => {
  const dir = packageWith({ 'generated/migrations.ts': EMPTY, 'dist/extensions/migrations.mjs': EMPTY }, 'demo', {
    poServer: { migrations: { version: 1 } },
  });
  for (const config of [poExtension({ packageDir: dir })].flat())
    await build({ ...config, cwd: dir, config: false, logLevel: 'silent' });
  expect(JSON.parse(read(dir, 'package.json')).poServer).toBeUndefined();
  expect(exists(dir, 'dist/extensions/migrations.mjs')).toBe(false);
  expect(exists(dir, 'generated/migrations.ts')).toBe(false);
});
