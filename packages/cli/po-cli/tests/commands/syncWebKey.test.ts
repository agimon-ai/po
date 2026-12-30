import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import {
  compositionPackageRoots,
  ensureGlobalWebBuild,
  readGlobalWebBuildStatus,
  unslottedWebPackages,
} from '../../src/builders/web';
import { pluginSlot } from '../../src/builders/web/webPluginManifest';
import { globalWebPluginRoots, readSyncPointer, runSync } from '../../src/composition/syncService';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A package with one web plugin whose client entry exists. */
function webPlugin(directory: string, name: string, pluginId: string): void {
  fs.mkdirSync(path.join(directory, 'src', 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ name, poWeb: { pluginId, scopes: ['workspace'], client: './src/web/index.ts' } }),
  );
  fs.writeFileSync(path.join(directory, 'src', 'web', 'index.ts'), 'export const webPlugin = {};\n');
}

/** A home whose catalogue installs one web plugin, and a workspace that names a local one. */
function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-sync-web-key-')));
  temporaryRoots.push(base);
  const home = path.join(base, 'home');
  const globalRoot = globalPoConfigDirectory(home, undefined, cliHost.path);
  const runtime = path.join(globalRoot, 'runtime');
  const catalogued = path.join(runtime, 'node_modules', '@fixture', 'catalogued');
  webPlugin(catalogued, '@fixture/catalogued', 'catalogued');
  fs.writeFileSync(
    path.join(runtime, 'package.json'),
    JSON.stringify({ name: 'po-runtime', private: true, dependencies: { '@fixture/catalogued': '1.0.0' } }),
  );
  const catalog = path.join(base, 'catalog', 'index.json');
  fs.mkdirSync(path.dirname(catalog), { recursive: true });
  fs.writeFileSync(
    catalog,
    JSON.stringify({
      version: 1,
      packages: { '@fixture/catalogued': { version: '1.0.0', dependencies: [] } },
      install: ['@fixture/catalogued'],
    }),
  );
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.po'), { recursive: true });
  installPoFixturePackages(home);
  installPoFixturePackages(workspace);
  fs.writeFileSync(
    path.join(workspace, '.po', 'presets.yaml'),
    'layers:\n  local:\n    packages: [./local]\ndefaultPreset: copilot\npreset:\n  copilot: [local]\n',
  );
  webPlugin(path.join(workspace, 'local'), '@fixture/local', 'local');
  const webRoot = path.join(base, 'po-web');
  fs.mkdirSync(webRoot, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-web', version: '1.0.0' }));
  const environment: NodeJS.ProcessEnv = { HOME: home, PO_HOME: globalRoot, PO_PACKAGE_CATALOG: catalog };
  return { home, globalRoot, catalogued, workspace, webRoot, environment };
}

/** Syncs the fixture with a recording web build, returning the report and the build's calls. */
async function syncWithRecordedBuild(context: ReturnType<typeof fixture>) {
  const { home, globalRoot, workspace, webRoot, environment } = context;
  const resolveWebRoot = () => webRoot;
  const runBuild = vi.fn(async (request: { pluginRoots: string[]; outDir: string }) => {
    fs.mkdirSync(path.join(request.outDir, 'web'), { recursive: true });
    fs.mkdirSync(path.join(request.outDir, 'plugins'), { recursive: true });
    const plugins = await Promise.all(
      request.pluginRoots.map(async (packageDir) => {
        const pluginId = path.basename(packageDir);
        const slot = await pluginSlot({ pluginId, packageDir, isHost: false });
        return { pluginId, slot, packageDir, isHost: false, entry: `slots/${slot}.js`, files: [], css: [] };
      }),
    );
    return {
      assetsDir: path.join(request.outDir, 'web'),
      pluginsDir: path.join(request.outDir, 'plugins'),
      plugins,
      pluginStyles: {},
      baseStyle: 'assets/base.css',
    };
  });

  const report = await runSync(
    { homeDirectory: home, environment, globalRoot, repoRoot: workspace, origin: 'cli', deferArtifacts: ['mcp-app'] },
    {
      install: async () => ({ installed: [], updated: [], unchecked: [] }),
      buildWeb: (input) => ensureGlobalWebBuild({ ...input, resolveWebRoot, runBuild }),
      buildNative: async () => ({ status: 'skipped', reason: 'no native plugins' }),
      bundleMcpApp: async () => undefined,
      prune: async () => ({ status: 'pruned', builds: [], runtime: { skipped: 'test' } }),
    },
  );
  return { report, runBuild, resolveWebRoot };
}

describe('the global web build key', () => {
  it('is the same key whether sync builds it or the server derives it from the registry', async () => {
    const context = fixture();
    const { home, globalRoot, catalogued, workspace, environment } = context;
    const { report, runBuild, resolveWebRoot } = await syncWithRecordedBuild(context);

    expect(report.webKey).not.toBeNull();
    // The catalogue's plugin gets a slot even though no config names it.
    expect(runBuild.mock.calls[0]![0].pluginRoots).toEqual(
      expect.arrayContaining([catalogued, path.join(workspace, 'local')]),
    );
    const pluginRoots = await globalWebPluginRoots(globalRoot, home, environment, () => undefined);
    expect(await readGlobalWebBuildStatus({ poHome: globalRoot, pluginRoots, environment, resolveWebRoot })).toEqual({
      status: 'current',
      key: report.webKey,
    });
  });

  it.each(['index.html', 'app/runtime.ts', 'styles.css'])(
    'advances the pointer after host %s changes without a manifest or selection change',
    async (relative) => {
      const context = fixture();
      context.environment.PO_WEB_PACKAGE_ROOT = context.webRoot;
      const localManifest = path.join(context.workspace, 'local', 'package.json');
      const local = JSON.parse(fs.readFileSync(localManifest, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(localManifest, JSON.stringify({ ...local, main: './src/web/index.ts' }));
      const source = path.join(context.webRoot, 'src', 'web', relative);
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(path.join(context.webRoot, 'src', 'web', 'index.html'), '<html></html>');
      fs.writeFileSync(source, 'before');
      const manifest = fs.readFileSync(path.join(context.webRoot, 'package.json'), 'utf8');
      const first = await syncWithRecordedBuild(context);
      expect(first.report.status).toBe('ok');
      const original = await readSyncPointer(context.globalRoot);
      expect((await syncWithRecordedBuild(context)).report.status).toBe('noop');

      fs.writeFileSync(source, 'after the source-only change');
      const changed = await syncWithRecordedBuild(context);
      expect(changed.report.status).toBe('ok');
      expect(changed.runBuild).toHaveBeenCalledOnce();
      expect(changed.report.webKey).not.toBe(first.report.webKey);
      expect(await readSyncPointer(context.globalRoot)).toMatchObject({
        generation: original!.generation + 1,
        webKey: changed.report.webKey,
      });
      expect(fs.readFileSync(path.join(context.webRoot, 'package.json'), 'utf8')).toBe(manifest);
      expect((await syncWithRecordedBuild(context)).report.status).toBe('noop');
    },
  );
  it('keeps the stable web build unchanged when a runtime-linked checkout package is rebuilt', async () => {
    const context = fixture();
    const { home, globalRoot, workspace, environment } = context;
    const name = '@agimon-ai/po-feature';
    fs.mkdirSync(path.join(workspace, 'packages/cli/po-cli'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, 'packages/cli/po-cli/package.json'),
      JSON.stringify({ name: '@agimon-ai/po-cli' }),
    );
    fs.writeFileSync(path.join(workspace, 'pnpm-workspace.yaml'), 'packages: []');
    const local = path.join(workspace, 'packages/default/po-feature');
    webPlugin(local, name, 'feature');
    const runtime = path.join(globalRoot, 'runtime');
    const linked = path.join(runtime, 'node_modules', name);
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(local, linked);
    fs.writeFileSync(
      path.join(runtime, 'package.json'),
      JSON.stringify({ dependencies: { '@fixture/catalogued': '1.0.0', [name]: '1.0.0' } }),
    );
    const catalog = environment.PO_PACKAGE_CATALOG!;
    const manifest = JSON.parse(fs.readFileSync(catalog, 'utf8')) as {
      packages: Record<string, { version: string; dependencies: string[] }>;
      install: string[];
    };
    manifest.packages[name] = { version: '1.0.0', dependencies: [] };
    manifest.install.push(name);
    fs.writeFileSync(catalog, JSON.stringify(manifest));

    const { report, runBuild, resolveWebRoot } = await syncWithRecordedBuild(context);
    expect(runBuild.mock.calls[0]![0].pluginRoots).not.toContain(local);
    fs.writeFileSync(path.join(local, 'src/web/index.ts'), 'export const webPlugin = { rebuilt: true };\n');
    const pluginRoots = await globalWebPluginRoots(globalRoot, home, environment, () => undefined);
    expect(pluginRoots).not.toContain(local);
    expect(await readGlobalWebBuildStatus({ poHome: globalRoot, pluginRoots, environment, resolveWebRoot })).toEqual({
      status: 'current',
      key: report.webKey,
    });
    const testEnvironment = {
      ...environment,
      PO_ENVIRONMENT: 'test',
      PO_CHECKOUT_PACKAGES: JSON.stringify({ [name]: local }),
    };
    expect(await globalWebPluginRoots(globalRoot, home, testEnvironment, () => undefined)).toContain(local);
  });

  it('agrees with the server, and keeps the good package, when a workspace has an unbuilt local package', async () => {
    const context = fixture();
    const { home, globalRoot, workspace, environment } = context;
    // No build script and no built entries: it can never resolve.
    const broken = path.join(workspace, 'broken');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'package.json'), JSON.stringify({ name: '@fixture/broken', main: 'dist/x.js' }));
    fs.writeFileSync(
      path.join(workspace, '.po', 'presets.yaml'),
      'layers:\n  local:\n    packages: [./broken, ./local]\ndefaultPreset: copilot\npreset:\n  copilot: [local]\n',
    );
    const local = path.join(workspace, 'local');
    const manifest = JSON.parse(fs.readFileSync(path.join(local, 'package.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(local, 'package.json'), JSON.stringify({ ...manifest, main: './src/web/index.ts' }));

    const { report, runBuild, resolveWebRoot } = await syncWithRecordedBuild(context);

    expect(report.status).toBe('partial');
    expect(runBuild.mock.calls[0]![0].pluginRoots).toContain(local);
    const pluginRoots = await globalWebPluginRoots(globalRoot, home, environment, () => undefined);
    expect(await readGlobalWebBuildStatus({ poHome: globalRoot, pluginRoots, environment, resolveWebRoot })).toEqual({
      status: 'current',
      key: report.webKey,
    });
    // The server resolves the workspace leniently too, and finds every plugin it selects slotted.
    const plugins = runBuild.mock.calls[0]![0].pluginRoots.map((packageDir) => ({ packageDir }));
    const served = await compositionPackageRoots(
      await rootCompositions({ root: workspace, homeDirectory: home, environment, tolerateUnsynced: true }),
    );
    expect(served).toContain(local);
    expect(await unslottedWebPackages({ plugins: plugins as never }, served)).toEqual([]);
  });
});
