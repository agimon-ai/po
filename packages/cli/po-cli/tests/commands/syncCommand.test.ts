import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import { createReloadPreparation } from '../../src/builders/server/backgroundSync';
import { ensureMcpAppBuild } from '../../src/builders/server/mcpAppBuild';
import { ensureGlobalWebBuild, readGlobalWebBuildStatus } from '../../src/builders/web';
import { pluginSlot } from '../../src/builders/web/webPluginManifest';
import { collectDoctorReport } from '../../src/cli/commands/doctor';
import { SyncCommand, synchronize } from '../../src/cli/commands/sync';
import { runSync } from '../../src/cli/commands/sync/workflow';
import {
  ensureLayerPackages,
  missingLayerPackageSpecifiers,
  packageCatalogHash,
  runtimeLayerPackageSpecifiers,
} from '../../src/composition/layerPackageInstaller';
import { writeTrustedWorkspaces } from '../../src/composition/projectTrust';
import { pruneAfterSync } from '../../src/composition/syncPrune';
import {
  runSync as runSyncService,
  type SyncEvent,
  syncLastAttemptPath,
  syncLockPath,
  syncPointerPath,
  syncRerunPath,
} from '../../src/composition/syncService';

vi.mock('../../src/composition/layerPackageInstaller', () => {
  return {
    ensureLayerPackages: vi.fn(),
    missingLayerPackageSpecifiers: vi.fn(),
    runtimeLayerPackageSpecifiers: vi.fn(),
    catalogInstallSpecifiers: vi.fn().mockResolvedValue(['@scope/catalogued@1.0.0']),
    catalogPackageRoots: vi.fn().mockResolvedValue([]),
    packageCatalogHash: vi.fn().mockResolvedValue('catalogue-hash'),
  };
});
vi.mock('../../src/builders/cli/extensionAssembler', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/builders/cli/extensionAssembler')>()),
  createLayerResolvers: vi.fn((root: string) => ({ root }) as never),
}));
vi.mock('../../src/builders/cli/sessionComposition', () => ({ rootCompositions: vi.fn() }));
vi.mock('../../src/composition/syncPrune', () => ({ pruneAfterSync: vi.fn() }));
vi.mock('../../src/builders/server/mcpAppBuild', () => ({
  ensureMcpAppBuild: vi.fn(),
  mcpAppKey: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/builders/server/mcpBundle', () => ({ mcpPluginCandidates: vi.fn().mockResolvedValue([]) }));
vi.mock('../../src/builders/web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/builders/web')>()),
  ensureGlobalWebBuild: vi.fn(),
  readGlobalWebBuildStatus: vi.fn(),
}));

const MODES = `layers:
  extra:
    packages: ['@scope/extra']
defaultPreset: copilot
preset:
  copilot: [extra]
`;

const temporaryRoots: string[] = [];

/** A home with a global config, an admitted workspace, and a repository to sync. */
function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-sync-')));
  temporaryRoots.push(base);
  const home = path.join(base, 'home');
  const globalRoot = globalPoConfigDirectory(home, undefined, cliHost.path);
  const repo = path.join(base, 'repo');
  const admitted = path.join(base, 'admitted');
  for (const root of [repo, admitted]) {
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), MODES);
  }
  fs.mkdirSync(globalRoot, { recursive: true });
  const serverDirectory = path.join(home, '.po', 'agent', 'server');
  fs.mkdirSync(serverDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(serverDirectory, 'workspaces.json'),
    JSON.stringify([
      { id: 'admitted', root: admitted },
      { id: 'gone', root: path.join(base, 'gone') },
    ]),
  );
  const environment: NodeJS.ProcessEnv = { HOME: home };
  return { base, home, globalRoot, repo, admitted, environment };
}

function output() {
  let text = '';
  return {
    write(chunk: unknown) {
      text += String(chunk);
      return true;
    },
    text: () => text,
  };
}

function publish(poHome: string, kind: string, key: string, record: string): void {
  const directory = path.join(poHome, 'build', kind, key);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, record), '{}');
}

beforeEach(() => {
  vi.mocked(ensureLayerPackages).mockResolvedValue({ installed: ['@scope/extra'], updated: [], unchecked: [] });
  vi.mocked(missingLayerPackageSpecifiers).mockReturnValue([]);
  vi.mocked(runtimeLayerPackageSpecifiers).mockResolvedValue([]);
  vi.mocked(packageCatalogHash).mockResolvedValue('catalogue-hash');
  // Each root's compositions name a package root of the root's own, so the web build's
  // plugin roots show which roots it covered.
  vi.mocked(rootCompositions).mockImplementation(async ({ root }) => [
    { packageEntries: [path.join(root, 'package.json')], selections: [] } as never,
  ]);
  // The builds publish their key folders, as the real ones do, so the pointer can name them.
  vi.mocked(ensureGlobalWebBuild).mockImplementation(async ({ poHome }) => {
    publish(poHome, 'web', 'web-key', 'build.json');
    return { status: 'built', build: { key: 'web-key', plugins: [] } as never };
  });
  vi.mocked(ensureMcpAppBuild).mockImplementation(async ({ poHome }) => {
    publish(poHome, 'mcp-app', 'mcp-key', 'index.html');
    return { key: 'mcp-key' } as never;
  });
  vi.mocked(readGlobalWebBuildStatus).mockResolvedValue({ status: 'current', key: 'web-key' });
  vi.mocked(pruneAfterSync).mockResolvedValue({
    status: 'pruned',
    builds: ['web/old'],
    runtime: { bytes: 3 * 1024 * 1024 },
  });
});

afterEach(() => {
  vi.clearAllMocks();
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('po sync', () => {
  it('provides a localized install failure separately from the raw report', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    vi.mocked(ensureLayerPackages).mockRejectedValueOnce(new Error('Registry says offline'));
    const onErrorPresentation = vi.fn();
    const report = await runSyncService({
      homeDirectory: home,
      globalRoot,
      repoRoot: repo,
      environment,
      origin: 'cli',
      translateProgress: (key, fallback, vars) =>
        key === 'cli.sync.failure.install' ? `安装包失败：${vars?.reason}` : fallback,
      onErrorPresentation,
    });
    expect(onErrorPresentation).toHaveBeenCalledWith(
      'Installing packages failed: Registry says offline',
      '安装包失败：Registry says offline',
    );
    expect(report.errors).toEqual(['Installing packages failed: Registry says offline']);
    expect(JSON.parse(fs.readFileSync(syncLastAttemptPath(globalRoot), 'utf8'))).toMatchObject({
      errors: report.errors,
    });
  });
  it('localizes human progress without changing default events or the persisted report', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const events: SyncEvent[] = [];
    const options = {
      homeDirectory: home,
      globalRoot,
      repoRoot: repo,
      environment,
      origin: 'cli' as const,
      skipArtifactBuilds: true,
      onEvent: (event: SyncEvent) => events.push(event),
    };
    await runSyncService({
      ...options,
      translateProgress: (key, fallback) =>
        key === 'cli.sync.progress.checkingPackages' ? '正在检查已配置的包是否有更新' : fallback,
    });
    expect(events.find((event) => event.type === 'start')).toMatchObject({
      type: 'start',
      label: 'packages',
      message: '正在检查已配置的包是否有更新',
    });
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      result: { web: { reason: 'skipped (--skip-artifact-builds)' } },
    });
    const persisted = fs.readFileSync(syncLastAttemptPath(globalRoot), 'utf8');
    expect(persisted).not.toContain('正在检查');
    fs.rmSync(syncPointerPath(globalRoot));
    events.length = 0;
    await runSyncService(options);
    expect(events.find((event) => event.type === 'start')).toMatchObject({
      type: 'start',
      label: 'packages',
      message: 'checking configured packages for updates',
    });
  });
  it('installs every declared layer, then ensures the global web build and the MCP app build', async () => {
    const { home, globalRoot, repo, admitted, environment } = fixture();
    // The package root of each composition is its own directory once package.json exists.
    for (const root of [globalRoot, repo, admitted]) fs.writeFileSync(path.join(root, 'package.json'), '{}');
    const sink = output();
    // Only the admitted workspace lacks @scope/extra locally; the other roots resolve their own copy.
    vi.mocked(runtimeLayerPackageSpecifiers).mockImplementation(async (_config, _layers, root) =>
      root === admitted ? ['@scope/extra'] : [],
    );

    await expect(synchronize(['sync'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);

    // One install: the catalogue plus only the packages some root does not own, declared exactly.
    expect(ensureLayerPackages).toHaveBeenCalledOnce();
    expect(ensureLayerPackages).toHaveBeenCalledWith(
      expect.objectContaining({
        repoRoot: globalRoot,
        refresh: true,
        exactManifest: true,
        specifiers: ['@scope/catalogued@1.0.0', '@scope/extra'],
      }),
    );
    // Each root is checked against its own node_modules, in root order.
    expect(vi.mocked(runtimeLayerPackageSpecifiers).mock.calls.map((call) => call[2])).toEqual([
      globalRoot,
      admitted,
      repo,
    ]);
    // The global root, every admitted workspace that still exists, and this repository.
    expect(vi.mocked(ensureGlobalWebBuild).mock.calls[0]?.[0]).toMatchObject({
      poHome: globalRoot,
      pluginRoots: [globalRoot, admitted, repo],
    });
    expect(ensureMcpAppBuild).toHaveBeenCalledWith(expect.objectContaining({ poHome: globalRoot }));
    expect(sink.text()).toContain('packages: installed 1 missing package');
    expect(sink.text()).toContain('web:      web-key (built)');
    expect(sink.text()).toContain('mcp app:  mcp-key');
    // Pruning runs after the builds, keeping the keys this sync ensured.
    expect(pruneAfterSync).toHaveBeenCalledWith({
      homeDirectory: home,
      environment,
      buildsRoot: globalRoot,
      webKey: 'web-key',
      mcpAppKeys: ['mcp-key'],
    });
    expect(sink.text()).toContain('prune:    removed 1 old build, 3.0 MB of packages released');
    expect(fs.existsSync(path.join(home, '.po', 'sync'))).toBe(false);
  });

  it('passes --skip-artifact-builds through: packages install, no web or MCP app build runs, the pointer moves', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const sink = output();

    await expect(
      synchronize(['sync', '--skip-artifact-builds'], environment, repo, sink, { homeDirectory: home }),
    ).resolves.toBe(0);

    expect(ensureLayerPackages).toHaveBeenCalledOnce();
    expect(ensureGlobalWebBuild).not.toHaveBeenCalled();
    expect(ensureMcpAppBuild).not.toHaveBeenCalled();
    expect(sink.text()).toContain('skipped (--skip-artifact-builds)');
    expect(fs.existsSync(path.join(globalRoot, 'build', 'current.json'))).toBe(true);
  });

  it('keeps packages every root resolves locally out of the shared runtime install', async () => {
    const { home, repo, environment } = fixture();

    await expect(synchronize(['sync'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(0);

    // @scope/extra is configured, but no root reports it missing, so only the catalogue is requested.
    expect(vi.mocked(ensureLayerPackages).mock.calls[0]?.[0].specifiers).toEqual(['@scope/catalogued@1.0.0']);
  });
  it('registers the repository once, and drops a registry entry whose folder is gone with a warning', async () => {
    const { base, home, repo, admitted, environment } = fixture();
    const registryFile = path.join(home, '.po', 'agent', 'server', 'workspaces.json');
    const sink = output();

    await expect(synchronize(['sync'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);
    await expect(synchronize(['sync'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(0);

    const records = JSON.parse(fs.readFileSync(registryFile, 'utf8')) as { id: string; root: string }[];
    expect(records.map((record) => record.root)).toEqual([admitted, repo]);
    const repoId = records[1]?.id;
    // The id lives in the repository's git data, as the server records it.
    expect(fs.readFileSync(path.join(repo, '.git', 'po-workspace-id'), 'utf8').trim()).toBe(repoId);
    expect(sink.text()).toContain(`warning: removed workspace 'gone': '${path.join(base, 'gone')}' no longer exists`);
  });

  it('covers every root with --global but registers no repository', async () => {
    const { home, globalRoot, repo, admitted, environment } = fixture();
    const registryFile = path.join(home, '.po', 'agent', 'server', 'workspaces.json');
    for (const root of [globalRoot, repo, admitted]) fs.writeFileSync(path.join(root, 'package.json'), '{}');

    await expect(synchronize(['sync', '--global'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(
      0,
    );

    expect(vi.mocked(ensureGlobalWebBuild).mock.calls[0]?.[0]).toMatchObject({ pluginRoots: [globalRoot, admitted] });
    const records = JSON.parse(fs.readFileSync(registryFile, 'utf8')) as { root: string }[];
    expect(records.map((record) => record.root)).toEqual([admitted]);
  });

  it('reports a runtime prune that is skipped or a prune that fails without failing the sync', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    // Each run must do the work, not fast-exit on the previous run's pointer.
    const forget = () => fs.rmSync(syncPointerPath(globalRoot), { force: true });
    vi.mocked(ensureGlobalWebBuild).mockResolvedValue({ status: 'skipped', reason: 'po-web is not installed' });
    vi.mocked(ensureMcpAppBuild).mockResolvedValue(undefined);
    vi.mocked(pruneAfterSync).mockResolvedValueOnce({
      status: 'pruned',
      builds: ['web/old'],
      runtime: { skipped: 'other Po processes run: 9' },
    });
    const skipped = output();

    await expect(synchronize(['sync'], environment, repo, skipped, { homeDirectory: home })).resolves.toBe(0);
    expect(skipped.text()).toContain('prune:    removed 1 old build, other Po processes run: 9');
    // Without current keys, no build kind is named for pruning.
    expect(vi.mocked(pruneAfterSync).mock.calls[0]?.[0]).not.toHaveProperty('webKey');
    expect(vi.mocked(pruneAfterSync).mock.calls[0]?.[0]).not.toHaveProperty('mcpAppKeys');

    vi.mocked(pruneAfterSync).mockResolvedValueOnce({
      status: 'pruned',
      builds: [],
      runtime: { skipped: 'no runtime packages are installed' },
    });
    forget();
    const nothing = output();
    await expect(synchronize(['sync'], environment, repo, nothing, { homeDirectory: home })).resolves.toBe(0);
    expect(nothing.text()).toContain('prune:    removed 0 old builds, no runtime packages are installed');

    vi.mocked(pruneAfterSync).mockRejectedValueOnce(new Error('store locked'));
    forget();
    const failed = output();
    await expect(synchronize(['sync'], environment, repo, failed, { homeDirectory: home })).resolves.toBe(0);
    expect(failed.text()).toContain('prune:    failed: store locked');

    vi.mocked(pruneAfterSync).mockRejectedValueOnce('plain');
    forget();
    const odd = output();
    await expect(synchronize(['sync'], environment, repo, odd, { homeDirectory: home })).resolves.toBe(0);
    expect(odd.text()).toContain('prune:    failed: plain');
  });

  it('does not prune on --check', async () => {
    const { home, repo, environment } = fixture();

    await synchronize(['sync', '--check'], environment, repo, output(), { homeDirectory: home });
    expect(pruneAfterSync).not.toHaveBeenCalled();
  });

  it('fails when the global web build fails', async () => {
    const { home, repo, environment } = fixture();
    vi.mocked(ensureGlobalWebBuild).mockResolvedValue({ status: 'failed', reason: 'vite exploded' });

    const sink = output();

    await expect(synchronize(['sync'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(1);
    expect(sink.text()).toContain('Run po doctor');
    expect(sink.text()).toContain('error:    The global web build failed: vite exploded');
  });

  it('builds the MCP app once per root without running retired hook emitters', async () => {
    const { home, globalRoot, repo, admitted, environment } = fixture();
    vi.mocked(ensureMcpAppBuild).mockImplementation(async ({ poHome }) => {
      const key = `mcp-${String(vi.mocked(ensureMcpAppBuild).mock.calls.length % 2)}`;
      publish(poHome, 'mcp-app', key, 'index.html');
      return { key } as never;
    });
    for (const root of [repo, admitted]) {
      fs.mkdirSync(path.join(root, 'tools', 'harness'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'tools', 'harness', 'emit-hooks.mjs'),
        "import fs from 'node:fs'; fs.writeFileSync('hooks.out', 'ok');\n",
      );
    }

    const report = await runSyncService({
      homeDirectory: home,
      environment,
      globalRoot,
      repoRoot: repo,
      origin: 'cli',
    });

    expect(report.status).toBe('ok');
    // Three roots, two distinct widget sets: one call per root, each key kept once.
    expect(ensureMcpAppBuild).toHaveBeenCalledTimes(3);
    expect(report.mcpKeys).toEqual(['mcp-1', 'mcp-0']);
    expect(vi.mocked(pruneAfterSync).mock.calls[0]?.[0]).toMatchObject({ mcpAppKeys: ['mcp-1', 'mcp-0'] });
    for (const root of [repo, admitted]) expect(fs.existsSync(path.join(root, 'hooks.out'))).toBe(false);
  });

  it('retries a failed web build once without local copies and marks them unsynced', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const local = path.join(repo, 'local');
    fs.mkdirSync(local, { recursive: true });
    // Built already: no build script, but the entry it names exists.
    fs.writeFileSync(path.join(local, 'package.json'), JSON.stringify({ name: 'local', main: 'index.js' }));
    fs.writeFileSync(path.join(local, 'index.js'), '');
    fs.writeFileSync(
      path.join(repo, '.po', 'presets.yaml'),
      "layers:\n  extra:\n    packages: ['./local']\ndefaultPreset: copilot\npreset:\n  copilot: [extra]\n",
    );
    vi.mocked(rootCompositions).mockImplementation(async ({ root }) => [
      { packageEntries: root === repo ? [path.join(local, 'package.json')] : [], selections: [] } as never,
    ]);
    vi.mocked(ensureGlobalWebBuild).mockImplementation(async ({ poHome, pluginRoots }) => {
      if ((pluginRoots ?? []).includes(local)) return { status: 'failed', reason: 'vite exploded' };
      publish(poHome, 'web', 'web-key', 'build.json');
      return { status: 'built', build: { key: 'web-key', plugins: [] } as never };
    });

    const report = await runSyncService({
      homeDirectory: home,
      environment,
      globalRoot,
      repoRoot: repo,
      origin: 'cli',
    });

    expect(ensureGlobalWebBuild).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ensureGlobalWebBuild).mock.calls[1]?.[0].pluginRoots).toEqual([]);
    expect(report.status).toBe('partial');
    expect(report.webKey).toBe('web-key');
    expect(report.roots.find((root) => root.root === repo)?.unsynced).toEqual([
      { selector: './local', reason: 'left out of the web build, which failed with it: vite exploded' },
    ]);
    expect(JSON.parse(fs.readFileSync(syncPointerPath(globalRoot), 'utf8'))).toMatchObject({ webKey: 'web-key' });
  });

  it.each([
    { scenario: 'the CLI bundler cannot load', bootstrap: true },
    { scenario: 'the retry without local copies also fails', bootstrap: false },
  ])('keeps the previous pointer when $scenario', async ({ bootstrap }) => {
    const { home, globalRoot, repo, environment } = fixture();
    const options = { homeDirectory: home, environment, globalRoot, repoRoot: repo, origin: 'cli' as const };
    await expect(runSyncService(options)).resolves.toMatchObject({ status: 'ok' });
    const pointer = fs.readFileSync(syncPointerPath(globalRoot));
    const local = path.join(repo, 'local');
    fs.mkdirSync(local, { recursive: true });
    // Built already: no build script, but the entry it names exists.
    fs.writeFileSync(path.join(local, 'package.json'), JSON.stringify({ name: 'local', main: 'index.js' }));
    fs.writeFileSync(path.join(local, 'index.js'), '');
    fs.writeFileSync(
      path.join(repo, '.po', 'presets.yaml'),
      "layers:\n  extra:\n    packages: ['./local']\ndefaultPreset: copilot\npreset:\n  copilot: [extra]\n",
    );
    vi.mocked(rootCompositions).mockImplementation(async ({ root }) => [
      { packageEntries: root === repo ? [path.join(local, 'package.json')] : [], selections: [] } as never,
    ]);
    vi.mocked(ensureGlobalWebBuild).mockClear();
    if (bootstrap) {
      // A reduced build would succeed. It must not replace the working pointer.
      vi.mocked(ensureGlobalWebBuild).mockResolvedValueOnce({
        status: 'failed',
        stage: 'bootstrap',
        reason: 'builder unavailable',
      });
    } else vi.mocked(ensureGlobalWebBuild).mockResolvedValue({ status: 'failed', reason: 'vite exploded' });

    const report = await runSyncService(options);

    expect(ensureGlobalWebBuild).toHaveBeenCalledTimes(bootstrap ? 1 : 2);
    expect(vi.mocked(ensureGlobalWebBuild).mock.calls[0]?.[0].pluginRoots).toContain(local);
    expect(report.status).toBe('failed');
    expect(report.errors).toEqual([
      bootstrap
        ? 'The global web build failed: builder unavailable'
        : 'The global web build failed: vite exploded; without local copies: vite exploded',
    ]);
    expect(fs.readFileSync(syncPointerPath(globalRoot))).toEqual(pointer);
  });

  it('reports a skipped web build without failing', async () => {
    const { home, repo, environment } = fixture();
    vi.mocked(ensureGlobalWebBuild).mockResolvedValue({ status: 'skipped', reason: 'po-web is not installed' });
    const sink = output();

    await expect(synchronize(['sync'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);
    expect(sink.text()).toContain('web:      po-web is not installed');
  });

  it('rejects options it no longer has', async () => {
    const { home, repo, environment } = fixture();

    await expect(
      synchronize(['sync', '--force', '--preset', 'x'], environment, repo, output(), { homeDirectory: home }),
    ).rejects.toThrow('Unknown po sync option(s): --force --preset x');
    expect(ensureLayerPackages).not.toHaveBeenCalled();
  });

  it('runs through SyncCommand with its home override', async () => {
    const { home, repo, environment } = fixture();

    await expect(new SyncCommand({ homeDirectory: home }).execute(['sync'], environment, repo, output())).resolves.toBe(
      0,
    );
    expect(ensureLayerPackages).toHaveBeenCalledOnce();
  });

  it('prints help without syncing', async () => {
    const sink = output();

    await expect(runSync(['sync', '--check', '--help'], {}, os.tmpdir(), sink)).resolves.toBe(0);
    expect(stripVTControlCharacters(sink.text())).toContain('Usage: po sync [options]');
    expect(sink.text()).toContain('--prepare-server');
    expect(ensureLayerPackages).not.toHaveBeenCalled();
  });
});

describe('po sync lock and report', () => {
  const DEAD_PID = 999_999;
  const LIVE_PID = 4242;

  function writeLock(globalRoot: string, pid: number): string {
    const lockPath = syncLockPath(globalRoot);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid, startedAt: '2020-01-01T00:00:00.000Z', origin: 'cli' }));
    return lockPath;
  }

  it('reports busy with the holder pid and exit 75 while a live sync holds the lock', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const lockPath = writeLock(globalRoot, LIVE_PID);
    const sink = output();

    await expect(
      synchronize(['sync'], environment, repo, sink, { homeDirectory: home, deps: { isAlive: () => true } }),
    ).resolves.toBe(75);
    expect(sink.text()).toContain(`po sync is already running (pid ${String(LIVE_PID)})`);
    expect(ensureLayerPackages).not.toHaveBeenCalled();
    // The holder's lock is left alone.
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: LIVE_PID });
  });

  it('leaves a rerun marker when a background run finds the lock held', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    writeLock(globalRoot, LIVE_PID);

    const report = await runSyncService(
      {
        homeDirectory: home,
        environment,
        globalRoot,
        repoRoot: repo,
        origin: 'background',
      },
      { isAlive: () => true },
    );
    expect(report.status).toBe('busy');
    expect(fs.existsSync(syncRerunPath(globalRoot))).toBe(true);
    expect(ensureLayerPackages).not.toHaveBeenCalled();
  });

  it('takes over a lock whose holder is dead and releases it afterwards', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const lockPath = writeLock(globalRoot, DEAD_PID);
    let heldBy: unknown;
    vi.mocked(ensureLayerPackages).mockImplementationOnce(async () => {
      heldBy = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      return { installed: [], updated: [], unchecked: [] };
    });

    await expect(
      synchronize(['sync'], environment, repo, output(), {
        homeDirectory: home,
        deps: { isAlive: (pid) => pid !== DEAD_PID, pid: 77 },
      }),
    ).resolves.toBe(0);
    expect(heldBy).toMatchObject({ pid: 77, origin: 'cli' });
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('lets only one of racing syncs hold a stale lock, and a holder that loses it writes nothing', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const lockPath = writeLock(globalRoot, DEAD_PID);
    const pointerPath = syncPointerPath(globalRoot);
    const options = { homeDirectory: home, environment, globalRoot, repoRoot: repo, origin: 'cli' as const };
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let releaseSecond: () => void = () => undefined;
    const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
    let enteredSecond: () => void = () => undefined;
    const secondEntered = new Promise<void>((resolve) => (enteredSecond = resolve));
    let enteredThird: () => void = () => undefined;
    const thirdEntered = new Promise<void>((resolve) => (enteredThird = resolve));
    const installs: number[] = [];
    let active = 0;
    let peak = 0;
    const install = (pid: number) => async () => {
      installs.push(pid);
      active += 1;
      peak = Math.max(peak, active);
      if (pid === 88) {
        enteredSecond();
        await secondGate;
      }
      if (pid === 99) {
        enteredThird();
        await gate;
      }
      active -= 1;
      return { installed: [], updated: [], unchecked: [] };
    };
    const buildWeb =
      (key: string) =>
      async ({ poHome }: { poHome: string }) => {
        publish(poHome, 'web', key, 'build.json');
        return { status: 'built' as const, build: { key, plugins: [] } as never };
      };
    let second: Promise<unknown> | undefined;
    let third: Promise<unknown> | undefined;

    // Hold the async filesystem boundaries so these three takers race in a fixed order.
    // The first judges the dead lock stale, but the second owns it before the first renames it.
    const renameLock = async (from: string, to: string) => {
      if (from === lockPath && to.startsWith(`${lockPath}.77.`)) {
        second = runSyncService(options, {
          pid: 88,
          install: install(88),
          buildWeb: buildWeb('web-88'),
          isAlive: (pid) => pid !== DEAD_PID,
        });
        await secondEntered;
        await fsp.rename(from, to);
        releaseSecond();
        await second;
        return;
      }
      await fsp.rename(from, to);
    };
    // A third taker owns the now-empty lock path before the first can restore the live lock.
    const linkLock = async (from: string, to: string) => {
      if (to === lockPath && from.startsWith(`${lockPath}.77.`)) {
        third = runSyncService(options, { pid: 99, install: install(99), buildWeb: buildWeb('web-99') });
        await thirdEntered;
      }
      await fsp.link(from, to);
    };
    const first = runSyncService(options, {
      pid: 77,
      install: install(77),
      isAlive: (pid) => pid !== DEAD_PID,
      renameLock,
      linkLock,
    });
    await expect(first).resolves.toMatchObject({ status: 'busy', errors: ['po sync is already running (pid 99)'] });
    // The second finds its lock names another holder and stops before writing the pointer.
    await expect(second).resolves.toMatchObject({ status: 'busy' });
    expect(fs.existsSync(pointerPath)).toBe(false);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({ pid: 99 });
    release();
    await expect(third).resolves.toMatchObject({ status: 'ok' });
    expect(peak).toBe(1);
    expect(installs).toEqual([88, 99]);
    expect(JSON.parse(fs.readFileSync(pointerPath, 'utf8'))).toMatchObject({ webKey: 'web-99' });
    expect(fs.readdirSync(path.dirname(lockPath)).filter((entry) => entry.startsWith('.sync.lock'))).toEqual([]);
  });

  it('stops before installing again when its lock now names another holder', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const lockPath = syncLockPath(globalRoot);
    const other = { pid: 99, token: 'another-holder', startedAt: '2020-01-01T00:00:00.000Z', origin: 'cli' };
    vi.mocked(pruneAfterSync).mockImplementationOnce(async () => {
      // After this pass wrote its pointer, another sync takes the lock and asks for a rerun.
      vi.mocked(packageCatalogHash).mockResolvedValue('next-catalogue');
      fs.writeFileSync(lockPath, JSON.stringify(other));
      fs.writeFileSync(syncRerunPath(globalRoot), 'now');
      return { status: 'pruned', builds: [], runtime: { bytes: 0 } };
    });

    const report = await runSyncService({
      homeDirectory: home,
      environment,
      globalRoot,
      repoRoot: repo,
      origin: 'cli',
    });

    expect(report).toMatchObject({ status: 'busy', errors: ['po sync lost its lock to pid 99'] });
    expect(ensureLayerPackages).toHaveBeenCalledTimes(1);
    // The other holder's lock is left alone.
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toEqual(other);
  });

  it('runs exactly once more when a background run leaves a rerun marker', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const install = vi.fn(async () => {
      // A background sync arrives during the first pass only, after the catalogue changed.
      if (install.mock.calls.length === 1) {
        vi.mocked(packageCatalogHash).mockResolvedValue('next-catalogue');
        fs.writeFileSync(syncRerunPath(globalRoot), 'now');
      }
      return { installed: [], updated: [], unchecked: [] };
    });

    await expect(
      synchronize(['sync'], environment, repo, output(), { homeDirectory: home, deps: { install } }),
    ).resolves.toBe(0);
    expect(install).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(syncRerunPath(globalRoot))).toBe(false);
  });

  it('runs once more when a rerun marker lands between the last check and the release', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const lockPath = syncLockPath(globalRoot);
    let released = 0;
    const removeLock = async (target: string, options?: { force?: boolean }) => {
      if (target === lockPath && (released += 1) === 1) {
        // The background run arrives while the lock is still held, after the holder's last check.
        vi.mocked(packageCatalogHash).mockResolvedValue('next-catalogue');
        fs.writeFileSync(syncRerunPath(globalRoot), 'now');
      }
      await fsp.rm(target, options);
    };
    await expect(
      synchronize(['sync'], environment, repo, output(), { homeDirectory: home, deps: { removeLock } }),
    ).resolves.toBe(0);
    expect(ensureLayerPackages).toHaveBeenCalledTimes(2);
    expect(released).toBe(2);
    expect(fs.existsSync(syncRerunPath(globalRoot))).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('returns noop on a second run without the installer or the bundler', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    await expect(synchronize(['sync'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(0);
    vi.mocked(ensureLayerPackages).mockClear();
    vi.mocked(ensureGlobalWebBuild).mockClear();
    vi.mocked(ensureMcpAppBuild).mockClear();
    const sink = output();

    await expect(synchronize(['sync', '--json'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);

    expect(ensureLayerPackages).not.toHaveBeenCalled();
    expect(ensureGlobalWebBuild).not.toHaveBeenCalled();
    expect(ensureMcpAppBuild).not.toHaveBeenCalled();
    const report = (JSON.parse(sink.text().trimEnd().split('\n').at(-1) ?? '{}') as { report: unknown }).report;
    expect(report).toMatchObject({ status: 'noop', generation: 1, webKey: 'web-key', mcpKeys: ['mcp-key'] });
    expect(JSON.parse(fs.readFileSync(syncLastAttemptPath(globalRoot), 'utf8'))).toMatchObject({ status: 'noop' });

    // A missing artifact defeats the fast exit even when nothing else changed.
    fs.rmSync(path.join(globalRoot, 'build', 'web', 'web-key'), { recursive: true });
    await expect(synchronize(['sync'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(0);
    expect(ensureGlobalWebBuild).toHaveBeenCalledOnce();
  });

  it('writes the pointer only after the build folder exists, and a failed run leaves it byte for byte', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const pointerPath = syncPointerPath(globalRoot);
    vi.mocked(ensureGlobalWebBuild).mockImplementationOnce(async ({ poHome }) => {
      expect(fs.existsSync(pointerPath)).toBe(false);
      publish(poHome, 'web', 'web-key', 'build.json');
      return { status: 'built', build: { key: 'web-key', plugins: [] } as never };
    });

    await expect(synchronize(['sync'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(0);
    const written = fs.readFileSync(pointerPath);
    expect(JSON.parse(written.toString())).toMatchObject({ generation: 1, webKey: 'web-key', mcpKeys: ['mcp-key'] });

    // Something changed, then the web build fails: the pointer stays, the attempt records why.
    vi.mocked(packageCatalogHash).mockResolvedValue('next-catalogue');
    vi.mocked(ensureGlobalWebBuild).mockResolvedValueOnce({ status: 'failed', reason: 'vite exploded' });
    await expect(synchronize(['sync'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(1);
    expect(fs.readFileSync(pointerPath).equals(written)).toBe(true);
    expect(JSON.parse(fs.readFileSync(syncLastAttemptPath(globalRoot), 'utf8'))).toMatchObject({
      status: 'failed',
      errors: ['The global web build failed: vite exploded'],
    });

    // A build that reports a key without publishing its folder never reaches the pointer.
    vi.mocked(ensureGlobalWebBuild).mockResolvedValueOnce({
      status: 'built',
      build: { key: 'unpublished', plugins: [] } as never,
    });
    await expect(synchronize(['sync'], environment, repo, output(), { homeDirectory: home })).resolves.toBe(1);
    expect(fs.readFileSync(pointerPath).equals(written)).toBe(true);
  });

  it('prints one JSON line per progress event and a final report line', async () => {
    const { home, globalRoot, repo, admitted, environment } = fixture();
    const sink = output();

    await expect(synchronize(['sync', '--json'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);
    const lines = sink
      .text()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; report?: Record<string, unknown> });
    expect(lines[0]).toMatchObject({ type: 'line', label: 'roots' });
    expect(lines[1]).toEqual({ type: 'start', label: 'packages', message: 'checking configured packages for updates' });
    expect(lines.map((line) => line.type)).toContain('done');
    const last = lines.at(-1);
    expect(last?.type).toBe('report');
    expect(last?.report).toMatchObject({
      status: 'ok',
      webKey: 'web-key',
      mcpKeys: ['mcp-key'],
      generation: 1,
      catalogueHash: 'catalogue-hash',
      roots: [globalRoot, admitted, repo].map((root) => ({ root, status: 'ok', unsynced: [] })),
      errors: [],
    });
    expect(last?.report).toHaveProperty('finishedAt');
  });
});

describe('po sync local builds', () => {
  /** A fake compiler that fails on a fail file and logs each build and its PO_ variables. */
  function localPackages(base: string) {
    const bin = path.join(base, 'bin');
    const log = path.join(base, 'builds.log');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, 'tsc'),
      [
        '#!/bin/sh',
        `echo "$(pwd) $(env | grep -c '^PO_')" >> '${log}'`,
        'if [ -f fail ]; then echo "compile error" >&2; exit 2; fi',
        // A code generator that rewrites a file under src/ on every build.
        'if [ -f codegen ]; then sleep 0.05; echo "export const v = 1;" > src/generated.ts; fi',
        'mkdir -p dist && cp src/index.ts dist/index.js',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(base, 'pnpm-lock.yaml'), '');
    const make = (root: string, name: string, fail: boolean): string => {
      const directory = path.join(root, name);
      fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        JSON.stringify({ name, main: 'dist/index.js', scripts: { build: 'tsc' } }),
      );
      fs.writeFileSync(path.join(directory, 'src', 'index.ts'), 'export {};\n');
      if (fail) fs.writeFileSync(path.join(directory, 'fail'), '');
      fs.writeFileSync(
        path.join(root, '.po', 'presets.yaml'),
        `layers:\n  extra:\n    packages: ['./${name}']\ndefaultPreset: copilot\npreset:\n  copilot: [extra]\n`,
      );
      return directory;
    };
    const readLog = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
    return { bin, make, readLog };
  }

  function reloadFixture() {
    const { base, home, globalRoot, admitted, environment } = fixture();
    const { bin, make, readLog } = localPackages(base);
    const directory = make(admitted, 'plugin', false);
    const options = {
      homeDirectory: home,
      globalRoot,
      environment: { ...environment, PATH: `${bin}:/usr/bin:/bin` },
      origin: 'background' as const,
      skipArtifactBuilds: true,
    };
    const request = vi.fn(async () => {
      await runSyncService(options);
      return true;
    });
    const webIssue = vi.fn(async (): Promise<string | undefined> => undefined);
    const background = {
      request,
      idle: async () => undefined,
      syncing: false,
      markStartupChecked: vi.fn(),
      markPickedUp: () => undefined,
      pickedUp: false,
      live: false,
    };
    const prepare = createReloadPreparation({ ...options, background, webIssue });
    const roots = [globalRoot, admitted];
    const edit = (value: string) =>
      fs.writeFileSync(path.join(directory, 'src/index.ts'), `module.exports = () => '${value}';`);
    const load = createRequire(path.join(base, 'host.cjs'));
    const reload = async () => {
      await prepare(roots, vi.fn());
      const file = load.resolve(directory);
      delete load.cache[file];
      return (load(file) as () => string)();
    };
    return {
      globalRoot,
      admitted,
      directory,
      options,
      background,
      webIssue,
      request,
      readLog,
      roots,
      prepare,
      edit,
      reload,
    };
  }

  it('activates a source-only edit in one reload and does not sync again when current', async () => {
    const f = reloadFixture();
    await writeTrustedWorkspaces(f.globalRoot, [f.admitted]);
    f.edit('old');
    expect(await f.reload()).toBe('old');
    f.request.mockClear();
    f.edit('new plugin');
    expect(await f.reload()).toBe('new plugin');
    expect(await f.reload()).toBe('new plugin');
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.readLog()).toHaveLength(2);
    expect(f.webIssue).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(f.directory, 'fail'), '');
    f.edit('broken');
    await expect(f.reload()).rejects.toThrow('build failed');
    await expect(f.prepare([f.globalRoot], vi.fn())).resolves.toBeUndefined();
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it('does not grant trust and refuses unresolved selectors even on a current pointer', async () => {
    const f = reloadFixture();
    await expect(f.reload()).rejects.toThrow('workspace not trusted');
    expect(f.readLog()).toEqual([]);
    vi.mocked(rootCompositions).mockResolvedValue([
      { packageEntries: [], selections: [{ selector: 'missing-plugin', outcome: 'missing-optional' }] } as never,
    ]);
    await expect(f.prepare([f.globalRoot], vi.fn())).rejects.toThrow('missing-plugin');
  });

  it('shares one missing web rebuild and waits for pickup before verifying each target', async () => {
    const f = reloadFixture();
    const options = { ...f.options, skipArtifactBuilds: false, deferArtifacts: ['native', 'mcp-app'] as const };
    await runSyncService(options);
    let releasePickup!: () => void;
    const pickup = new Promise<void>((resolve) => {
      releasePickup = resolve;
    });
    const idle = vi.fn(() => pickup);
    const request = vi.fn(async () => true);
    const prepare = createReloadPreparation({
      ...options,
      background: {
        request,
        idle,
        syncing: false,
        markStartupChecked: vi.fn(),
        markPickedUp: () => undefined,
        pickedUp: false,
        live: false,
      },
      webIssue: f.webIssue,
    });
    f.webIssue.mockResolvedValue('web build missing');
    let live = true;
    const a = prepare([f.globalRoot], vi.fn());
    const b = prepare([f.globalRoot], () => {
      if (!live) throw new Error('session closed');
    });
    await vi.waitFor(() => expect(idle).toHaveBeenCalledOnce());
    live = false;
    f.webIssue.mockResolvedValue(undefined);
    releasePickup();
    await Promise.all([expect(a).resolves.toBeUndefined(), expect(b).rejects.toThrow('session closed')]);
    expect(request).toHaveBeenCalledOnce();
    f.webIssue.mockResolvedValue('web build missing');
    await expect(prepare([f.globalRoot], vi.fn())).rejects.toThrow('web build missing');
  });

  it('reports partial when one workspace build fails, with the other built and the reason listed', async () => {
    const { base, home, globalRoot, repo, admitted, environment } = fixture();
    const { bin, make, readLog } = localPackages(base);
    const a = make(repo, 'a', false);
    const b = make(admitted, 'b', true);
    await writeTrustedWorkspaces(globalRoot, [admitted]);

    const report = await runSyncService({
      homeDirectory: home,
      environment: { ...environment, PATH: `${bin}:/usr/bin:/bin`, PO_PROFILE: 'x', PO_DOMAINS: 'y' },
      globalRoot,
      repoRoot: repo,
      origin: 'cli',
    });

    expect(report.status).toBe('partial');
    expect(fs.existsSync(path.join(a, 'dist', 'index.js'))).toBe(true);
    expect(report.roots.find((root) => root.root === repo)).toMatchObject({ status: 'ok', unsynced: [] });
    expect(report.roots.find((root) => root.root === admitted)).toMatchObject({
      status: 'partial',
      unsynced: [{ selector: './b', reason: 'upm run build failed (exit 2)', stderr: ['compile error'] }],
    });
    expect(report.commands).toEqual(expect.arrayContaining([`upm run build (in ${a})`, `upm run build (in ${b})`]));
    // Each package built once, with every PO_ variable stripped.
    expect(readLog().sort()).toEqual([`${a} 0`, `${b} 0`].sort());
    // The web build still ran, and the pointer records the partial roots.
    expect(ensureGlobalWebBuild).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(syncPointerPath(globalRoot), 'utf8'))).toMatchObject({ generation: 1 });
  });

  it('runs no build when the stamp is unchanged since the last success', async () => {
    const { base, home, globalRoot, repo, environment } = fixture();
    const { bin, make, readLog } = localPackages(base);
    make(repo, 'a', false);
    const options = {
      homeDirectory: home,
      environment: { ...environment, PATH: `${bin}:/usr/bin:/bin` },
      globalRoot,
      repoRoot: repo,
      origin: 'cli' as const,
    };

    await expect(runSyncService(options)).resolves.toMatchObject({ status: 'ok' });
    expect(readLog()).toHaveLength(1);
    // Something else changed, so sync runs past the fast exit, but the package is unchanged.
    vi.mocked(packageCatalogHash).mockResolvedValue('next-catalogue');
    const second = await runSyncService(options);

    expect(second.status).toBe('ok');
    expect(second.commands).toEqual([]);
    expect(readLog()).toHaveLength(1);
  });

  it('reaches noop after a build that writes into src, and does not rebuild it', async () => {
    const { base, home, globalRoot, repo, environment } = fixture();
    const { bin, make, readLog } = localPackages(base);
    fs.writeFileSync(path.join(make(repo, 'a', false), 'codegen'), '');
    const options = {
      homeDirectory: home,
      environment: { ...environment, PATH: `${bin}:/usr/bin:/bin` },
      globalRoot,
      repoRoot: repo,
      origin: 'cli' as const,
    };

    await expect(runSyncService(options)).resolves.toMatchObject({ status: 'ok' });
    await expect(runSyncService(options)).resolves.toMatchObject({ status: 'noop' });
    // Something else changed: sync runs past the fast exit, and the package stays cached.
    vi.mocked(packageCatalogHash).mockResolvedValue('next-catalogue');
    await expect(runSyncService(options)).resolves.toMatchObject({ status: 'ok', commands: [] });
    expect(readLog()).toHaveLength(1);
  });

  it('retries an unchanged failed build only when a person runs sync', async () => {
    const { base, home, globalRoot, repo, environment } = fixture();
    const { bin, make, readLog } = localPackages(base);
    make(repo, 'b', true);
    const options = {
      homeDirectory: home,
      environment: { ...environment, PATH: `${bin}:/usr/bin:/bin` },
      globalRoot,
      repoRoot: repo,
    };

    await expect(runSyncService({ ...options, origin: 'cli' })).resolves.toMatchObject({ status: 'partial' });
    expect(readLog()).toHaveLength(1);
    // Nothing changed: a background run keeps the pointer and its reasons without rebuilding.
    const background = await runSyncService({ ...options, origin: 'background' });
    expect(background.status).toBe('noop');
    expect(background.roots.find((root) => root.root === repo)?.unsynced).toHaveLength(1);
    expect(readLog()).toHaveLength(1);
    // A manual run retries it.
    await expect(runSyncService({ ...options, origin: 'cli' })).resolves.toMatchObject({ status: 'partial' });
    expect(readLog()).toHaveLength(2);
  });
  it('marks a root that names two copies of one plugin as partial', async () => {
    const { home, globalRoot, repo, environment } = fixture();
    const copies = ['one', 'two'].map((name) => path.join(repo, name));
    for (const copy of copies) {
      fs.mkdirSync(copy, { recursive: true });
      fs.writeFileSync(path.join(copy, 'package.json'), '{}');
    }
    vi.mocked(rootCompositions).mockImplementation(async ({ root }) => [
      {
        packageEntries: root === repo ? copies.map((copy) => path.join(copy, 'package.json')) : [],
        selections: [],
      } as never,
    ]);
    vi.mocked(ensureGlobalWebBuild).mockImplementation(async ({ poHome }) => {
      publish(poHome, 'web', 'web-key', 'build.json');
      const plugins = await Promise.all(
        copies.map(async (packageDir) => ({
          pluginId: 'board',
          slot: await pluginSlot({ pluginId: 'board', packageDir, isHost: false }),
          packageDir,
          isHost: false,
        })),
      );
      return { status: 'built', build: { key: 'web-key', plugins } as never };
    });

    const report = await runSyncService({
      homeDirectory: home,
      environment,
      globalRoot,
      repoRoot: repo,
      origin: 'cli',
    });

    expect(report.status).toBe('partial');
    const root = report.roots.find((entry) => entry.root === repo);
    expect(root?.status).toBe('partial');
    expect(root?.unsynced).toEqual([
      { selector: 'board', reason: expect.stringContaining("two copies of plugin 'board'") as string },
    ]);
  });
});

describe('po sync --check', () => {
  it('is up to date when packages are installed and the build exists, and writes nothing', async () => {
    const { home, repo, environment } = fixture();
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);
    expect(sink.text()).toBe('po sync is up to date\n');
    expect(ensureLayerPackages).not.toHaveBeenCalled();
    expect(ensureGlobalWebBuild).not.toHaveBeenCalled();
  });

  it('keeps check results machine readable', async () => {
    const { home, repo, environment } = fixture();
    const sink = output();
    await synchronize(['sync', '--check', '--json'], environment, repo, sink, { homeDirectory: home });
    expect(JSON.parse(sink.text())).toMatchObject({ type: 'check', problems: [] });
  });

  it('reports missing packages and skips the build key until they are installed', async () => {
    const { home, repo, environment } = fixture();
    vi.mocked(missingLayerPackageSpecifiers).mockReturnValue(['@scope/extra']);
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(1);
    expect(sink.text()).toContain('configured package is not installed: @scope/extra');
    expect(readGlobalWebBuildStatus).not.toHaveBeenCalled();
  });

  it('reports a missing global web build', async () => {
    const { home, repo, environment } = fixture();
    vi.mocked(readGlobalWebBuildStatus).mockResolvedValue({ status: 'missing', key: 'next-key' });
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(1);
    expect(sink.text()).toContain('global web build next-key is missing');
  });

  it('leaves out a root whose configuration cannot be composed, and says so', async () => {
    const { home, repo, admitted, environment } = fixture();
    vi.mocked(rootCompositions).mockImplementation(async ({ root }) => {
      if (root === admitted) throw new Error('bad presets.yaml');
      return [];
    });
    vi.mocked(readGlobalWebBuildStatus).mockResolvedValue({ status: 'failed', reason: 'unreadable' });
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(1);
    expect(sink.text()).toContain('global web build cannot be resolved: unreadable');
    expect(sink.text()).toContain(`'${admitted}' is left out of the web build: bad presets.yaml`);
  });

  it('warns about a root left out of the web build without failing the check', async () => {
    const { home, repo, admitted, environment } = fixture();
    vi.mocked(rootCompositions).mockImplementation(async ({ root }) => {
      if (root === admitted) throw new Error('bad presets.yaml');
      return [];
    });
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);
    expect(sink.text()).toBe(
      `warning:  '${admitted}' is left out of the web build: bad presets.yaml\npo sync is up to date\n`,
    );
  });

  it('reports packages missing from the global configuration every session loads', async () => {
    const { home, repo, environment } = fixture();
    // The repository is checked first, then the global configuration.
    vi.mocked(missingLayerPackageSpecifiers).mockReturnValueOnce([]).mockReturnValueOnce(['@scope/global']);
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(1);
    expect(sink.text()).toContain('global package is not installed: @scope/global (run po sync --global)');
  });
});

describe('po sync --check local builds', () => {
  function local(root: string, name: string): string {
    const directory = path.join(root, name);
    fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({ name, main: 'dist/index.js', scripts: { build: 'tsc' } }),
    );
    fs.writeFileSync(path.join(directory, 'src', 'index.ts'), 'export {};\n');
    fs.writeFileSync(
      path.join(root, '.po', 'presets.yaml'),
      `layers:\n  extra:\n    packages: ['./${name}']\ndefaultPreset: copilot\npreset:\n  copilot: [extra]\n`,
    );
    return directory;
  }

  it('fails on a stale local build in another trusted root', async () => {
    const { home, globalRoot, repo, admitted, environment } = fixture();
    const directory = local(admitted, 'b');
    await writeTrustedWorkspaces(globalRoot, [admitted]);
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(1);
    expect(sink.text()).toContain(`local package is not built: ./b (${directory})`);
  });

  it('reports a local package of an untrusted root apart, without failing the check', async () => {
    const { home, globalRoot, repo, admitted, environment } = fixture();
    local(admitted, 'b');
    await writeTrustedWorkspaces(globalRoot, []);
    const sink = output();

    await expect(synchronize(['sync', '--check'], environment, repo, sink, { homeDirectory: home })).resolves.toBe(0);
    expect(sink.text()).toContain(`warning:  local package ./b in ${admitted}: not built: workspace not trusted`);
  });
});

describe('po doctor', () => {
  it('reports the same packages and web build readiness', async () => {
    const { repo, environment } = fixture();
    vi.mocked(readGlobalWebBuildStatus).mockResolvedValue({ status: 'missing', key: 'next-key' });

    const report = await collectDoctorReport(environment, repo);

    expect(report.sections).toEqual(
      expect.arrayContaining([
        { label: 'packages', problems: [] },
        { label: 'web build', problems: ['global web build next-key is missing'] },
      ]),
    );
  });
});
