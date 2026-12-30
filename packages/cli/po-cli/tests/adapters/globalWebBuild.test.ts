import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { mountStylePaths } from '@agimon-ai/po-host-node/webCompositions';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost, pathToFileURL } from '../../src/bin/hostBootstrap';
import {
  compositionPackageRoots,
  ensureGlobalWebBuild,
  type GlobalWebBuildRecord,
  duplicatePluginCopies,
  mountWebPluginIds,
  mountWebPluginSlots,
  newestGlobalWebBuildKey,
  readGlobalWebBuildRecord,
  readGlobalWebBuildStatus,
  unslottedWebPackages,
  webHostVersion,
  webShellLocaleRoots,
} from '../../src/builders/web';
import { bundleCockpitWeb, manifestClosure } from '../../src/builders/web/bundle';
import { classifyOptionalBundleAssets } from '../../src/builders/web/bundleAssetPolicy';
import { devPluginRoots } from '../../src/builders/web/webDevRoots';
import { declaredPluginsOf, pluginSlot } from '../../src/builders/web/webPluginManifest';

let cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function webPackage(): string {
  const root = tempDir('po-webhost-');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-web' }));
  return root;
}

/** A plugin package whose client entry imports a sibling module. */
function pluginPackage(pluginId: string): string {
  const root = tempDir(`po-plugin-${pluginId}-`);
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: pluginId, poWeb: { pluginId, scopes: ['workspace'], client: './src/web/index.ts' } }),
  );
  fs.mkdirSync(path.join(root, 'src', 'web'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'web', 'index.ts'), "export * from './view';\n");
  fs.writeFileSync(path.join(root, 'src', 'web', 'view.ts'), 'export const view = 1;\n');
  return root;
}

/** A build record of one plugin copy whose slot entry reaches nothing else. */
async function pluginRecord(pluginId: string, packageDir: string, isHost: boolean) {
  const slot = await pluginSlot({ pluginId, packageDir, isHost });
  return { pluginId, slot, packageDir, isHost, entry: `slots/${slot}.js`, files: [`slots/${slot}.js`], css: [] };
}

function fakeRunBuild(pluginIds: Record<string, string>) {
  return vi.fn(async (request: { hostRoot: string; pluginRoots: string[]; outDir: string }) => {
    fs.mkdirSync(path.join(request.outDir, 'web'), { recursive: true });
    fs.mkdirSync(path.join(request.outDir, 'plugins', 'assets'), { recursive: true });
    const plugins = await Promise.all(
      Object.entries(pluginIds).map(([pluginId, packageDir]) => pluginRecord(pluginId, packageDir, false)),
    );
    const baseStyle = 'assets/base-1.css';
    fs.writeFileSync(path.join(request.outDir, 'plugins', baseStyle), '.shared{}');
    const pluginStyles = Object.fromEntries(plugins.map(({ slot }) => [slot, baseStyle]));
    for (const plugin of plugins) plugin.files.push(baseStyle);
    return {
      assetsDir: path.join(request.outDir, 'web'),
      pluginsDir: path.join(request.outDir, 'plugins'),
      plugins,
      pluginStyles,
      baseStyle,
    };
  });
}

describe('the global web build', () => {
  it('bundles a shell and plugin with shared runtime facades and complete stylesheet records', async () => {
    const hostRoot = webPackage();
    fs.symlinkSync(
      new URL('../../../../clients/po-web/node_modules', import.meta.url),
      path.join(hostRoot, 'node_modules'),
    );
    const client = path.join(hostRoot, 'src/web');
    fs.mkdirSync(path.join(client, 'app'), { recursive: true });
    fs.mkdirSync(path.join(client, 'styles'), { recursive: true });
    fs.writeFileSync(path.join(client, 'index.html'), '<script type="module" src="./app/main.ts"></script>');
    fs.writeFileSync(
      path.join(client, 'app/main.ts'),
      "import { webPlugins } from './webPlugins.generated'; import '../styles/app.css'; document.title = String(webPlugins.length);",
    );
    fs.writeFileSync(path.join(client, 'app/webPlugins.generated.ts'), 'export const webPlugins = [];');
    fs.writeFileSync(path.join(client, 'styles/webPluginSources.generated.css'), '');
    fs.writeFileSync(
      path.join(client, 'styles/app.css'),
      "@import 'tailwindcss'; @import './webPluginSources.generated.css'; .shared { color: red; }",
    );
    const plugin = pluginPackage('alpha');
    const brain = { version: 1, slots: [], fills: [], diagnostics: ['Fixture metadata'] };
    const manifestFile = path.join(plugin, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, poWeb: { ...manifest.poWeb, brain } }));
    fs.writeFileSync(
      path.join(plugin, 'src/web/index.ts'),
      "import { createElement } from 'react'; import * as store from '@tanstack/store'; import './plugin.css'; export const webPlugin = { id: 'alpha', store, render: () => createElement('div') };",
    );
    fs.writeFileSync(path.join(plugin, 'src/web/plugin.css'), '.alpha { color: blue; }');
    const beta = pluginPackage('beta');
    fs.writeFileSync(path.join(beta, 'src/web/index.ts'), "export const webPlugin = { id: 'beta' };");
    const outDir = tempDir('po-bundle-');
    const built = await bundleCockpitWeb({ hostRoot, pluginRoots: [plugin, plugin, beta], outDir });
    expect(built.pluginIds).toEqual(['alpha', 'beta']);
    expect(JSON.parse(fs.readFileSync(path.join(outDir, 'pluginRoots.json'), 'utf8'))).toEqual([plugin, beta]);
    expect(built.plugins[1]?.brain).toBeUndefined();
    expect(fs.existsSync(path.join(built.assetsDir, 'index.html'))).toBe(true);
    expect(fs.readFileSync(path.join(built.pluginsDir, built.baseStyle), 'utf8')).toContain('.shared');
    const record = built.plugins[0]!;
    expect(record.brain).toEqual({ packageName: 'alpha', metadata: brain });
    expect(record.css.length).toBeGreaterThan(0);
    expect(record.files).toContain(built.baseStyle);
    expect(built.pluginStyles[record.slot]).toBe(built.baseStyle);
    for (const file of record.files) expect(fs.existsSync(path.join(built.pluginsDir, file))).toBe(true);
    const modules = record.files
      .filter((file) => file.endsWith('.js'))
      .map((file) => fs.readFileSync(path.join(built.pluginsDir, file), 'utf8'))
      .join('\n');
    expect(modules).toContain('PoWebPluginRuntime.react');
    expect(modules).toContain('PoWebPluginRuntime.tanstackStore');
  });

  it('prefers explicit dev roots and safely filters or refuses a saved roots document', () => {
    expect(devPluginRoots({ envValue: ' one ; ; two ', rootsFileText: '["ignored"]', delimiter: ';' })).toEqual([
      'one',
      'two',
    ]);
    for (const envValue of [undefined, ' ']) {
      expect(devPluginRoots({ envValue, rootsFileText: '["saved", 42, null]', delimiter: ':' })).toEqual(['saved']);
      for (const rootsFileText of [undefined, 'broken', '{}'])
        expect(devPluginRoots({ envValue, rootsFileText, delimiter: ':' })).toEqual([]);
    }
  });
  it('builds once into a renamed key directory and reuses an existing key', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const beta = pluginPackage('beta');
    const runBuild = fakeRunBuild({ alpha, beta });
    const input = { poHome: home, pluginRoots: [alpha, beta], runBuild, resolveWebRoot: () => webRoot };

    const first = await ensureGlobalWebBuild(input);
    expect(first.status).toBe('built');
    expect(runBuild).toHaveBeenCalledTimes(1);
    const outDir = runBuild.mock.calls[0]![0].outDir;
    expect(path.basename(outDir).startsWith('.')).toBe(true);
    expect(fs.existsSync(outDir)).toBe(false);
    if (first.status !== 'built') throw new Error('unreachable');
    const keyDir = path.join(home, 'build', 'web', first.build.key);
    expect(fs.existsSync(path.join(keyDir, 'build.json'))).toBe(true);
    expect(first.build.pluginsDirectory).toBe(path.join(keyDir, 'plugins'));
    expect(fs.readdirSync(path.join(home, 'build', 'web'))).toEqual([first.build.key]);

    const second = await ensureGlobalWebBuild(input);
    expect(second).toMatchObject({ status: 'cached', build: { key: first.build.key } });
    expect(runBuild).toHaveBeenCalledTimes(1);

    // Every plugin shares one Tailwind stylesheet, deduplicated within a mount.
    const build = first.build;
    const [alphaSlot] = mountWebPluginSlots(build, [alpha]);
    const [betaSlot] = mountWebPluginSlots(build, [beta]);
    expect(build.pluginStyles[alphaSlot!]).toBe(build.baseStyle);
    expect(build.pluginStyles[betaSlot!]).toBe(build.baseStyle);
    expect(mountStylePaths(build, [alphaSlot!, betaSlot!])).toEqual([`/${build.baseStyle}`]);
    expect(mountWebPluginIds(build, [alpha])).toEqual(['alpha']);
    expect(mountStylePaths(build, [alphaSlot!])).toEqual([`/${build.pluginStyles[alphaSlot!]}`]);
    expect(mountStylePaths(build, [betaSlot!])).toEqual([`/${build.pluginStyles[betaSlot!]}`]);
  });

  it('keys metadata changes and retains each built generation instead of rereading newer manifests', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const manifestPath = path.join(alpha, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.poWeb.brain = { version: 1, slots: [], fills: [], diagnostics: ['first generation'] };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const baseBuild = fakeRunBuild({ alpha });
    const runBuild = async (request: Parameters<typeof baseBuild>[0]) => {
      const built = await baseBuild(request);
      const [plugin] = await declaredPluginsOf(alpha, JSON.parse(fs.readFileSync(manifestPath, 'utf8')), false);
      return { ...built, plugins: built.plugins.map((record) => ({ ...record, brain: plugin?.brain })) };
    };
    const input = { poHome: home, pluginRoots: [alpha], runBuild, resolveWebRoot: () => webRoot };
    const first = await ensureGlobalWebBuild(input);
    if (first.status !== 'built') throw new Error('first generation did not build');
    manifest.poWeb.brain.diagnostics = ['newer generation'];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(manifestPath, later, later);
    const second = await ensureGlobalWebBuild(input);
    if (second.status !== 'built') throw new Error('metadata change did not rebuild');
    expect(second.build.key).not.toBe(first.build.key);
    const retained = await readGlobalWebBuildRecord(home, first.build.key);
    expect(retained?.plugins[0]?.brain?.metadata.diagnostics).toEqual(['first generation']);
    expect(second.build.plugins[0]?.brain?.metadata.diagnostics).toEqual(['newer generation']);
  });

  it.each(['index.html', 'app/protocolRuntime.ts', 'styles/app.css'])(
    'rebuilds when host client source %s changes without a manifest change',
    async (source) => {
      const home = tempDir('po-home-');
      const webRoot = webPackage();
      const client = path.join(webRoot, 'src', 'web');
      fs.mkdirSync(path.join(client, 'app'), { recursive: true });
      fs.mkdirSync(path.join(client, 'styles'), { recursive: true });
      fs.writeFileSync(
        path.join(client, 'index.html'),
        '<script type="module" src="./app/protocolRuntime.ts"></script>',
      );
      fs.writeFileSync(
        path.join(client, 'app/protocolRuntime.ts'),
        "import '../styles/app.css'; export const value = 1;\n",
      );
      fs.writeFileSync(path.join(client, 'styles/app.css'), '.host { color: red; }\n');
      const runBuild = fakeRunBuild({});
      const input = { poHome: home, pluginRoots: [], runBuild, resolveWebRoot: () => webRoot };
      const first = await ensureGlobalWebBuild(input);
      if (first.status !== 'built') throw new Error('first generation did not build');
      expect((await ensureGlobalWebBuild(input)).status).toBe('cached');
      expect(runBuild).toHaveBeenCalledOnce();
      const changed = path.join(client, source);
      fs.appendFileSync(changed, '\n');
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(changed, later, later);
      const second = await ensureGlobalWebBuild(input);
      expect(second.status).toBe('built');
      if (second.status !== 'built') throw new Error('host source change did not rebuild');
      expect(second.build.key).not.toBe(first.build.key);
      expect(runBuild).toHaveBeenCalledTimes(2);
      expect((await readGlobalWebBuildRecord(home, first.build.key))?.key).toBe(first.build.key);
    },
  );

  it.each([false, true])('rebuilds when a shell dependency changes in place (linked: %s)', async (linked) => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const installed = path.join(webRoot, 'node_modules', '@agimon-ai', 'po-web-dashboard');
    const dashboard = linked ? tempDir('po-dashboard-') : installed;
    if (linked) {
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.symlinkSync(dashboard, installed, 'junction');
    }
    fs.mkdirSync(path.join(dashboard, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dashboard, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-web-dashboard' }));
    const built = path.join(dashboard, 'dist', 'index.mjs');
    fs.writeFileSync(built, 'export const step = 1;\n');
    const runBuild = fakeRunBuild({});
    const input = { poHome: home, pluginRoots: [], runBuild, resolveWebRoot: () => webRoot };

    const first = await ensureGlobalWebBuild(input);
    expect((await ensureGlobalWebBuild(input)).status).toBe('cached');
    fs.writeFileSync(built, 'export const step = 2;\n');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(built, later, later);
    const second = await ensureGlobalWebBuild(input);

    expect(first.status).toBe('built');
    expect(second.status).toBe('built');
    if (first.status !== 'built' || second.status !== 'built') throw new Error('unreachable');
    expect(second.build.key).not.toBe(first.build.key);
    expect(runBuild).toHaveBeenCalledTimes(2);
  });
  it('changes the key when a file imported by a plugin entry changes', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const runBuild = fakeRunBuild({ alpha });
    const input = { poHome: home, pluginRoots: [alpha], runBuild, resolveWebRoot: () => webRoot };

    const first = await ensureGlobalWebBuild(input);
    const imported = path.join(alpha, 'src', 'web', 'view.ts');
    fs.writeFileSync(imported, 'export const view = 22;\n');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(imported, later, later);
    const second = await ensureGlobalWebBuild(input);

    expect(first.status).toBe('built');
    expect(second.status).toBe('built');
    if (first.status !== 'built' || second.status !== 'built') throw new Error('unreachable');
    expect(second.build.key).not.toBe(first.build.key);
    expect(runBuild).toHaveBeenCalledTimes(2);
  });

  it('reports a failed build and leaves no key or temporary directory', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const runBuild = vi.fn(async (request: { outDir: string }) => {
      fs.writeFileSync(path.join(request.outDir, 'partial.js'), '');
      throw new Error('vite exploded');
    });

    const result = await ensureGlobalWebBuild({
      poHome: home,
      pluginRoots: [alpha],
      runBuild: runBuild as never,
      resolveWebRoot: () => webRoot,
    });

    expect(result).toEqual({ status: 'failed', reason: 'vite exploded' });
    expect(runBuild).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(path.join(home, 'build', 'web'))).toEqual([]);
  });

  it('distinguishes an unavailable CLI bundler from a failure inside the build', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const input = { poHome: home, pluginRoots: [pluginPackage('alpha')], resolveWebRoot: () => webRoot };
    const entry = path.join(home, 'bundle.mjs');
    const run = cliHost.runExecutable;
    // Exercise the real child script, replacing only its module URL.
    const child = vi
      .spyOn(cliHost, 'runExecutable')
      .mockImplementation((file, args, options) =>
        run(file, [...args.slice(0, -2), pathToFileURL(entry).href, args.at(-1)!], options),
      );
    try {
      await expect(ensureGlobalWebBuild(input)).resolves.toMatchObject({
        status: 'failed',
        stage: 'bootstrap',
        reason: expect.stringContaining('bundle.mjs'),
      });
      fs.writeFileSync(entry, "export function bundleCockpitWeb() { return import('./missing-plugin.mjs'); }");
      await expect(ensureGlobalWebBuild(input)).resolves.toEqual({
        status: 'failed',
        reason: expect.stringContaining('missing-plugin.mjs'),
      });
      expect(fs.readdirSync(path.join(home, 'build', 'web'))).toEqual([]);
    } finally {
      child.mockRestore();
    }
  });
  it('skips when po-web is not installed', async () => {
    const result = await ensureGlobalWebBuild({
      poHome: tempDir('po-home-'),
      pluginRoots: [],
      resolveWebRoot: () => undefined,
    });
    expect(result.status).toBe('skipped');
  });
});

describe('the global web build status and races', () => {
  async function currentKey(input: Parameters<typeof readGlobalWebBuildStatus>[0]): Promise<string> {
    const status = await readGlobalWebBuildStatus(input);
    if (status.status !== 'missing' && status.status !== 'current') throw new Error(`unexpected ${status.status}`);
    return status.key;
  }

  it('reports a missing build, then the current one, without building', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const runBuild = fakeRunBuild({ alpha });
    const input = { poHome: home, pluginRoots: [alpha], runBuild, resolveWebRoot: () => webRoot };

    const before = await readGlobalWebBuildStatus(input);
    expect(before).toEqual({ status: 'missing', key: expect.stringMatching(/^[0-9a-f]{32}$/u) });
    expect(runBuild).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, 'build'))).toBe(false);

    const built = await ensureGlobalWebBuild(input);
    expect(built).toMatchObject({ status: 'built', build: { key: await currentKey(input) } });
    expect(await readGlobalWebBuildStatus(input)).toEqual({ status: 'current', key: await currentKey(input) });
  });

  it('keys a plugin root set independently of order, duplicates, and roots without a web plugin', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const beta = pluginPackage('beta');
    const plain = tempDir('po-plain-');
    fs.writeFileSync(path.join(plain, 'package.json'), JSON.stringify({ name: 'plain' }));
    const key = (pluginRoots: string[]): Promise<string> =>
      currentKey({ poHome: home, pluginRoots, resolveWebRoot: () => webRoot });

    expect(await key([beta, alpha, `${alpha}/`, plain, webRoot])).toBe(await key([alpha, beta]));
    expect(await key([alpha])).not.toBe(await key([alpha, beta]));
  });

  it('skips when the resolved po-web root has no package manifest', async () => {
    const result = await readGlobalWebBuildStatus({
      poHome: tempDir('po-home-'),
      pluginRoots: [],
      resolveWebRoot: () => tempDir('po-empty-web-'),
    });
    expect(result).toEqual({
      status: 'skipped',
      reason: '@agimon-ai/po-web is not installed; no web composition is published',
    });
  });

  it('uses the PO_WEB_PACKAGE_ROOT override as the host package', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const viaOverride = await readGlobalWebBuildStatus({
      poHome: home,
      pluginRoots: [],
      environment: { PO_WEB_PACKAGE_ROOT: webRoot },
    });
    expect(viaOverride).toEqual({
      status: 'missing',
      key: await currentKey({ poHome: home, pluginRoots: [], resolveWebRoot: () => webRoot }),
    });
  });

  it("fails without building when the host's own web manifest is malformed", async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    fs.writeFileSync(
      path.join(webRoot, 'package.json'),
      JSON.stringify({ name: '@agimon-ai/po-web', poWeb: { pluginId: 'shell', scopes: [], client: './x.ts' } }),
    );
    const runBuild = fakeRunBuild({});
    const input = { poHome: home, pluginRoots: [], runBuild, resolveWebRoot: () => webRoot };

    expect(await readGlobalWebBuildStatus(input)).toEqual({
      status: 'failed',
      reason: expect.stringContaining('scopes'),
    });
    expect(await ensureGlobalWebBuild(input)).toEqual({ status: 'failed', reason: expect.stringContaining('scopes') });
    expect(runBuild).not.toHaveBeenCalled();
  });

  it('treats a stored plugin without a slot as a missing build', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const input = { poHome: home, pluginRoots: [alpha], resolveWebRoot: () => webRoot };
    const key = await currentKey(input);
    const directory = path.join(home, 'build', 'web', key);
    fs.mkdirSync(directory, { recursive: true });
    const { slot: _slot, ...plugin } = await pluginRecord('alpha', alpha, false);
    fs.writeFileSync(path.join(directory, 'build.json'), JSON.stringify({ key, plugins: [plugin], pluginStyles: {} }));

    await expect(readGlobalWebBuildRecord(home, key)).resolves.toBeUndefined();
    await expect(readGlobalWebBuildStatus(input)).resolves.toEqual({ status: 'missing', key });
  });

  it('surfaces a corrupt build record instead of rebuilding over it', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const runBuild = fakeRunBuild({});
    const input = { poHome: home, pluginRoots: [], runBuild, resolveWebRoot: () => webRoot };
    const directory = path.join(home, 'build', 'web', await currentKey(input));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'build.json'), '{ truncated');

    await expect(readGlobalWebBuildStatus(input)).rejects.toThrow(SyntaxError);
    await expect(ensureGlobalWebBuild(input)).rejects.toThrow(SyntaxError);
    expect(runBuild).not.toHaveBeenCalled();
  });

  it('shares one in-process build between concurrent callers of the same key', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const runBuild = fakeRunBuild({ alpha });
    const input = { poHome: home, pluginRoots: [alpha], runBuild, resolveWebRoot: () => webRoot };

    const [first, second] = await Promise.all([ensureGlobalWebBuild(input), ensureGlobalWebBuild(input)]);

    expect(runBuild).toHaveBeenCalledTimes(1);
    expect(first.status).toBe('built');
    expect(second).toEqual(first);
    expect(await ensureGlobalWebBuild(input)).toMatchObject({ status: 'cached' });
  });

  it('adopts a build another process published while this one was building', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const input = { poHome: home, pluginRoots: [alpha], resolveWebRoot: () => webRoot };
    const key = await currentKey(input);
    const inner = fakeRunBuild({ alpha });
    const runBuild = vi.fn(async (request: { hostRoot: string; pluginRoots: string[]; outDir: string }) => {
      const output = await inner(request);
      const winner = path.join(home, 'build', 'web', key);
      fs.mkdirSync(winner, { recursive: true });
      fs.writeFileSync(
        path.join(winner, 'build.json'),
        JSON.stringify({ key, plugins: [], pluginStyles: { winner: 'w.css' }, baseStyle: 'b.css' }),
      );
      return output;
    });

    const result = await ensureGlobalWebBuild({ ...input, runBuild });

    expect(result).toMatchObject({ status: 'built', build: { key, pluginStyles: { winner: 'w.css' } } });
    expect(fs.readdirSync(path.join(home, 'build', 'web'))).toEqual([key]);
  });

  it('replaces a key directory left without its build record', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const input = { poHome: home, pluginRoots: [], resolveWebRoot: () => webRoot };
    const occupied = path.join(home, 'build', 'web', await currentKey(input));
    fs.mkdirSync(occupied, { recursive: true });
    fs.writeFileSync(path.join(occupied, 'stray.txt'), '');

    const result = await ensureGlobalWebBuild({ ...input, runBuild: fakeRunBuild({}) });

    expect(result.status).toBe('built');
    expect(fs.readdirSync(path.join(home, 'build', 'web'))).toEqual([path.basename(occupied)]);
    expect(fs.readdirSync(occupied)).toContain('build.json');
    expect(fs.readdirSync(occupied)).not.toContain('stray.txt');
  });

  it('rejects a competing publication without a plugin list instead of reporting it as built', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const input = { poHome: home, pluginRoots: [], resolveWebRoot: () => webRoot };
    const key = await currentKey(input);
    const inner = fakeRunBuild({});
    const runBuild = async (request: Parameters<typeof inner>[0]) => {
      const output = await inner(request);
      const winner = path.join(home, 'build', 'web', key);
      fs.mkdirSync(winner);
      fs.writeFileSync(path.join(winner, 'build.json'), JSON.stringify({ key }));
      return output;
    };

    await expect(ensureGlobalWebBuild({ ...input, runBuild })).resolves.toEqual({
      status: 'failed',
      reason: `The web build '${key}' was not recorded.`,
    });
    await expect(readGlobalWebBuildStatus(input)).resolves.toEqual({ status: 'missing', key });
    expect(fs.readdirSync(path.join(home, 'build', 'web'))).toEqual([key]);
  });

  it('keys every client entry declared by a single package', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    fs.mkdirSync(path.join(alpha, 'other'));
    const entry = path.join(alpha, 'other', 'index.ts');
    fs.writeFileSync(entry, 'export {};');
    fs.writeFileSync(
      path.join(alpha, 'package.json'),
      JSON.stringify({
        name: 'alpha',
        poWeb: [
          { pluginId: 'alpha', scopes: ['workspace'], client: './src/web/index.ts' },
          { pluginId: 'beta', scopes: ['workspace'], client: './other/index.ts' },
        ],
      }),
    );
    const input = { poHome: home, pluginRoots: [alpha], resolveWebRoot: () => webRoot };
    const original = await currentKey(input);
    fs.appendFileSync(entry, '\nexport const changed = true;');
    expect(await currentKey(input)).not.toBe(original);
  });

  it('skips unreadable plugins and missing client entries with notices', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const broken = tempDir('po-invalid-plugin-');
    fs.writeFileSync(path.join(broken, 'package.json'), '{');
    fs.rmSync(path.join(alpha, 'src/web/index.ts'));
    const onNotice = vi.fn();
    const input = { poHome: home, resolveWebRoot: () => webRoot, onNotice };

    expect(await currentKey({ ...input, pluginRoots: [alpha, broken] })).toBe(
      await currentKey({ ...input, pluginRoots: [] }),
    );
    expect(onNotice).toHaveBeenCalledTimes(2);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining(`web plugin package ${broken} skipped:`));
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("client.entry './src/web/index.ts' does not exist"));
  });

  it('cleans up a failed generation and lets the next call retry the same key', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const runBuild = fakeRunBuild({}).mockRejectedValueOnce(new Error('compiler cancelled'));
    const input = { poHome: home, pluginRoots: [], runBuild, resolveWebRoot: () => webRoot };
    const key = await currentKey(input);

    await expect(ensureGlobalWebBuild(input)).resolves.toEqual({ status: 'failed', reason: 'compiler cancelled' });
    await expect(readGlobalWebBuildStatus(input)).resolves.toEqual({ status: 'missing', key });
    expect(fs.readdirSync(path.join(home, 'build', 'web'))).toEqual([]);
    await expect(ensureGlobalWebBuild(input)).resolves.toMatchObject({ status: 'built', build: { key } });
    expect(runBuild).toHaveBeenCalledTimes(2);
  });

  it('still keys a plugin whose declared export is not built yet, and rekeys once it is', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const alpha = pluginPackage('alpha');
    const manifestFile = path.join(alpha, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, exports: { './server': './dist/server.mjs' } }));
    const input = { poHome: home, pluginRoots: [alpha], resolveWebRoot: () => webRoot };

    const unbuilt = await currentKey(input);
    fs.mkdirSync(path.join(alpha, 'dist'));
    fs.writeFileSync(path.join(alpha, 'dist', 'server.mjs'), 'export {};\n');

    expect(await currentKey(input)).not.toBe(unbuilt);
  });
});

describe('global web build discovery', () => {
  it('selects the newest published record, not an unfinished generation or a temporary sibling', async () => {
    const home = tempDir('po-home-');
    await expect(newestGlobalWebBuildKey(home)).resolves.toBeUndefined();
    const root = path.join(home, 'build', 'web');
    fs.mkdirSync(path.join(root, 'unfinished'), { recursive: true });
    fs.writeFileSync(path.join(root, 'notes.txt'), 'not a build directory');
    await expect(newestGlobalWebBuildKey(home)).resolves.toBeUndefined();

    for (const [key, date] of [
      ['newer', '2025-01-02'],
      ['older', '2025-01-01'],
      ['.in-progress', '2025-01-03'],
    ] as const) {
      fs.mkdirSync(path.join(root, key));
      const record = path.join(root, key, 'build.json');
      fs.writeFileSync(record, JSON.stringify({ key, plugins: [], pluginStyles: {} }));
      fs.utimesSync(record, new Date(date), new Date(date));
    }
    await expect(newestGlobalWebBuildKey(home)).resolves.toBe('newer');
  });

  it('does not treat a non-directory build root as an empty cache', async () => {
    const home = tempDir('po-home-');
    fs.mkdirSync(path.join(home, 'build'));
    fs.writeFileSync(path.join(home, 'build', 'web'), 'not a directory');
    await expect(newestGlobalWebBuildKey(home)).rejects.toThrow();
  });

  it('includes the selected host and its locally installed identity locale owner', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const environment = { PO_WEB_PACKAGE_ROOT: webRoot };
    const files = createNodePlatform().env(home);
    const identity = path.join(webRoot, 'node_modules', '@agimon-ai', 'po-identity');
    fs.mkdirSync(identity, { recursive: true });
    const manifest = path.join(identity, 'package.json');
    fs.writeFileSync(manifest, JSON.stringify({ name: '@agimon-ai/po-identity' }));
    const roots = await webShellLocaleRoots(home, environment, files);
    expect(roots[0]).toBe(webRoot);
    expect(roots).toContain(fs.realpathSync(identity));
    fs.rmSync(path.join(webRoot, 'package.json'));
    await expect(webShellLocaleRoots(home, environment, files)).resolves.toEqual([]);
  });

  it('surfaces a locale owner hiding its manifest rather than treating it as uninstalled', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const identity = path.join(webRoot, 'node_modules', '@agimon-ai', 'po-identity');
    fs.mkdirSync(identity, { recursive: true });
    fs.writeFileSync(
      path.join(identity, 'package.json'),
      JSON.stringify({ name: '@agimon-ai/po-identity', exports: {} }),
    );
    await expect(
      webShellLocaleRoots(home, { PO_WEB_PACKAGE_ROOT: webRoot }, createNodePlatform().env(home)),
    ).rejects.toMatchObject({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  });

  it('reports the selected web host version and distinguishes missing version metadata from unreadable JSON', async () => {
    const home = tempDir('po-home-');
    const webRoot = webPackage();
    const manifest = path.join(webRoot, 'package.json');
    const environment = { PO_WEB_PACKAGE_ROOT: webRoot };
    await expect(webHostVersion(home, environment)).resolves.toBe('unversioned');
    fs.writeFileSync(manifest, JSON.stringify({ name: '@agimon-ai/po-web', version: '1.2.3' }));
    await expect(webHostVersion(home, environment)).resolves.toBe('1.2.3');
    fs.writeFileSync(manifest, '{');
    await expect(webHostVersion(home, environment)).resolves.toMatch(/^unreadable:/u);
  });
});

describe('unslotted web packages', () => {
  it('reports only unslotted web declarations once, falling back to the path of an unnamed package', async () => {
    const included = pluginPackage('included');
    const missing = pluginPackage('missing');
    const unnamed = pluginPackage('unnamed');
    const manifest = path.join(unnamed, 'package.json');
    const { name: _name, ...declaration } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    fs.writeFileSync(manifest, JSON.stringify(declaration));
    const broken = tempDir('po-broken-');
    fs.writeFileSync(path.join(broken, 'package.json'), '{');

    await expect(
      unslottedWebPackages({ plugins: [await pluginRecord('included', included, false)] }, [
        included,
        missing,
        `${missing}/`,
        unnamed,
        webPackage(),
        broken,
      ]),
    ).resolves.toEqual(['missing', unnamed]);
  });
});

describe('composition package roots', () => {
  const fileSystemRoot = path.parse(os.tmpdir()).root;

  it('walks a shared directory once per pass and sees a new nearer manifest next time', async () => {
    const root = pluginPackage('shared');
    const directory = path.join(root, 'nested');
    fs.mkdirSync(directory);
    const files = cliHost.files();
    const exists = vi.spyOn(files, 'exists');
    cleanups.push(() => exists.mockRestore());
    const entries = ['one', 'two'].map((name) => path.join(directory, name));
    const presets = [{ packageEntries: entries }, { packageEntries: entries }];
    expect(await compositionPackageRoots(presets, files)).toEqual([root]);
    expect(exists).toHaveBeenCalledTimes(2);
    fs.writeFileSync(path.join(directory, 'package.json'), '{}');
    expect(await compositionPackageRoots(presets, files)).toEqual([directory]);
    expect(exists).toHaveBeenCalledTimes(3);
  });

  // Needs a file-system root that is not itself a package.
  it.skipIf(fs.existsSync(path.join(fileSystemRoot, 'package.json')))(
    'names each activated package once and drops entries no package owns',
    async () => {
      const alpha = pluginPackage('alpha');
      const beta = pluginPackage('beta');
      const loose = path.join(fileSystemRoot, 'po-no-package-here', 'entry.mjs');

      expect(
        await compositionPackageRoots([
          { packageEntries: [path.join(alpha, 'src', 'web', 'index.ts'), path.join(alpha, 'src', 'web', 'view.ts')] },
          { packageEntries: [path.join(beta, 'src', 'web', 'index.ts'), path.join(alpha, 'package.json'), loose] },
        ]),
      ).toEqual([alpha, beta]);
    },
  );
});

describe('mount web plugin ids', () => {
  it('names the host plugins plus those of the mount package roots', async () => {
    const build: GlobalWebBuildRecord = {
      key: 'k',
      webDirectory: '/w',
      pluginsDirectory: '/p',
      pluginStyles: {},
      plugins: [
        await pluginRecord('shell', '/host', true),
        await pluginRecord('alpha', '/pkg/alpha', false),
        await pluginRecord('beta', '/pkg/beta', false),
      ],
    };
    expect(mountWebPluginIds(build, ['/pkg/beta/'])).toEqual(['shell', 'beta']);
    expect(mountWebPluginIds(build, [])).toEqual(['shell']);
  });
});

describe('mount plugin slots', () => {
  const build = async (): Promise<GlobalWebBuildRecord> => ({
    key: 'k',
    webDirectory: '/w',
    pluginsDirectory: '/p',
    pluginStyles: {},
    plugins: [
      await pluginRecord('shell', '/host', true),
      await pluginRecord('alpha', '/pkg/alpha-1', false),
      await pluginRecord('alpha', '/pkg/alpha-2', false),
      await pluginRecord('beta', '/pkg/beta', false),
    ],
  });
  const roots = ['/pkg/alpha-1', '/pkg/alpha-2', '/pkg/beta'];

  it('names a host plugin by its pluginId and each copy by a distinct hashed slot', async () => {
    const alpha1 = await pluginSlot({ pluginId: 'alpha', packageDir: '/pkg/alpha-1', isHost: false });
    const alpha2 = await pluginSlot({ pluginId: 'alpha', packageDir: '/pkg/alpha-2', isHost: false });
    expect(await pluginSlot({ pluginId: 'shell', packageDir: '/host', isHost: true })).toBe('shell');
    expect(alpha1).toMatch(/^alpha\.[0-9a-f]{8}$/);
    expect(alpha1).not.toBe(alpha2);
  });

  it('keeps the first copy of a pluginId per mount', async () => {
    const record = await build();
    const alpha1 = await pluginSlot({ pluginId: 'alpha', packageDir: '/pkg/alpha-1', isHost: false });
    const alpha2 = await pluginSlot({ pluginId: 'alpha', packageDir: '/pkg/alpha-2', isHost: false });
    expect(mountWebPluginSlots(record, roots)).toEqual([
      'shell',
      alpha1,
      await pluginSlot({ pluginId: 'beta', packageDir: '/pkg/beta', isHost: false }),
    ]);
    expect(mountWebPluginSlots(record, ['/pkg/alpha-2'])).toEqual(['shell', alpha2]);
    expect(mountWebPluginIds(record, roots)).toEqual(['shell', 'alpha', 'beta']);
  });

  it('does not count the same installed slot twice when a mount includes a symlink alias', async () => {
    const alpha = pluginPackage('alpha');
    const alias = path.join(tempDir('po-plugin-alias-'), 'alpha');
    fs.symlinkSync(alpha, alias, 'junction');
    const plugins = await Promise.all([alpha, alias].map((root) => pluginRecord('alpha', root, false)));
    expect(duplicatePluginCopies({ plugins }, [alpha, alias])).toEqual(new Map());
    expect(mountWebPluginSlots({ plugins }, [alpha, alias])).toEqual([plugins[0]!.slot]);
  });

  it('lists only the pluginIds with more than one copy among the roots', async () => {
    const record = await build();
    const alpha1 = await pluginSlot({ pluginId: 'alpha', packageDir: '/pkg/alpha-1', isHost: false });
    const alpha2 = await pluginSlot({ pluginId: 'alpha', packageDir: '/pkg/alpha-2', isHost: false });
    expect(duplicatePluginCopies(record, roots)).toEqual(new Map([['alpha', [alpha1, alpha2]]]));
    expect(duplicatePluginCopies(record, ['/pkg/alpha-1', '/pkg/beta'])).toEqual(new Map());
  });
});

describe('the manifest closure of a slot entry', () => {
  it('follows static and dynamic imports for files and only static imports for css', () => {
    const manifest = {
      'slots/a.ts': { file: 'slots/a-1.js', imports: ['_shared'], dynamicImports: ['lazy.ts'], css: ['assets/a.css'] },
      _shared: {
        file: 'chunks/shared-2.js',
        imports: ['slots/a.ts'],
        css: ['assets/shared.css'],
        assets: ['assets/font.woff2'],
      },
      'lazy.ts': {
        file: 'chunks/lazy-3.js',
        imports: ['_shared'],
        css: ['assets/lazy.css'],
        assets: ['assets/m.onnx'],
      },
      'slots/b.ts': { file: 'slots/b-4.js' },
    };
    expect(manifestClosure(manifest, 'slots/a.ts')).toEqual({
      entry: 'slots/a-1.js',
      files: [
        'slots/a-1.js',
        'assets/a.css',
        'chunks/shared-2.js',
        'assets/shared.css',
        'assets/font.woff2',
        'chunks/lazy-3.js',
        'assets/lazy.css',
        'assets/m.onnx',
      ],
      css: ['assets/a.css', 'assets/shared.css'],
    });
    expect(manifestClosure(manifest, 'slots/b.ts')).toEqual({
      entry: 'slots/b-4.js',
      files: ['slots/b-4.js'],
      css: [],
    });
    expect(() => manifestClosure(manifest, 'slots/c.ts')).toThrow("no chunk 'slots/c.ts'");
  });
});

describe('optional bundle asset policy', () => {
  const mermaid = '/app/node_modules/mermaid/index.js';
  const pdf = '/app/node_modules/pdfjs-dist/index.js';
  const shared = '/app/node_modules/shared/index.js';

  it('defers exclusive dynamic graphs and their resources, but not source maps', () => {
    expect(
      classifyOptionalBundleAssets(
        {
          'app.js': {
            type: 'chunk',
            isEntry: true,
            modules: { '/app/src/main.ts': {} },
            dynamicImports: ['diagram.js'],
          },
          'diagram.js': {
            type: 'chunk',
            modules: { [mermaid]: {} },
            imports: ['helper.js'],
            referencedFiles: ['diagram.js.map'],
            viteMetadata: { importedAssets: new Set(['diagram.css']) },
            code: 'fetch("font.woff")',
          },
          'helper.js': { type: 'chunk', modules: { [shared]: {} }, imports: ['diagram.js', 'missing.js'] },
          'diagram.css': { type: 'asset', source: new TextEncoder().encode('url(texture.png)') },
          'texture.png': { type: 'asset', source: new Uint8Array([1]) },
          'font.woff': { type: 'asset' },
          'diagram.js.map': { type: 'asset', source: '{}' },
        },
        (id) => (id === mermaid ? [shared, '/app/src/not-optional.ts', '\0virtual'] : [mermaid]),
      ),
    ).toEqual(['/diagram.css', '/diagram.js', '/font.woff', '/helper.js', '/texture.png']);
  });

  it('keeps statically loaded optional libraries and HTML-linked assets required', () => {
    expect(
      classifyOptionalBundleAssets({
        'index.html': { type: 'asset', source: '<link href="shared.css">' },
        'app.js': { type: 'chunk', isEntry: true, imports: ['diagram.js'], referencedFiles: ['absent.png'] },
        'diagram.js': { type: 'chunk', modules: { [mermaid]: {} }, referencedFiles: ['shared.css'] },
        'shared.css': { type: 'asset', source: '' },
      }),
    ).toEqual([]);
  });

  it('keeps shared resources required even when an optional graph also references them', () => {
    expect(
      classifyOptionalBundleAssets({
        'app.js': {
          type: 'chunk',
          isEntry: true,
          dynamicImports: ['diagram.js'],
          viteMetadata: { importedAssets: new Set(['shared.css']) },
        },
        'diagram.js': { type: 'chunk', modules: { [mermaid]: {} }, referencedFiles: ['shared.css', 'private.css'] },
        'shared.css': { type: 'asset', source: 'url(shared.png)' },
        'shared.png': { type: 'asset' },
        'private.css': { type: 'asset' },
      }),
    ).toEqual(['/diagram.js', '/private.css']);
  });

  it('does not classify application, empty or mixed chunks as optional dependencies', () => {
    expect(
      classifyOptionalBundleAssets(
        {
          'diagram.js': {
            type: 'chunk',
            modules: { [mermaid]: {} },
            imports: ['mixed.js', 'empty.js', 'application.js'],
          },
          'mixed.js': {
            type: 'chunk',
            modules: { [shared]: {}, '/app/src/view.ts': {} },
            referencedFiles: ['mixed.css'],
          },
          'empty.js': { type: 'chunk', referencedFiles: ['empty.css'] },
          'application.js': {
            type: 'chunk',
            isEntry: true,
            facadeModuleId: '/app/src/main.ts',
            modules: { [mermaid]: {} },
            referencedFiles: ['app.css'],
          },
          'mixed.css': { type: 'asset' },
          'empty.css': { type: 'asset' },
          'app.css': { type: 'asset' },
        },
        () => [shared],
      ),
    ).toEqual(['/diagram.js']);
  });

  it('recognizes optional entry facades on Windows and keeps separate owners independent', () => {
    const windowsPdf = pdf.replaceAll('/', '\\');
    expect(
      classifyOptionalBundleAssets({
        'diagram.js': {
          type: 'chunk',
          isEntry: true,
          facadeModuleId: mermaid,
          modules: { [mermaid]: {} },
          dynamicImports: ['pdf.js'],
        },
        'pdf.js': {
          type: 'chunk',
          isEntry: true,
          facadeModuleId: windowsPdf,
          modules: { [windowsPdf]: {} },
          referencedFiles: ['worker.js'],
        },
        'worker.js': { type: 'asset', source: '' },
      }),
    ).toEqual(['/diagram.js', '/pdf.js', '/worker.js']);
  });

  it('keeps an entry with no optional facade required even when all its modules are optional', () => {
    expect(
      classifyOptionalBundleAssets({
        'entry.js': { type: 'chunk', isEntry: true, modules: { [mermaid]: {} }, dynamicImports: ['pdf.js'] },
        'pdf.js': { type: 'chunk', modules: { [pdf]: {} } },
      }),
    ).toEqual(['/pdf.js']);
  });
});
