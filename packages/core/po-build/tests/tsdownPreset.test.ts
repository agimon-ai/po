import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterEach, expect, it } from 'vitest';

import { poExtension } from '../src/services/tsdownPreset';
import { packagePublication } from '../src/services/tsdownPreset/sync';

const created: string[] = [];
afterEach(() => {
  for (const directory of created.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

it("keeps a web file's own stylesheet as an import for the cockpit to compile", () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tsdown-css-'));
  created.push(packageDir);
  const fill = path.join(packageDir, 'src', 'extensions', '(frontend)', 'fill', 'Frame.composer-region.web.tsx');
  fs.mkdirSync(path.dirname(fill), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), '{"name":"demo","type":"module"}');
  fs.writeFileSync(fill, "import './own.css';\nexport default { component: () => null };\n");

  const configs = [poExtension({ packageDir })].flat();
  const browser = configs.find((config) => config.platform === 'browser');
  const plugin = browser?.plugins[0] as { resolveId(source: string, importer?: string): unknown };

  expect(plugin.resolveId('./own.css', fill)).toEqual({ id: path.join(path.dirname(fill), 'own.css'), external: true });
  expect(plugin.resolveId('./Frame', fill)).toBeUndefined();
});

it('opts into a CommonJS bridge for an import-only Pi peer without changing the ESM import', async () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tsdown-pi-'));
  created.push(packageDir);
  const name = '@earendil-works/pi-coding-agent';
  const peer = path.join(packageDir, 'node_modules', name);
  const exportsDir = path.join(packageDir, 'src/exports');
  fs.mkdirSync(peer, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });
  fs.writeFileSync(path.join(peer, 'package.json'), JSON.stringify({ name, exports: { import: './index.mjs' } }));
  fs.writeFileSync(path.join(peer, 'index.mjs'), 'export const runner = {};');
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({ name: 'demo', peerDependencies: { [name]: '1.8.0' } }),
  );
  fs.writeFileSync(path.join(exportsDir, 'index.ts'), `export { runner } from '${name}';`);

  const [defaultNode] = [poExtension({ packageDir })].flat();
  expect(defaultNode?.format).toEqual({ esm: {}, cjs: { dts: false } });
  const [node] = [poExtension({ packageDir, piCodingAgentInterop: true })].flat();
  if (node?.platform !== 'node') throw new Error('Missing Node build');
  await build({ ...node, cwd: packageDir, config: false, dts: false, logLevel: 'silent' });

  const readDist = (file: string) => fs.readFileSync(path.join(packageDir, 'dist', file), 'utf8');
  expect(readDist('interop/piCodingAgent.mjs')).toBe(`export * from '${name}';\n`);
  expect(readDist('index.mjs')).toContain(name);
  expect(readDist('index.cjs')).toContain('./interop/piCodingAgent.mjs');
  expect(readDist('index.cjs')).not.toContain(name);
  execFileSync(
    process.execPath,
    [
      '-e',
      `
    const assert = require('node:assert/strict');
    const cjs = require('./dist/index.cjs');
    Promise.all([import('./dist/index.mjs'), import('${name}')]).then(([esm, peer]) => {
      assert.equal(cjs.runner, peer.runner);
      assert.equal(esm.runner, peer.runner);
    });
  `,
    ],
    { cwd: packageDir },
  );
});

it('keeps dist outputs intact during build, rewrites staged exports, and prunes stale owned files', async () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tsdown-stage-'));
  created.push(packageDir);
  const exportsDir = path.join(packageDir, 'src/exports');
  const distDir = path.join(packageDir, 'dist');
  fs.mkdirSync(exportsDir, { recursive: true });
  fs.mkdirSync(path.join(distDir, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  fs.writeFileSync(path.join(exportsDir, 'index.ts'), 'export type Version = 2;\n');
  fs.writeFileSync(path.join(exportsDir, 'codemodeContract.ts'), 'export const contract = "v2";\n');

  // Seed previous build outputs: active entries, stale entry, stale nested dir, and an MCP-owned file.
  fs.writeFileSync(path.join(distDir, 'codemodeContract.mjs'), 'export const contract = "v1";\n');
  fs.writeFileSync(path.join(distDir, 'stale-chunk-old.mjs'), 'export const stale = true;\n');
  fs.mkdirSync(path.join(distDir, 'stale-dir'), { recursive: true });
  fs.writeFileSync(path.join(distDir, 'stale-dir', 'old.mjs'), 'export const old = true;\n');
  fs.writeFileSync(path.join(distDir, 'extensions', 'mcp.mjs'), 'export const mcp = true;\n');

  const [node] = [poExtension({ packageDir })].flat();
  if (node?.platform !== 'node') throw new Error('Missing Node build');
  expect(node.outDir).toMatch(/^\.po-dist-stage-/u);

  // Previous dist must still be intact immediately after poExtension() config load.
  expect(fs.readFileSync(path.join(distDir, 'codemodeContract.mjs'), 'utf8')).toContain('v1');
  expect(fs.existsSync(path.join(distDir, 'stale-chunk-old.mjs'))).toBe(true);

  let observedDuringBuild: string | undefined;
  const observer = {
    name: 'observe-dist',
    buildStart() {
      observedDuringBuild = fs.readFileSync(path.join(distDir, 'codemodeContract.mjs'), 'utf8');
    },
  };
  await build({
    ...node,
    hooks: {
      'build:done': () => {
        expect(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).toBe(
          JSON.stringify({ name: 'demo', type: 'module' }),
        );
        return node.hooks!['build:done']();
      },
    },
    plugins: [...node.plugins, observer],
    cwd: packageDir,
    config: false,
    dts: false,
    logLevel: 'silent',
  });

  expect(fs.readFileSync(path.join(distDir, 'index.cjs'), 'utf8')).toContain('module.exports');
  expect(observedDuringBuild).toContain('v1');
  expect(fs.readFileSync(path.join(distDir, 'codemodeContract.mjs'), 'utf8')).toContain('v2');
  expect(fs.existsSync(path.join(distDir, 'stale-chunk-old.mjs'))).toBe(false);
  expect(fs.existsSync(path.join(distDir, 'stale-dir'))).toBe(false);
  expect(fs.readFileSync(path.join(distDir, 'extensions', 'mcp.mjs'), 'utf8')).toContain('mcp');
  expect(fs.existsSync(path.join(packageDir, node.outDir!))).toBe(false);

  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
    exports: Record<string, unknown>;
  };
  expect(JSON.stringify(manifest)).not.toContain('.po-dist-stage-');
  expect(manifest).toMatchObject({ main: './dist/index.cjs', module: './dist/index.mjs' });
  expect(manifest.exports['./codemodeContract']).toEqual({
    import: './dist/codemodeContract.mjs',
    require: './dist/codemodeContract.cjs',
  });

  const identity = JSON.parse(fs.readFileSync(path.join(distDir, 'po-runtime-identity.json'), 'utf8')) as {
    version: number;
    outputFiles: string[];
  };
  expect(identity.version).toBe(1);
  expect(identity.outputFiles).toContain('dist/codemodeContract.mjs');
  expect(identity.outputFiles).not.toContain('dist/stale-chunk-old.mjs');
});

it('preserves existing dist outputs when a build fails before build:done', async () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tsdown-fail-'));
  created.push(packageDir);
  const exportsDir = path.join(packageDir, 'src/exports');
  const distDir = path.join(packageDir, 'dist');
  fs.mkdirSync(exportsDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  fs.writeFileSync(path.join(exportsDir, 'codemodeContract.ts'), 'export const broken = ;\n');
  fs.writeFileSync(path.join(distDir, 'codemodeContract.mjs'), 'export const contract = "v1";\n');

  const [node] = [poExtension({ packageDir })].flat();
  if (node?.platform !== 'node') throw new Error('Missing Node build');
  await expect(build({ ...node, cwd: packageDir, config: false, dts: false, logLevel: 'silent' })).rejects.toThrow();

  expect(fs.readFileSync(path.join(distDir, 'codemodeContract.mjs'), 'utf8')).toContain('v1');
});

it('keeps MCP outputs until build:done and removes them on empty MCP build', async () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tsdown-empty-mcp-'));
  created.push(packageDir);
  const distDir = path.join(packageDir, 'dist');
  fs.mkdirSync(path.join(distDir, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  fs.writeFileSync(path.join(distDir, 'index.mjs'), 'export const main = true;\n');
  fs.writeFileSync(path.join(distDir, 'extensions', 'mcp.mjs'), 'export const mcp = true;\n');

  const [mcp] = [poExtension({ packageDir, target: 'mcp' })].flat();
  expect(fs.existsSync(path.join(distDir, 'extensions', 'mcp.mjs'))).toBe(true);
  await mcp?.hooks?.['build:done']();

  expect(fs.existsSync(path.join(distDir, 'extensions', 'mcp.mjs'))).toBe(false);
  expect(fs.existsSync(path.join(distDir, 'index.mjs'))).toBe(true);
});

it('rejects stale candidates and missing declared Worker output without replacing the live generation', async () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-fenced-'));
  created.push(packageDir);
  fs.mkdirSync(path.join(packageDir, 'src/exports'), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'src/exports/index.ts'), 'export {}');
  const manifest = path.join(packageDir, 'package.json');
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      name: 'demo',
      exports: { '.': { workerd: './dist/worker/index.mjs', import: './dist/index.mjs' } },
    }),
  );
  const stage = (version: string, worker: boolean) => {
    const config = [poExtension({ packageDir })].flat()[0]!;
    const out = path.join(packageDir, config.outDir!);
    fs.mkdirSync(path.join(out, 'worker'), { recursive: true });
    fs.writeFileSync(path.join(out, 'index.mjs'), version);
    if (worker) fs.writeFileSync(path.join(out, 'worker/index.mjs'), version);
    return config.hooks!['build:done'];
  };
  const stale = stage('old', true);
  await expect(stage('incomplete', false)()).rejects.toThrow(/worker/u);
  await stage('valid', true)();
  await expect(stale()).rejects.toThrow(/Superseded/u);
  expect(fs.readFileSync(path.join(packageDir, 'dist/index.mjs'), 'utf8')).toBe('valid');
  expect(fs.readFileSync(path.join(packageDir, 'dist/worker/index.mjs'), 'utf8')).toBe('valid');
});

it('recovers the previous manifest and outputs after interruption before the commit point', () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-recovery-'));
  created.push(packageDir);
  const name = '.po-package-abcdef';
  const candidate = path.join(packageDir, name);
  fs.mkdirSync(path.join(candidate, '.previous'), { recursive: true });
  fs.writeFileSync(path.join(candidate, '.previous/index.mjs'), 'old');
  fs.writeFileSync(path.join(candidate, '.manifest'), JSON.stringify({ name: 'previous' }));
  fs.writeFileSync(path.join(candidate, '.revision'), 'uncommitted');
  fs.writeFileSync(path.join(candidate, '.journal'), JSON.stringify({ pid: 2147483647, name }));
  fs.linkSync(path.join(candidate, '.journal'), path.join(packageDir, '.po-publication.lock'));
  fs.mkdirSync(path.join(packageDir, 'dist'));
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'next' }));
  poExtension({ packageDir });
  expect(fs.readFileSync(path.join(packageDir, 'dist/index.mjs'), 'utf8')).toBe('old');
  expect(JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).name).toBe('previous');
  expect(fs.existsSync(path.join(packageDir, '.po-publication.lock'))).toBe(false);
});

it('validates split MCP targets on the second pass of a clean build', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-clean-mcp-'));
  created.push(root);
  fs.writeFileSync(path.join(root, 'tsdown.mcp.config.ts'), 'export default {}');
  const manifest = {
    main: './dist/index.mjs',
    scripts: { build: 'tsdown && pnpm build:mcp', 'build:mcp': 'tsdown --config tsdown.mcp.config.ts' },
    poMcp: { dist: './dist/extensions/mcp.mjs', ui: { dist: './dist/extensions/mcp-ui.mjs' } },
  };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
  const publish = async (owner: 'mcp' | 'normal', files: string[]) => {
    const stage = fs.mkdtempSync(path.join(root, '.po-dist-stage-'));
    fs.mkdirSync(path.join(stage, 'extensions'));
    for (const file of files) fs.writeFileSync(path.join(stage, file), 'export {}');
    await packagePublication(root, stage, owner, false).publish(async () => {});
  };
  await expect(publish('normal', [])).rejects.toThrow('index.mjs');
  await publish('normal', ['index.mjs']);
  await expect(publish('mcp', ['extensions/mcp.mjs'])).rejects.toThrow('mcp-ui.mjs');
  await publish('mcp', ['extensions/mcp.mjs', 'extensions/mcp-ui.mjs']);
  expect(fs.existsSync(path.join(root, 'dist/index.mjs'))).toBe(true);
});
