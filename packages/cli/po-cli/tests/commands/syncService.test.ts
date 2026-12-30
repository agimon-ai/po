import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { initializeRuntimeEnvironment } from '@agimon-ai/po-host-node/runtimeEnvironment';
import type { InstallRuntimePackagesOptions } from '@agimon-ai/po-host-node/runtimePackages';
import { createWorkspaceRegistryAsync } from '@agimon-ai/po-host-node/workspaceRegistry';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { type ensureMcpAppBuild, mcpAppKey } from '../../src/builders/server/mcpAppBuild';
import { BUILD_RECORD, type ensureGlobalWebBuild } from '../../src/builders/web';
import { ensureLayerPackages } from '../../src/composition/layerPackageInstaller';
import { trustedWorkspacesPath } from '../../src/composition/projectTrust';
import {
  checkSyncNeeded,
  type DeferredArtifact,
  globalWebPluginRoots,
  readSyncPointer,
  runSync,
  type SyncDeps,
  syncHostIdentity,
  syncLockPath,
  syncPointerPath,
  syncRerunPath,
} from '../../src/composition/syncService';
import { localBuildsPath } from '../../src/composition/syncService/localBuilds';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

const presetsParses = vi.hoisted(() => [] as string[]);
vi.mock('@agimon-ai/po-config/presets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-config/presets')>();
  return {
    ...actual,
    readPresetsConfigLenient: (...args: Parameters<typeof actual.readPresetsConfigLenient>) => {
      presetsParses.push(args[1]);
      return actual.readPresetsConfigLenient(...args);
    },
  };
});

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A package with one web plugin, which the resolvers accept as a Po package. */
function webPackage(directory: string, name: string): void {
  fs.mkdirSync(path.join(directory, 'src', 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      poWeb: { pluginId: name.replace(/\W/g, '-'), scopes: ['workspace'], client: './src/web/index.ts' },
    }),
  );
  fs.writeFileSync(path.join(directory, 'src', 'web', 'index.ts'), 'export const webPlugin = {};\n');
}

/** Installs exactly what the runtime manifest declares, as the package manager would. */
async function fakeInstall({ dir }: InstallRuntimePackagesOptions): Promise<void> {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
  for (const name of Object.keys(manifest.dependencies ?? {})) webPackage(path.join(dir, 'node_modules', name), name);
}

function modes(packages: readonly string[]): string {
  return `layers:\n  extra:\n    packages: [${packages.map((name) => `'${name}'`).join(', ')}]\ndefaultPreset: copilot\npreset:\n  copilot: [extra]\n`;
}

/** A Po home with an empty catalogue and one workspace to sync from. */
function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-sync-service-')));
  temporaryRoots.push(base);
  const home = path.join(base, 'home');
  const globalRoot = globalPoConfigDirectory(home, {}, cliHost.path);
  fs.mkdirSync(globalRoot, { recursive: true });
  const catalog = path.join(base, 'catalog', 'index.json');
  fs.mkdirSync(path.dirname(catalog), { recursive: true });
  fs.writeFileSync(catalog, JSON.stringify({ version: 1, packages: {}, install: [] }));
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.po'), { recursive: true });
  installPoFixturePackages(home);
  installPoFixturePackages(workspace);
  const environment: NodeJS.ProcessEnv = {
    HOME: home,
    PO_HOME: globalRoot,
    PO_PACKAGE_CATALOG: catalog,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  };
  const deps: Partial<SyncDeps> = {
    install: (options) => ensureLayerPackages(options, { install: fakeInstall }),
    buildWeb: async () => ({ status: 'skipped', reason: 'no web host' }),
    buildNative: async () => ({ status: 'skipped', reason: 'no native plugins' }),
    bundleMcpApp: async () => undefined,
    prune: async () => ({ status: 'pruned', builds: [], runtime: { skipped: 'test' } }),
  };
  const options = { homeDirectory: home, environment, globalRoot, repoRoot: workspace, origin: 'cli' as const };
  return { base, home, globalRoot, workspace, environment, deps, options };
}

/** Initialize real test pins without consulting the user's checkout or home. */
function enableTestMode(checkout: string, environment: NodeJS.ProcessEnv): void {
  fs.writeFileSync(path.join(checkout, 'pnpm-workspace.yaml'), 'packages: []\n');
  for (const [relative, name] of [
    ['packages/cli/po-cli', '@agimon-ai/po-cli'],
    ['packages/clients/po-web', '@agimon-ai/po-web'],
  ]) {
    const directory = path.join(checkout, relative);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  }
  initializeRuntimeEnvironment(pathToFileURL(path.join(checkout, 'packages/cli/po-cli/dist/bin/cli.mjs')).href, {
    argv: ['node', 'po', '--environment', 'test'],
    env: environment,
    cwd: checkout,
    homeDir: environment.HOME,
  });
}

describe('sync runtime manifest', () => {
  it('keeps a package an earlier sync installed for a workspace on the next sync', async () => {
    const { globalRoot, workspace, deps, options } = fixture();
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['@fixture/remote']));
    const runtimeManifest = path.join(globalRoot, 'runtime', 'package.json');
    const declared = () =>
      Object.keys(
        (JSON.parse(fs.readFileSync(runtimeManifest, 'utf8')) as { dependencies?: Record<string, string> })
          .dependencies ?? {},
      );

    await expect(runSync(options, deps)).resolves.toMatchObject({ status: 'ok' });
    expect(declared()).toContain('@fixture/remote');

    // The runtime now provides the package; a sync that does the work again must keep it.
    fs.rmSync(syncPointerPath(globalRoot));
    const install = vi.fn(fakeInstall);
    const second = await runSync(options, {
      ...deps,
      install: (installOptions) => ensureLayerPackages(installOptions, { install }),
    });

    expect(second.status).toBe('ok');
    expect(declared()).toContain('@fixture/remote');
    expect(install).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(globalRoot, 'runtime', 'node_modules', '@fixture', 'remote'))).toBe(true);
  });

  it('leaves a package a workspace resolves from its own node_modules out of the runtime', async () => {
    const { globalRoot, workspace, deps, options } = fixture();
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['@fixture/own']));
    webPackage(path.join(workspace, 'node_modules', '@fixture', 'own'), '@fixture/own');

    await expect(runSync(options, deps)).resolves.toMatchObject({ status: 'ok' });

    const manifest = JSON.parse(fs.readFileSync(path.join(globalRoot, 'runtime', 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies ?? {})).not.toContain('@fixture/own');
  });
});

describe('sync host identity', () => {
  it('invalidates a published pointer at the same version when checkout resolution is enabled', async () => {
    const { base, globalRoot, environment, deps, options } = fixture();
    await expect(runSync(options, deps)).resolves.toMatchObject({ status: 'ok' });
    const published = await readSyncPointer(globalRoot);
    const checkoutEnvironment = { ...environment };
    enableTestMode(base, checkoutEnvironment);
    const checkoutOptions = { ...options, environment: checkoutEnvironment };
    await expect(runSync(checkoutOptions, deps)).resolves.toMatchObject({ status: 'ok' });
    expect((await readSyncPointer(globalRoot))?.host).not.toBe(published?.host);
    await expect(runSync(checkoutOptions, deps)).resolves.toMatchObject({ status: 'noop' });
  });

  it('distinguishes named environments using the same checkout package map', async () => {
    const { base, globalRoot, environment } = fixture();
    const selected = { ...environment };
    enableTestMode(base, selected);
    const test = await syncHostIdentity(globalRoot, selected);
    const dev = await syncHostIdentity(globalRoot, {
      ...selected,
      PO_ENVIRONMENT: 'dev',
      PO_HOME: path.join(base, '.po/dev'),
    });
    expect(dev).not.toBe(test);
  });

  it('records the install it ran from and does the work again after another install synced', async () => {
    const { base, globalRoot, environment, deps, options } = fixture();
    // Another install: the same Po home, but a po-web host of a different version.
    const otherWeb = path.join(base, 'other-po-web');
    fs.mkdirSync(otherWeb, { recursive: true });
    fs.writeFileSync(
      path.join(otherWeb, 'package.json'),
      JSON.stringify({ name: '@agimon-ai/po-web', version: '0.0.1' }),
    );
    const otherEnvironment = { ...environment, PO_WEB_PACKAGE_ROOT: otherWeb };

    await expect(runSync({ ...options, environment: otherEnvironment }, deps)).resolves.toMatchObject({ status: 'ok' });
    const foreign = await readSyncPointer(globalRoot);
    expect(foreign?.host).toBe(await syncHostIdentity(globalRoot, otherEnvironment));
    expect(foreign?.host).toContain('+po-web@0.0.1');

    const own = await runSync(options, deps);
    expect(own.status).toBe('ok');
    expect((await readSyncPointer(globalRoot))?.host).toBe(await syncHostIdentity(globalRoot, environment));
    expect((await readSyncPointer(globalRoot))?.host).not.toBe(foreign?.host);
    await expect(runSync(options, deps)).resolves.toMatchObject({ status: 'noop' });
  });
});

describe('sync with an unbuilt local package', () => {
  // Three syncs with real child-process builds: ~2s alone, past 5s on a loaded machine.
  it('builds mapped package names and invalidates the sync signature after their sources change', async () => {
    const { base, workspace, environment, deps, options } = fixture();
    const checkout = path.join(base, '.po/test/build/checkout');
    const local = path.join(checkout, 'packages/modes/checkout-feature');
    webPackage(local, '@fixture/local');
    const manifestFile = path.join(local, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
    manifest.main = './index.mjs';
    manifest.scripts = { build: `node -e "require('fs').writeFileSync('index.mjs', 'export {};')"` };
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['@fixture/local']));
    enableTestMode(checkout, environment);
    options.globalRoot = path.join(checkout, '.po/test');
    environment.PO_HOME = options.globalRoot;
    const first = await runSync(options, deps);
    expect(first.status, JSON.stringify(first.roots)).toBe('ok');
    expect(first.commands.some((command) => command.includes(local))).toBe(true);
    expect(fs.existsSync(path.join(local, 'index.mjs'))).toBe(true);
    const signature = (await readSyncPointer(options.globalRoot))?.signature;
    const unchanged = await runSync(options, deps);
    expect(unchanged.commands.some((command) => command.includes(local))).toBe(false);
    expect((await readSyncPointer(options.globalRoot))?.signature).toBe(signature);
    fs.appendFileSync(path.join(local, 'src/web/index.ts'), '// changed source\n');
    const rebuilt = await runSync(options, deps);
    expect(rebuilt.status).toBe('ok');
    expect(rebuilt.commands.some((command) => command.includes(local))).toBe(true);
    expect((await readSyncPointer(options.globalRoot))?.signature).not.toBe(signature);
  }, 30_000);

  it('still gives the good package of the same workspace a web slot and MCP output', async () => {
    const { workspace, deps, options } = fixture();
    const good = path.join(workspace, 'good');
    webPackage(good, '@fixture/good');
    const manifest = JSON.parse(fs.readFileSync(path.join(good, 'package.json'), 'utf8')) as Record<string, unknown>;
    manifest.poMcp = { scopes: ['session'], entry: './src/mcp.ts', dist: './dist/mcp.js' };
    // Built already: no build script, but the entry it names exists.
    manifest.main = 'dist/mcp.js';
    fs.writeFileSync(path.join(good, 'package.json'), JSON.stringify(manifest));
    fs.mkdirSync(path.join(good, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(good, 'dist', 'mcp.js'), 'export {};\n');
    // No build script and no built entries: it cannot build, so it never resolves.
    const broken = path.join(workspace, 'broken');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(
      path.join(broken, 'package.json'),
      JSON.stringify({ name: '@fixture/broken', main: 'dist/index.js' }),
    );
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['./broken', './good']));
    const buildWeb = vi.fn<typeof ensureGlobalWebBuild>(async () => ({ status: 'skipped', reason: 'no web host' }));
    const bundleMcpApp = vi.fn<typeof ensureMcpAppBuild>(async () => undefined);
    const lines: string[] = [];

    const report = await runSync(
      { ...options, onEvent: (event) => (event.type === 'line' ? lines.push(event.message) : undefined) },
      { ...deps, buildWeb, bundleMcpApp },
    );

    expect(buildWeb.mock.calls[0]?.[0].pluginRoots).toContain(good);
    const candidates = bundleMcpApp.mock.calls.flatMap(([input]) => input.candidates);
    expect(candidates.map((candidate) => candidate.declaration.packageDir)).toContain(good);
    expect(lines.filter((line) => line.includes('is left out'))).toEqual([]);
    expect(report.status).toBe('partial');
    const unsynced = report.roots.find((root) => root.root === workspace)?.unsynced ?? [];
    expect(unsynced.map((entry) => entry.selector)).toEqual(['./broken']);
    expect(unsynced[0]?.reason).toBeTruthy();
  });
});

describe('sync with --skip-artifact-builds', () => {
  it('builds local packages and moves the pointer without the web, native or MCP app build', async () => {
    const { globalRoot, workspace, deps, options } = fixture();
    const local = path.join(workspace, 'local');
    webPackage(local, '@fixture/local');
    const manifest = JSON.parse(fs.readFileSync(path.join(local, 'package.json'), 'utf8')) as Record<string, unknown>;
    manifest.main = './index.mjs';
    manifest.scripts = { build: `node -e "require('fs').writeFileSync('index.mjs', 'export {};')"` };
    manifest.poMcp = {
      scopes: ['session'],
      entry: './src/mcp.ts',
      dist: './dist/mcp.js',
      ui: { dist: './dist/ui.mjs', widgets: ['@fixture/local/a'] },
    };
    fs.writeFileSync(path.join(local, 'package.json'), JSON.stringify(manifest));
    fs.mkdirSync(path.join(local, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(local, 'dist', 'mcp.js'), 'export {};\n');
    fs.writeFileSync(path.join(local, 'dist', 'ui.mjs'), 'export {};\n');
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['./local']));
    // Each build fails if it runs: a failed web or native build would otherwise end the pass before the pointer.
    const buildWeb = vi.fn<typeof ensureGlobalWebBuild>(async () => ({ status: 'failed', reason: 'web ran' }));
    const buildNative = vi.fn<SyncDeps['buildNative']>(async () => ({ status: 'failed', reason: 'native ran' }));
    const bundleMcpApp = vi.fn<typeof ensureMcpAppBuild>(async () => {
      throw new Error('mcp app ran');
    });
    const skipping = { ...deps, buildWeb, buildNative, bundleMcpApp };

    const report = await runSync({ ...options, skipArtifactBuilds: true }, skipping);

    expect(report.status, JSON.stringify(report.roots)).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(buildWeb).not.toHaveBeenCalled();
    expect(buildNative).not.toHaveBeenCalled();
    expect(bundleMcpApp).not.toHaveBeenCalled();
    expect(report.commands.some((command) => command.includes(local))).toBe(true);
    expect(fs.existsSync(path.join(local, 'index.mjs'))).toBe(true);
    expect(fs.existsSync(syncPointerPath(globalRoot))).toBe(true);
    expect(await readSyncPointer(globalRoot)).toMatchObject({
      generation: 1,
      webKey: null,
      nativeKey: null,
      mcpKeys: [],
    });

    // A second pass without builds has nothing to do, even though the MCP app was never built.
    await expect(runSync({ ...options, skipArtifactBuilds: true }, skipping)).resolves.toMatchObject({
      status: 'noop',
    });
    // A pass with builds never takes the skipped pass as its own.
    const full = await runSync(options, { ...deps, buildWeb });
    expect(full.status).not.toBe('noop');
    expect(buildWeb).toHaveBeenCalled();
  });
});

describe('sync with deferred builds', () => {
  it('keeps the previous native build while deferred, and builds it once a pass wants it', async () => {
    const { globalRoot, deps, options } = fixture();
    const buildNative = vi.fn<SyncDeps['buildNative']>(async () => {
      fs.mkdirSync(path.join(globalRoot, 'build', 'native', 'n1'), { recursive: true });
      fs.writeFileSync(path.join(globalRoot, 'build', 'native', 'n1', BUILD_RECORD), '{}');
      return { status: 'built', build: { key: 'n1' } } as Awaited<ReturnType<SyncDeps['buildNative']>>;
    });
    const run = (deferArtifacts?: DeferredArtifact[]) =>
      runSync(
        { ...options, origin: 'background', ...(deferArtifacts ? { deferArtifacts } : {}) },
        {
          ...deps,
          buildNative,
        },
      );
    const lazy: DeferredArtifact[] = ['native', 'mcp-app'];

    await expect(run()).resolves.toMatchObject({ status: 'ok' });
    expect(buildNative).toHaveBeenCalledTimes(1);
    // A pointer that built everything satisfies a pass that defers.
    await expect(run(lazy)).resolves.toMatchObject({ status: 'noop' });

    // Something changed: the deferred pass runs, skips the native build and keeps the previous one.
    const pointer = (await readSyncPointer(globalRoot))!;
    fs.writeFileSync(syncPointerPath(globalRoot), JSON.stringify({ ...pointer, signature: 'stale' }));
    await expect(run(lazy)).resolves.toMatchObject({ status: 'ok' });
    expect(buildNative).toHaveBeenCalledTimes(1);
    expect(await readSyncPointer(globalRoot)).toMatchObject({ nativeKey: 'n1', deferred: ['mcp-app', 'native'] });

    await expect(run(lazy)).resolves.toMatchObject({ status: 'noop' });
    // A pass that wants native does not take the deferred pointer as current.
    await expect(run(['mcp-app'])).resolves.toMatchObject({ status: 'ok' });
    expect(buildNative).toHaveBeenCalledTimes(2);
    expect(await readSyncPointer(globalRoot)).toMatchObject({ nativeKey: 'n1', deferred: ['mcp-app'] });
  });
});

describe('sync with MCP UI widgets', () => {
  it('builds again when a widget package dist changes without a source change', async () => {
    const { globalRoot, workspace, deps, options } = fixture();
    const widgets = path.join(workspace, 'widgets');
    webPackage(widgets, '@fixture/widgets');
    const manifest = JSON.parse(fs.readFileSync(path.join(widgets, 'package.json'), 'utf8')) as Record<string, unknown>;
    manifest.poMcp = {
      scopes: ['session'],
      entry: './src/mcp.ts',
      dist: './dist/mcp.js',
      ui: { dist: './dist/ui.mjs', widgets: ['@fixture/widgets/a'] },
    };
    manifest.main = 'dist/mcp.js';
    fs.writeFileSync(path.join(widgets, 'package.json'), JSON.stringify(manifest));
    fs.mkdirSync(path.join(widgets, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(widgets, 'dist', 'mcp.js'), 'export {};\n');
    fs.writeFileSync(path.join(widgets, 'dist', 'ui.mjs'), 'export {};\n');
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['./widgets']));
    // Writes the build where the server looks for it, under the key it computes.
    const bundleMcpApp = vi.fn<typeof ensureMcpAppBuild>(async ({ poHome, candidates }) => {
      const key = await mcpAppKey(candidates);
      if (key === undefined) return undefined;
      const file = path.join(poHome, 'build', 'mcp-app', key, 'index.html');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '<html></html>');
      return { key, file, html: '<html></html>', sha256: '' };
    });

    await expect(runSync(options, { ...deps, bundleMcpApp })).resolves.toMatchObject({ status: 'ok' });
    const first = (await readSyncPointer(globalRoot))?.mcpKeys;
    expect(first).toHaveLength(1);
    await expect(runSync(options, { ...deps, bundleMcpApp })).resolves.toMatchObject({ status: 'noop' });

    // A rebuilt dist moves the MCP app key; src and package.json are untouched.
    fs.writeFileSync(path.join(widgets, 'dist', 'ui.mjs'), 'export const rebuilt = true;\n');
    const third = await runSync(options, { ...deps, bundleMcpApp });

    expect(third.status).toBe('ok');
    expect(third.mcpKeys).toHaveLength(1);
    expect(third.mcpKeys).not.toEqual(first);
  }, 30_000);
});

describe('sync workspace moves', () => {
  it.each([false, true])('relocates declared siblings when the marker owner was removed: %s', async (removedOwner) => {
    const { base, home, workspace, environment, deps, options } = fixture();
    const directory = path.join(piAgentDirectory(environment, home, path), 'server');
    const registry = await createWorkspaceRegistryAsync({ directory });
    const records = [
      { id: 'owner', root: workspace, name: 'Renamed owner', declaration: 'Owner', instructions: 'Owner policy' },
      {
        id: 'sibling',
        root: workspace,
        name: 'Renamed sibling',
        declaration: 'Sibling',
        repositoryId: 'owner',
        instructions: 'Sibling policy',
      },
      { id: 'second-sibling', root: workspace, declaration: 'Second', repositoryId: 'owner' },
      { id: 'other-group', root: workspace, name: 'Unrelated', repositoryId: 'another-marker' },
      { id: 'other-root', root: base, declaration: 'Other', repositoryId: 'owner' },
    ];
    for (const record of records) await registry.add(record);
    if (removedOwner) await registry.remove('owner');
    fs.writeFileSync(path.join(workspace, '.git', 'po-workspace-id'), 'owner\n');
    const movedRoot = path.join(base, 'moved');
    fs.renameSync(workspace, movedRoot);

    const report = await runSync({ ...options, repoRoot: movedRoot }, deps);

    expect(report.status).toBe('ok');
    expect(report.roots.map((root) => root.root)).toContain(movedRoot);
    expect(report.roots.map((root) => root.root)).not.toContain(workspace);
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual(
      records
        .filter((record) => record.id !== 'other-group' && (!removedOwner || record.id !== 'owner'))
        .map((record) => ({ ...record, root: record.root === workspace ? movedRoot : record.root })),
    );
    expect(fs.readFileSync(path.join(movedRoot, '.git', 'po-workspace-id'), 'utf8')).toBe('owner\n');
  });

  it('keeps a single workspace id, name and instructions when its repository moves', async () => {
    const { base, home, workspace, environment, deps, options } = fixture();
    const directory = path.join(piAgentDirectory(environment, home, path), 'server');
    const record = { id: 'single', root: workspace, name: 'Custom name', instructions: 'Keep this policy' };
    await (await createWorkspaceRegistryAsync({ directory })).add(record);
    fs.writeFileSync(path.join(workspace, '.git', 'po-workspace-id'), 'single\n');
    const movedRoot = path.join(base, 'moved');
    fs.renameSync(workspace, movedRoot);

    const report = await runSync({ ...options, repoRoot: movedRoot }, deps);

    expect(report.status).toBe('ok');
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([{ ...record, root: movedRoot }]);
    expect(fs.readFileSync(path.join(movedRoot, '.git', 'po-workspace-id'), 'utf8')).toBe('single\n');
  });
});

describe('sync with sandboxed workspaces', () => {
  const registryDirectory = (home: string, environment: NodeJS.ProcessEnv) =>
    path.join(piAgentDirectory(environment, home, path), 'server');

  /** A second workspace with one web package, recorded in the registry with the given sandbox. */
  async function recordedWorkspace(
    base: string,
    home: string,
    environment: NodeJS.ProcessEnv,
    id: string,
    sandbox?: string,
  ): Promise<{ root: string; packageDirectory: string }> {
    const root = path.join(base, id);
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    const packageDirectory = path.join(root, 'pkg');
    webPackage(packageDirectory, `@fixture/${id}`);
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), modes(['./pkg']));
    await (
      await createWorkspaceRegistryAsync({ directory: registryDirectory(home, environment) })
    ).add({
      id,
      root,
      ...(sandbox === undefined ? {} : { sandbox }),
    });
    return { root, packageDirectory };
  }

  it('never installs, builds or web-bundles a sandboxed root, and keeps it in the registry', async () => {
    const { base, home, workspace, environment, deps, options } = fixture();
    const local = await recordedWorkspace(base, home, environment, 'local');
    const boxed = await recordedWorkspace(base, home, environment, 'boxed', 'container');
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes([]));
    const buildWeb = vi.fn<typeof ensureGlobalWebBuild>(async () => ({ status: 'skipped', reason: 'no web host' }));

    const report = await runSync(options, { ...deps, buildWeb });

    expect(report.roots.map((root) => root.root)).toContain(local.root);
    expect(report.roots.map((root) => root.root)).not.toContain(boxed.root);
    expect(buildWeb.mock.calls[0]?.[0].pluginRoots).toContain(local.packageDirectory);
    expect(buildWeb.mock.calls[0]?.[0].pluginRoots).not.toContain(boxed.packageDirectory);
    const records = (await createWorkspaceRegistryAsync({ directory: registryDirectory(home, environment) })).list();
    expect(records.find((record) => record.id === 'boxed')).toEqual({
      id: 'boxed',
      root: boxed.root,
      sandbox: 'container',
    });
  });

  it('leaves a sandboxed folder out of the global web roots, even as the target root', async () => {
    const { base, home, workspace, environment } = fixture();
    const local = await recordedWorkspace(base, home, environment, 'local');
    const boxed = await recordedWorkspace(base, home, environment, 'boxed', 'container');

    const roots = await globalWebPluginRoots(workspace, home, environment, () => undefined);
    expect(roots).toContain(local.packageDirectory);
    expect(roots).not.toContain(boxed.packageDirectory);
    expect(await globalWebPluginRoots(boxed.root, home, environment, () => undefined)).not.toContain(
      boxed.packageDirectory,
    );
  });

  it('covers only the given folder in test mode, not other registered workspaces', async () => {
    const { base, home, workspace, environment } = fixture();
    const other = await recordedWorkspace(base, home, environment, 'other');

    const roots = await globalWebPluginRoots(
      workspace,
      home,
      { ...environment, PO_CHECKOUT_PACKAGES: '{}' },
      () => undefined,
    );
    expect(roots).not.toContain(other.packageDirectory);
    expect(await globalWebPluginRoots(workspace, home, environment, () => undefined)).toContain(other.packageDirectory);
  });

  it('syncs only the given folder in test mode, so another folder with stale config does not block it', async () => {
    const { base, home, environment, deps, options } = fixture();
    const other = await recordedWorkspace(base, home, environment, 'other');
    fs.writeFileSync(path.join(other.root, '.po', 'modes.yaml'), '');

    const report = await runSync({ ...options, environment: { ...environment, PO_CHECKOUT_PACKAGES: '{}' } }, deps);

    expect(report.status).toBe('ok');
    expect(report.roots.map((root) => root.root)).not.toContain(other.root);
    await expect(runSync(options, deps)).resolves.toMatchObject({ status: 'failed' });
  });

  it('does not re-add, rename or mark a sandboxed repository it is run from', async () => {
    const { home, workspace, environment, deps, options } = fixture();
    const directory = registryDirectory(home, environment);
    await (
      await createWorkspaceRegistryAsync({ directory })
    ).add({ id: 'boxed', root: workspace, name: 'Boxed', sandbox: 'container' });
    const before = fs.readFileSync(path.join(directory, 'workspaces.json'), 'utf8');
    const buildWeb = vi.fn<typeof ensureGlobalWebBuild>(async () => ({ status: 'skipped', reason: 'no web host' }));

    const report = await runSync(options, { ...deps, buildWeb });

    expect(fs.readFileSync(path.join(directory, 'workspaces.json'), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(workspace, '.git', 'po-workspace-id'))).toBe(false);
    expect(report.roots.map((root) => root.root)).not.toContain(workspace);
  });

  it('does not rebind a sandboxed workspace whose marker names it from a moved checkout', async () => {
    const { base, home, workspace, environment, deps, options } = fixture();
    const directory = registryDirectory(home, environment);
    const gone = path.join(base, 'gone');
    await (await createWorkspaceRegistryAsync({ directory })).add({ id: 'boxed', root: gone, sandbox: 'container' });
    fs.writeFileSync(path.join(workspace, '.git', 'po-workspace-id'), 'boxed\n');
    const before = fs.readFileSync(path.join(directory, 'workspaces.json'), 'utf8');

    const report = await runSync(options, deps);

    expect(fs.readFileSync(path.join(directory, 'workspaces.json'), 'utf8')).toBe(before);
    expect(fs.readFileSync(path.join(workspace, '.git', 'po-workspace-id'), 'utf8')).toBe('boxed\n');
    expect(report.roots.map((root) => root.root)).not.toContain(workspace);
    expect(report.roots.map((root) => root.root)).not.toContain(gone);
  });
});

describe('sync workspace trust for local builds', () => {
  /** A local package whose build script writes `index.mjs`, so a run build is visible. */
  function buildable(directory: string, name: string): void {
    webPackage(directory, name);
    const manifestFile = path.join(directory, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
    manifest.main = './index.mjs';
    manifest.scripts = { build: `node -e "require('fs').writeFileSync('index.mjs', 'export {};')"` };
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  }

  function workspaceWithEscape() {
    const context = fixture();
    const inside = path.join(context.workspace, 'ext');
    const outside = path.join(context.base, 'other');
    buildable(inside, '@fixture/ext');
    buildable(outside, '@fixture/other');
    fs.writeFileSync(path.join(context.workspace, '.po', 'presets.yaml'), modes(['./ext', '../other']));
    return { ...context, inside, outside };
  }

  const reasons = (report: Awaited<ReturnType<typeof runSync>>, root: string) =>
    Object.fromEntries(
      (report.roots.find((entry) => entry.root === root)?.unsynced ?? []).map((entry) => [
        entry.selector,
        entry.reason,
      ]),
    );

  it('runs no build script of an untrusted workspace, inside or outside it', async () => {
    const { workspace, inside, outside, deps, options } = workspaceWithEscape();

    const report = await runSync({ ...options, origin: 'background' }, deps);

    expect(report.commands).toEqual([]);
    expect(fs.existsSync(path.join(inside, 'index.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'index.mjs'))).toBe(false);
    const unsynced = reasons(report, workspace);
    expect(unsynced['./ext']).toBe('not built: workspace not trusted');
    expect(unsynced['../other']).toContain('resolves outside workspace');
  });

  it('builds a trusted workspace package inside it but never one outside it', async () => {
    const { globalRoot, workspace, inside, outside, deps, options } = workspaceWithEscape();

    // A person running sync in the workspace trusts it.
    const report = await runSync(options, deps);

    expect(fs.existsSync(path.join(inside, 'index.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(outside, 'index.mjs'))).toBe(false);
    expect(report.commands.some((command) => command.includes(outside))).toBe(false);
    const unsynced = reasons(report, workspace);
    expect(unsynced['./ext']).toBeUndefined();
    expect(unsynced['../other']).toContain('resolves outside workspace');
    const record = JSON.parse(fs.readFileSync(trustedWorkspacesPath(globalRoot), 'utf8')) as { roots: string[] };
    expect(record.roots).toContain(workspace);
  });

  it('imports a workspace with an earlier local build stamp as trusted on the first sync after upgrade', async () => {
    const { globalRoot, workspace, deps, options } = fixture();
    const inside = path.join(workspace, 'ext');
    buildable(inside, '@fixture/ext');
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['./ext']));
    fs.mkdirSync(path.dirname(localBuildsPath(globalRoot)), { recursive: true });
    fs.writeFileSync(localBuildsPath(globalRoot), JSON.stringify({ [inside]: 'stamp-from-an-older-po' }));

    const report = await runSync({ ...options, origin: 'background' }, deps);

    expect(reasons(report, workspace)).toEqual({});
    expect(fs.existsSync(path.join(inside, 'index.mjs'))).toBe(true);
    const record = JSON.parse(fs.readFileSync(trustedWorkspacesPath(globalRoot), 'utf8')) as { roots: string[] };
    expect(record.roots).toEqual([workspace]);
  });

  it('parses each root presets configuration once per sync pass', async () => {
    const { globalRoot, workspace, deps, options } = fixture();
    fs.writeFileSync(path.join(workspace, '.po', 'presets.yaml'), modes(['@fixture/remote']));
    presetsParses.length = 0;

    await expect(runSync(options, deps)).resolves.toMatchObject({ status: 'ok' });

    expect(presetsParses.filter((root) => root === workspace)).toHaveLength(1);
    expect(presetsParses.filter((root) => root === globalRoot)).toHaveLength(1);
  });
});

describe('checkSyncNeeded', () => {
  it('matches syncOnce fast-exit semantics without mutating workspaces, locks, or artifacts', async () => {
    const { home, globalRoot, workspace, environment, deps, options } = fixture();
    const backgroundOptions = {
      homeDirectory: home,
      environment,
      globalRoot,
      origin: 'background' as const,
      deferArtifacts: ['native', 'mcp-app'] as const,
    };

    // Cold start with no pointer requires sync.
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({ needed: true });

    // After a successful sync (covering workspace via registration), warm check reports current.
    const buildWeb = vi.fn<SyncDeps['buildWeb']>(async () => {
      fs.mkdirSync(path.join(globalRoot, 'build', 'web', 'w1'), { recursive: true });
      fs.writeFileSync(path.join(globalRoot, 'build', 'web', 'w1', BUILD_RECORD), '{}');
      return { status: 'built', build: { key: 'w1', plugins: [] } } as unknown as Awaited<
        ReturnType<SyncDeps['buildWeb']>
      >;
    });
    const initial = await runSync(
      { ...options, origin: 'background', deferArtifacts: ['native', 'mcp-app'] },
      { ...deps, buildWeb },
    );
    expect(initial.status).toBe('ok');
    expect(await checkSyncNeeded(backgroundOptions)).toEqual({
      needed: false,
      reason: `current at generation ${String(initial.generation)}`,
    });

    // Requesting a previously deferred artifact invalidates the fast path.
    expect(await checkSyncNeeded({ ...backgroundOptions, deferArtifacts: ['mcp-app'] })).toMatchObject({
      needed: true,
      reason: 'previously deferred native build required',
    });

    // Missing artifact file invalidates the fast path.
    const webRecord = path.join(globalRoot, 'build', 'web', initial.webKey!, BUILD_RECORD);
    const savedWebRecord = fs.readFileSync(webRecord, 'utf8');
    fs.rmSync(webRecord);
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({
      needed: true,
      reason: 'web artifact missing or inaccessible',
    });
    fs.writeFileSync(webRecord, savedWebRecord);
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({ needed: false });

    // Pending rerun marker or active lock triggers sync without deleting either file.
    fs.writeFileSync(syncRerunPath(globalRoot), new Date().toISOString());
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({ needed: true, reason: 'pending rerun marker' });
    expect(fs.existsSync(syncRerunPath(globalRoot))).toBe(true);
    fs.rmSync(syncRerunPath(globalRoot));

    fs.writeFileSync(
      syncLockPath(globalRoot),
      JSON.stringify({ pid: process.pid, token: 'live', startedAt: new Date().toISOString(), origin: 'cli' }),
    );
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({ needed: true, reason: 'sync lock active' });
    expect(fs.existsSync(syncLockPath(globalRoot))).toBe(true);
    fs.rmSync(syncLockPath(globalRoot));

    // A stale lock from a dead pid does not block the fast path or get modified by the probe.
    fs.writeFileSync(
      syncLockPath(globalRoot),
      JSON.stringify({ pid: 999_999, token: 'dead', startedAt: new Date().toISOString(), origin: 'cli' }),
    );
    expect(await checkSyncNeeded(backgroundOptions, { isAlive: () => false })).toMatchObject({ needed: false });
    expect(fs.existsSync(syncLockPath(globalRoot))).toBe(true);
    fs.rmSync(syncLockPath(globalRoot));

    // Changing a workspace selection invalidates the fast path.
    const presetsPath = path.join(workspace, '.po', 'presets.yaml');
    const savedPresets = fs.existsSync(presetsPath) ? fs.readFileSync(presetsPath, 'utf8') : undefined;
    fs.writeFileSync(presetsPath, modes(['@fixture/changed']));
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({
      needed: true,
      reason: 'package selection changed',
    });
    if (savedPresets === undefined) fs.rmSync(presetsPath);
    else fs.writeFileSync(presetsPath, savedPresets);
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({ needed: false });

    // A pointer whose only stale part is the local build stamps reports every changed part.
    const pointerPath = syncPointerPath(globalRoot);
    const savedPointer = fs.readFileSync(pointerPath, 'utf8');
    const stale = JSON.parse(savedPointer) as { signature: string; signatureParts: Record<string, string> };
    stale.signature = 'stale';
    stale.signatureParts['local package builds'] = 'stale';
    fs.writeFileSync(pointerPath, JSON.stringify(stale));
    expect(await checkSyncNeeded(backgroundOptions)).toEqual({
      needed: true,
      reason: 'local package builds changed',
      changed: ['local package builds'],
    });
    stale.signatureParts['web build status'] = 'stale';
    fs.writeFileSync(pointerPath, JSON.stringify(stale));
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({
      changed: ['local package builds', 'web build status'],
    });
    fs.writeFileSync(pointerPath, savedPointer);
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({ needed: false });

    // A registered workspace whose folder is gone requires sync to prune, without mutating workspaces.json.
    const registryDir = path.join(piAgentDirectory(environment, home, path), 'server');
    const registry = await createWorkspaceRegistryAsync({ directory: registryDir });
    const gone = path.join(home, 'gone-workspace');
    await registry.add({ id: 'gone', root: gone, name: 'Gone' });
    const registryBefore = fs.readFileSync(path.join(registryDir, 'workspaces.json'), 'utf8');
    expect(await checkSyncNeeded(backgroundOptions)).toMatchObject({ needed: true });
    expect(fs.readFileSync(path.join(registryDir, 'workspaces.json'), 'utf8')).toBe(registryBefore);
  });
});
