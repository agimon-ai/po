import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { unsyncedSelectors } from '../../src/builders/cli/extensionAssembler';
import { rootCompositions } from '../../src/builders/cli/sessionComposition';
import {
  createBackgroundSync,
  createDeferredNativeBuildRequester,
  createKeyedPickup,
  createReloadPreparation,
  createSyncCheckpoints,
  describeSyncFailure,
  LOCAL_SOURCES_CHANGED_NOTICE,
  requestStartupSyncIfNeeded,
  SYNC_PARENT_PID_ENV,
  syncedBuildKeys,
  syncEnvironment,
} from '../../src/builders/server/backgroundSync';
import { packageCatalogHash } from '../../src/composition/layerPackageInstaller';
import {
  readSyncPointer,
  rootSelectionFingerprint,
  type SyncPointer,
  syncHostIdentity,
  syncPointerPath,
} from '../../src/composition/syncService';
import { installPoFixturePackages } from '../support/installPoFixturePackages.js';

const SOURCE = path.resolve(__dirname, '..', '..', 'src');
const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('describeSyncFailure', () => {
  const root = (selectors: string[], reason: string) => ({
    root: '/root',
    status: 'partial' as const,
    unsynced: selectors.map((selector) => ({ selector, reason })),
  });

  it('names the packages behind each reason once and counts the rest', () => {
    expect(
      describeSyncFailure({
        errors: ['web build failed'],
        roots: [
          root(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 'not built'),
          root(['a'], 'not built'),
          root(['z'], 'missing'),
        ],
      }),
    ).toBe('Last sync report: web build failed; a, b, c, d, e and 2 more: not built; z: missing');
  });

  it('says nothing without a report or a failure', () => {
    expect(describeSyncFailure(undefined)).toBeUndefined();
    expect(describeSyncFailure({ errors: [], roots: [root([], '')] })).toBeUndefined();
  });
});

function temporaryDirectory(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-background-sync-')));
  temporaryRoots.push(directory);
  return directory;
}

/** A child process stand-in the test exits by hand. */
class FakeChild extends EventEmitter {
  unref = vi.fn();
}

describe('explicit reload preparation', () => {
  function fixture() {
    const homeDirectory = temporaryDirectory();
    const globalRoot = globalPoConfigDirectory(homeDirectory, {}, cliHost.path);
    const checkNeeded = vi.fn(async () => ({ needed: true, reason: 'stale output' }));
    const background = {
      request: vi.fn(async (_reason: string, _artifacts?: readonly string[], _options?: { live?: boolean }) => true),
      idle: vi.fn(async (): Promise<void> => {}),
      syncing: false,
      markPickedUp: vi.fn(),
      markStartupChecked: vi.fn(),
      pickedUp: true,
      live: false,
    };
    return {
      homeDirectory,
      globalRoot,
      environment: { HOME: homeDirectory },
      background,
      checkNeeded,
      webIssue: vi.fn(),
    };
  }
  it('does no work for an invalid target and never starts disabled sync', async () => {
    const f = fixture();
    const prepare = createReloadPreparation({ ...f, environment: { ...f.environment, PO_AUTO_SYNC: '0' } });
    await expect(
      prepare([f.globalRoot], () => {
        throw new Error('invalid target');
      }),
    ).rejects.toThrow('invalid target');
    expect(f.checkNeeded).not.toHaveBeenCalled();
    await expect(prepare([f.globalRoot], vi.fn())).rejects.toThrow('automatic sync disabled: stale output');
    expect(f.background.request).not.toHaveBeenCalled();
  });
  it('joins an active sync before probing and makes at most one more attempt', async () => {
    const f = fixture();
    f.background.syncing = true;
    f.background.idle.mockImplementationOnce(async () => {
      expect(f.checkNeeded).not.toHaveBeenCalled();
      f.background.syncing = false;
    });
    await expect(createReloadPreparation(f)([f.globalRoot], vi.fn())).rejects.toThrow('stale output');
    expect(f.background.request).toHaveBeenCalledOnce();
    // An explicit reload runs live even after the first pickup.
    expect(f.background.request).toHaveBeenCalledWith('explicit package reload', undefined, { live: true });
    expect(f.background.idle).toHaveBeenCalledTimes(2);
    expect(f.checkNeeded).toHaveBeenCalledTimes(2);
  });
  it('reports pickup failure rather than applying after idle', async () => {
    const f = fixture();
    const background = { ...f.background, pickupFailure: 'pickup failed' };
    await expect(createReloadPreparation({ ...f, background })([f.globalRoot], vi.fn())).rejects.toThrow(
      'pickup failed',
    );
    expect(f.checkNeeded).toHaveBeenCalledOnce();
  });
  it('does not resume preparation after the pickup timeout', async () => {
    const f = fixture();
    f.background.syncing = true;
    let releasePending!: () => void;
    const pending = new Promise<void>((resolve) => {
      releasePending = resolve;
    });
    f.background.idle.mockReturnValue(pending);
    await expect(createReloadPreparation({ ...f, timeoutMs: 10 })([f.globalRoot], vi.fn())).rejects.toThrow(
      'timed out',
    );
    f.background.syncing = false;
    releasePending();
    await pending;
    expect(f.checkNeeded).not.toHaveBeenCalled();
    expect(f.background.request).not.toHaveBeenCalled();
  });
});

function fakeSpawner() {
  const children: FakeChild[] = [];
  const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => {
    const child = new FakeChild();
    children.push(child);
    return child as never;
  });
  return { spawn, children };
}

/** A CLI entry that exists, so the spawner does not refuse to start. */
function cliEntry(): string {
  const file = path.join(temporaryDirectory(), 'cli.mjs');
  fs.writeFileSync(file, '');
  return file;
}

describe('read-only hosts', () => {
  it.each(['builders/server/runtime.ts', 'cli/cliApp.ts'])('%s never installs or builds', (file) => {
    const source = fs.readFileSync(path.join(SOURCE, file), 'utf8');
    for (const builder of [
      'ensureGlobalWebBuild',
      'ensureLayerPackages',
      'ensureMcpAppBuild',
      'ensureGlobalNativeBuild',
    ])
      expect(source).not.toContain(builder);
  });
});

describe('background sync', () => {
  it('stages even the first job when a synced artifact is already served', async () => {
    const { spawn, children } = fakeSpawner();
    const beginPublication = vi.fn(() => vi.fn());
    const endStaged = vi.fn();
    const onExit = vi.fn();
    const background = createBackgroundSync({
      environment: { HOME: '/home/user' },
      onNotice: vi.fn(),
      onExit,
      beginPublication,
      beginStaged: () => endStaged,
      hasSyncedArtifact: () => true,
      spawn,
      cliEntry: cliEntry(),
    });

    expect(background.pickedUp).toBe(true);
    await background.request('server start');
    expect(background.live).toBe(false);
    children[0]!.emit('exit', 0);
    await background.idle();
    expect(onExit).toHaveBeenLastCalledWith(0, { staged: true, newlyWanted: [] });
    expect(endStaged).toHaveBeenCalledOnce();
    expect(beginPublication).not.toHaveBeenCalled();

    // An explicit reload still runs live.
    await background.request('explicit package reload', undefined, { live: true });
    expect(background.live).toBe(true);
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(beginPublication).toHaveBeenCalledOnce();
  });

  it('waits for the first job when no synced artifact exists', async () => {
    const { spawn, children } = fakeSpawner();
    const beginPublication = vi.fn(() => vi.fn());
    const background = createBackgroundSync({
      environment: { HOME: '/home/user' },
      onNotice: vi.fn(),
      beginPublication,
      hasSyncedArtifact: () => false,
      spawn,
      cliEntry: cliEntry(),
    });

    expect(background.pickedUp).toBe(false);
    await background.request('server start');
    expect(background.live).toBe(true);
    expect(beginPublication).toHaveBeenCalledOnce();
    children[0]!.emit('exit', 0);
    await background.idle();
    expect(background.pickedUp).toBe(true);
  });
  it('runs one job with the parent pid and merges triggers that arrive meanwhile into one rerun', async () => {
    const { spawn, children } = fakeSpawner();
    const onExit = vi.fn();
    const endPublication = vi.fn();
    const beginPublication = vi.fn(() => endPublication);
    const background = createBackgroundSync({
      environment: { HOME: '/home/user', PO_ROOT: '/somewhere' },
      onNotice: vi.fn(),
      onExit,
      beginPublication,
      spawn,
      cliEntry: cliEntry(),
      parentPid: 4242,
    });

    expect(await background.request('server start')).toBe(true);
    expect(await background.request('admission')).toBe(true);
    expect(await background.request('native client', ['native'])).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [, args, options] = spawn.mock.calls[0]!;
    // Native and MCP app builds wait until something asks for them.
    expect(args.slice(-5)).toEqual(['sync', '--json', '--global', '--defer-native', '--defer-mcp-app']);
    expect(options).toMatchObject({ env: { HOME: '/home/user', [SYNC_PARENT_PID_ENV]: '4242' } });
    expect((options as { env: NodeJS.ProcessEnv }).env).not.toHaveProperty('PO_ROOT');

    children[0]!.emit('exit', 0);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    // The rerun builds what the merged request asked for.
    expect(spawn.mock.calls[1]![1].slice(-4)).toEqual(['sync', '--json', '--global', '--defer-mcp-app']);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenLastCalledWith(0, { staged: false, newlyWanted: [] });
    // The barrier belongs to the first job only; the rerun after the first pickup is staged.
    expect(beginPublication).toHaveBeenCalledOnce();
    expect(endPublication).toHaveBeenCalledOnce();
    expect(background.pickedUp).toBe(true);
    expect(background.live).toBe(false);
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(onExit).toHaveBeenCalledTimes(2);
    expect(onExit).toHaveBeenLastCalledWith(0, { staged: true, newlyWanted: ['native'] });
    expect(beginPublication).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(background.syncing).toBe(false);
  });

  it('keeps the first successful pickup live after a skipped startup check', async () => {
    const { spawn, children } = fakeSpawner();
    const onExit = vi.fn();
    const background = createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      onExit,
      spawn,
      cliEntry: cliEntry(),
    });
    background.markStartupChecked();
    expect(background.pickedUp).toBe(true);
    for (const [index, code] of [3, 0, 0].entries()) {
      await background.request('admission');
      expect(background.live).toBe(index < 2);
      children[index]!.emit('exit', code);
      await background.idle();
      expect(onExit).toHaveBeenLastCalledWith(code, { staged: index === 2, newlyWanted: [] });
    }
  });

  it('stages every job after the first pickup and holds only the staged hook for them', async () => {
    const { spawn, children } = fakeSpawner();
    const onExit = vi.fn();
    const endPublication = vi.fn();
    const beginPublication = vi.fn(() => endPublication);
    const endStaged = vi.fn();
    const beginStaged = vi.fn(() => endStaged);
    const background = createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      onExit,
      beginPublication,
      beginStaged,
      spawn,
      cliEntry: cliEntry(),
    });

    await background.request('server start');
    expect(background.live).toBe(true);
    children[0]!.emit('exit', 0);
    await background.idle();
    expect(onExit).toHaveBeenLastCalledWith(0, { staged: false, newlyWanted: [] });

    await background.request('admission');
    expect(background.live).toBe(false);
    expect(beginStaged).toHaveBeenCalledOnce();
    expect(endStaged).not.toHaveBeenCalled();
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(onExit).toHaveBeenLastCalledWith(0, { staged: true, newlyWanted: [] });
    expect(endStaged).toHaveBeenCalledOnce();
    expect(beginPublication).toHaveBeenCalledOnce();
    expect(endPublication).toHaveBeenCalledOnce();
  });

  it('keeps jobs live until one succeeds and its pickup does not throw', async () => {
    const { spawn, children } = fakeSpawner();
    const beginPublication = vi.fn(() => vi.fn());
    let failPickup = true;
    const recordTiming = vi.fn(async () => undefined);
    const background = createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      beginPublication,
      recordTiming,
      onExit: () => {
        if (failPickup) throw new Error('pickup broke');
      },
      spawn,
      cliEntry: cliEntry(),
    });

    await background.request('server start');
    children[0]!.emit('exit', 3);
    await background.idle();
    expect(background.pickedUp).toBe(false);
    expect(recordTiming).toHaveBeenCalledWith({
      staged: false,
      success: false,
      childMs: expect.any(Number),
      onExitMs: expect.any(Number),
    });

    await background.request('admission');
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(background.pickupFailure).toContain('pickup broke');
    expect(background.pickedUp).toBe(false);

    failPickup = false;
    await background.request('session open');
    children[2]!.emit('exit', 0);
    await background.idle();
    expect(background.pickedUp).toBe(true);
    expect(beginPublication).toHaveBeenCalledTimes(3);

    await background.request('later');
    expect(beginPublication).toHaveBeenCalledTimes(3);
    children[3]!.emit('exit', 0);
    await background.idle();
  });

  it('runs a live request merged into a staged job as a live rerun that takes the barrier', async () => {
    const { spawn, children } = fakeSpawner();
    const onExit = vi.fn();
    const beginPublication = vi.fn(() => vi.fn());
    const background = createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      onExit,
      beginPublication,
      spawn,
      cliEntry: cliEntry(),
    });
    background.markPickedUp();

    await background.request('admission');
    expect(background.live).toBe(false);
    expect(await background.request('explicit package reload', undefined, { live: true })).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    children[0]!.emit('exit', 0);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(onExit).toHaveBeenNthCalledWith(1, 0, { staged: true, newlyWanted: [] });
    expect(background.live).toBe(true);
    expect(beginPublication).toHaveBeenCalledOnce();
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(onExit).toHaveBeenNthCalledWith(2, 0, { staged: false, newlyWanted: [] });
  });

  it('reports a newly wanted artifact once, and again only after a failed job', async () => {
    const { spawn, children } = fakeSpawner();
    const onExit = vi.fn();
    const background = createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      onExit,
      spawn,
      cliEntry: cliEntry(),
    });
    background.markPickedUp();

    await background.request('native client', ['native']);
    children[0]!.emit('exit', 3);
    await background.idle();
    expect(onExit).toHaveBeenLastCalledWith(3, { staged: true, newlyWanted: ['native'] });

    await background.request('native client', ['native']);
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(onExit).toHaveBeenLastCalledWith(0, { staged: true, newlyWanted: ['native'] });

    await background.request('admission');
    children[2]!.emit('exit', 0);
    await background.idle();
    expect(onExit).toHaveBeenLastCalledWith(0, { staged: true, newlyWanted: [] });
  });

  it('announces each job, its queued rerun, its finish and its pickup when asked', async () => {
    const { spawn, children } = fakeSpawner();
    const notices: string[] = [];
    let releasePickup: () => void = () => undefined;
    const pickup = new Promise<void>((resolve) => {
      releasePickup = resolve;
    });
    const background = createBackgroundSync({
      environment: {},
      onNotice: (message) => notices.push(message),
      announce: true,
      onExit: () => pickup,
      spawn,
      cliEntry: cliEntry(),
    });

    await background.request('server start');
    await background.request('admission');
    await background.request('native client', ['native']);
    expect(notices).toEqual([
      'Background sync started (server start). Session wakes wait until it is picked up.',
      'Background sync will run again after the current pass (admission).',
    ]);

    children[0]!.emit('exit', 0);
    expect(notices[2]).toMatch(/^Background sync finished in \d+\.\ds; picking up the new builds\.$/);
    releasePickup();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(notices[3]).toMatch(/^Background sync picked up \(\d+\.\ds in total\)\.$/);
    // The rerun after the first pickup stages its builds.
    expect(notices[4]).toBe(
      'Background sync started (admission; native client). It stages new builds and leaves live sessions alone.',
    );

    children[1]!.emit('exit', 3);
    await background.idle();
    expect(notices[5]).toMatch(/^Background sync exited with code 3 after \d+\.\ds\.$/);
    expect(notices).toHaveLength(6);

    await background.request('admission');
    children[2]!.emit('exit', 0);
    await background.idle();
    expect(notices[7]).toMatch(/^Background sync staged new builds in \d+\.\ds; reload to apply them\.$/);
    expect(notices).toHaveLength(8);
  });

  it('stays quiet about routine jobs unless asked to announce them', async () => {
    const { spawn, children } = fakeSpawner();
    const onNotice = vi.fn();
    const background = createBackgroundSync({ environment: {}, onNotice, spawn, cliEntry: cliEntry() });
    await background.request('server start');
    children[0]!.emit('exit', 0);
    await background.idle();
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('runs the child on the host binary and keeps ELECTRON_RUN_AS_NODE from an Electron parent', async () => {
    const { spawn } = fakeSpawner();
    const entry = cliEntry();
    await createBackgroundSync({
      environment: { ELECTRON_RUN_AS_NODE: '1', HOME: '/home/user' },
      onNotice: vi.fn(),
      spawn,
      cliEntry: entry,
    }).request('desktop start');
    const [command, args, options] = spawn.mock.calls[0]!;
    expect(command).toBe(process.execPath);
    expect(args).toEqual([
      ...process.execArgv,
      entry,
      'sync',
      '--json',
      '--global',
      '--defer-native',
      '--defer-mcp-app',
    ]);
    expect((options as { env: NodeJS.ProcessEnv }).env.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('syncs from a given repository without --global, so sync registers it', async () => {
    const { spawn } = fakeSpawner();
    const entry = cliEntry();
    await createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      spawn,
      cliEntry: entry,
      repoRoot: '/repo',
    }).request('terminal app');
    const [, args, options] = spawn.mock.calls[0]!;
    expect(args).toEqual([...process.execArgv, entry, 'sync', '--json', '--defer-native', '--defer-mcp-app']);
    expect(options).toMatchObject({ cwd: '/repo' });
  });

  it('passes --skip-artifact-builds to the child when asked', async () => {
    const { spawn } = fakeSpawner();
    const entry = cliEntry();
    await createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      spawn,
      cliEntry: entry,
      skipArtifactBuilds: true,
    }).request('contained server start');
    const [, args] = spawn.mock.calls[0]!;
    expect(args).toEqual([
      ...process.execArgv,
      entry,
      'sync',
      '--json',
      '--global',
      '--skip-artifact-builds',
      '--defer-native',
      '--defer-mcp-app',
    ]);
  });

  it('starts nothing with PO_AUTO_SYNC=0 or inside a sync child', async () => {
    const { spawn } = fakeSpawner();
    for (const environment of [{ PO_AUTO_SYNC: '0' }, { [SYNC_PARENT_PID_ENV]: '99' }])
      expect(
        await createBackgroundSync({ environment, onNotice: vi.fn(), spawn, cliEntry: cliEntry() }).request('start'),
      ).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('detaches and unreferences the child for a host that exits first', async () => {
    const { spawn, children } = fakeSpawner();
    await createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      spawn,
      cliEntry: cliEntry(),
      detached: true,
    }).request('terminal app');
    expect(spawn.mock.calls[0]![2]).toMatchObject({ detached: true });
    expect(children[0]!.unref).toHaveBeenCalled();
  });

  it('republishes once when a child exits with a changed pointer and does nothing when it is unchanged', async () => {
    const globalRoot = temporaryDirectory();
    const writePointer = (webKey: string) => {
      fs.mkdirSync(path.dirname(syncPointerPath(globalRoot)), { recursive: true });
      fs.writeFileSync(
        syncPointerPath(globalRoot),
        JSON.stringify({
          generation: 1,
          signature: 's',
          catalogueHash: 'c',
          webKey,
          nativeKey: null,
          mcpKeys: [],
          roots: [],
          commands: [],
        }),
      );
    };
    const publish = vi.fn();
    const pickUp = createKeyedPickup((key) => ({ key }), publish);
    const { spawn, children } = fakeSpawner();
    const background = createBackgroundSync({
      environment: {},
      onNotice: vi.fn(),
      onExit: async () => {
        await pickUp((await readSyncPointer(globalRoot))?.webKey);
      },
      spawn,
      cliEntry: cliEntry(),
    });

    await background.request('first');
    writePointer('web-a');
    children[0]!.emit('exit', 0);
    await background.idle();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith({ key: 'web-a' }, 'web-a');

    await background.request('second');
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe('sync checkpoints', () => {
  /** A home and a workspace whose layer names a local package that is not built yet. */
  function unbuiltWorkspace() {
    const base = temporaryDirectory();
    const home = path.join(base, 'home');
    const globalRoot = globalPoConfigDirectory(home, {}, cliHost.path);
    fs.mkdirSync(globalRoot, { recursive: true });
    const workspace = path.join(base, 'workspace');
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.po'), { recursive: true });
    installPoFixturePackages(home);
    installPoFixturePackages(workspace);
    fs.writeFileSync(
      path.join(workspace, '.po', 'presets.yaml'),
      'layers:\n  local:\n    packages: [./extension]\ndefaultPreset: copilot\npreset:\n  copilot: [local]\n',
    );
    const extension = path.join(workspace, 'extension');
    fs.mkdirSync(extension, { recursive: true });
    fs.writeFileSync(
      path.join(extension, 'package.json'),
      JSON.stringify({
        name: '@local/extension',
        exports: { './extensions/server': './dist/extensions/server.mjs' },
        poServer: { entry: './src/server.ts', dist: './dist/extensions/server.mjs', scopes: ['workspace'] },
      }),
    );
    return { home, globalRoot, workspace, environment: { HOME: home, PO_HOME: globalRoot } as NodeJS.ProcessEnv };
  }

  it('shares concurrent requests for one stale root and retries rejected admission', async () => {
    const { home, globalRoot, workspace, environment } = unbuiltWorkspace();
    const background = createBackgroundSync({ environment, onNotice: vi.fn(), spawn: fakeSpawner().spawn });
    const request = vi.spyOn(background, 'request').mockResolvedValue(true).mockResolvedValueOnce(false);
    const checkpoints = createSyncCheckpoints({
      globalRoot,
      homeDirectory: home,
      environment,
      background,
      onNotice: vi.fn(),
    });
    const check = { root: workspace, label: 'workspace', unsynced: [] };
    await Promise.all([checkpoints.check(check), checkpoints.check(check)]);
    expect(request).toHaveBeenCalledTimes(1);
    await checkpoints.check(check);
    await checkpoints.check(check);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('admits a workspace with an unbuilt local package, warns once and requests exactly one job', async () => {
    const { home, globalRoot, workspace, environment } = unbuiltWorkspace();
    await expect(rootCompositions({ root: workspace, homeDirectory: home, environment })).rejects.toThrow(
      'must export its built poServer dist',
    );
    const compositions = await rootCompositions({
      root: workspace,
      homeDirectory: home,
      environment,
      tolerateUnsynced: true,
    });
    const unsynced = unsyncedSelectors(compositions);
    expect(unsynced).toContain('./extension');

    const { spawn } = fakeSpawner();
    const notices: string[] = [];
    const background = createBackgroundSync({ environment, onNotice: vi.fn(), spawn, cliEntry: cliEntry() });
    const checkpoints = createSyncCheckpoints({
      globalRoot,
      homeDirectory: home,
      environment,
      background,
      onNotice: (message) => notices.push(message),
    });
    const check = { root: workspace, label: "Workspace 'workspace'", unsynced };

    const status = await checkpoints.check(check);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(status.syncing).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Workspace 'workspace' opened without");
    expect(notices[0]).toContain('./extension');
    expect(notices[0]).toContain('when sync finishes');

    // The same state at the next checkpoint neither starts another job nor repeats the warning.
    await checkpoints.check(check);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(1);
  });

  it('requests one job per missing artifact until the pointer moves', async () => {
    const { home, globalRoot, environment } = unbuiltWorkspace();
    const { spawn, children } = fakeSpawner();
    const background = createBackgroundSync({ environment, onNotice: vi.fn(), spawn, cliEntry: cliEntry() });
    const checkpoints = createSyncCheckpoints({
      globalRoot,
      homeDirectory: home,
      environment,
      background,
      onNotice: vi.fn(),
    });
    const writePointer = (generation: number) => {
      fs.mkdirSync(path.dirname(syncPointerPath(globalRoot)), { recursive: true });
      fs.writeFileSync(
        syncPointerPath(globalRoot),
        JSON.stringify({ generation, signature: 's', catalogueHash: 'c', webKey: null, mcpKeys: [], roots: [] }),
      );
    };
    writePointer(1);

    // Every session open whose MCP app build is missing reaches this; only the first starts a job.
    const requests = await Promise.all(
      Array.from({ length: 100 }, () => checkpoints.requestMissing('mcp-app:a', 'missing')),
    );
    expect(requests.filter(Boolean)).toHaveLength(1);
    children[0]!.emit('exit', 1);
    await background.idle();
    expect(await checkpoints.requestMissing('mcp-app:a', 'missing')).toBe(false);
    expect(await checkpoints.requestMissing('mcp-app:a', 'missing')).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);

    // A different missing build, or a sync that moved the pointer, asks again once.
    expect(await checkpoints.requestMissing('mcp-app:b', 'missing')).toBe(true);
    children[1]!.emit('exit', 0);
    await background.idle();
    writePointer(2);
    expect(await checkpoints.requestMissing('mcp-app:a', 'missing')).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('resyncs and warns once per takeover by another Po install and settles on its own pointer', async () => {
    const { home, globalRoot, environment } = unbuiltWorkspace();
    const { spawn, children } = fakeSpawner();
    const notices: string[] = [];
    /** What host A's server decides each time its sync child exits and it reads the pointer. */
    const pickedUp: boolean[] = [];
    const background = createBackgroundSync({
      environment,
      onNotice: vi.fn(),
      onExit: async () => {
        pickedUp.push(await checkpoints.ownsPointer(await readSyncPointer(globalRoot)));
      },
      spawn,
      cliEntry: cliEntry(),
    });
    const checkpoints = createSyncCheckpoints({
      globalRoot,
      homeDirectory: home,
      environment,
      background,
      onNotice: (message) => notices.push(message),
    });
    const hostA = await syncHostIdentity(globalRoot, syncEnvironment(environment));
    const hostB = 'po@0.0.1+po-web@0.0.1';
    // Both installs sync the same catalogue and selection; only the writer differs.
    const catalogueHash = await packageCatalogHash(environment);
    const fingerprints = {
      [globalRoot]: await rootSelectionFingerprint(globalRoot, home, syncEnvironment(environment)),
    };
    let generation = 0;
    const sync = (host: string) => {
      generation += 1;
      fs.mkdirSync(path.dirname(syncPointerPath(globalRoot)), { recursive: true });
      fs.writeFileSync(
        syncPointerPath(globalRoot),
        JSON.stringify({
          generation,
          signature: 's',
          catalogueHash,
          fingerprints,
          webKey: 'w',
          mcpKeys: [],
          roots: [],
          host,
        }),
      );
    };
    const checkpoint = async () => {
      const owned = await checkpoints.ownsPointer(await readSyncPointer(globalRoot));
      await checkpoints.check({ root: globalRoot, label: 'The global scope', unsynced: [] });
      return owned;
    };
    const takeoverNotice = `Po install (${hostB}) replaced the shared packages; resyncing with this install (${hostA})`;

    // Host A syncs: its own pointer starts nothing and warns about nothing.
    sync(hostA);
    expect(await checkpoint()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(0);
    expect(notices).toHaveLength(0);

    // Host B syncs: A refuses it, resyncs once and warns once, however many checkpoints see it.
    sync(hostB);
    expect(await checkpoint()).toBe(false);
    expect(await checkpoint()).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(takeoverNotice);
    expect(notices[0]).toContain('Use one Po install');
    expect(notices[0]).not.toContain('po sync');

    // A's resync writes A's pointer, which A's server publishes without starting another sync.
    sync(hostA);
    children[0]!.emit('exit', 0);
    await background.idle();
    expect(pickedUp).toEqual([true]);
    expect(await checkpoint()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);

    // Host B syncs again: a new takeover, so a second resync and a second warning.
    sync(hostB);
    expect(await checkpoint()).toBe(false);
    expect(await checkpoint()).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain(takeoverNotice);

    // A reacts again and settles on its own pointer.
    sync(hostA);
    children[1]!.emit('exit', 0);
    await background.idle();
    expect(pickedUp).toEqual([true, true]);
    expect(await checkpoint()).toBe(true);
    expect(await checkpoint()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(notices).toHaveLength(2);
    expect(background.syncing).toBe(false);

    // A pointer from before host identities existed is refused too.
    expect(await checkpoints.ownsPointer({ ...(await readSyncPointer(globalRoot))!, host: undefined })).toBe(false);
  });

  it("asks for po sync from this install when it cannot resync another install's takeover", async () => {
    const { home, globalRoot, environment } = unbuiltWorkspace();
    const { spawn } = fakeSpawner();
    const notices: string[] = [];
    const offEnvironment = { ...environment, PO_AUTO_SYNC: '0' };
    const checkpoints = createSyncCheckpoints({
      globalRoot,
      homeDirectory: home,
      environment: offEnvironment,
      background: createBackgroundSync({ environment: offEnvironment, onNotice: vi.fn(), spawn, cliEntry: cliEntry() }),
      onNotice: (message) => notices.push(message),
    });
    fs.mkdirSync(path.dirname(syncPointerPath(globalRoot)), { recursive: true });
    fs.writeFileSync(
      syncPointerPath(globalRoot),
      JSON.stringify({
        generation: 1,
        signature: 's',
        catalogueHash: 'c',
        webKey: 'w',
        mcpKeys: [],
        roots: [],
        host: 'b',
      }),
    );
    expect(await checkpoints.ownsPointer(await readSyncPointer(globalRoot))).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'Another Po install (b) replaced the shared packages; run po sync from this install to resync. Use one Po install so they stop replacing each other.',
    ]);
  });

  it("publishes only this install's own build under a refused pointer, never the newest one", async () => {
    const pointer: SyncPointer = {
      generation: 1,
      signature: 's',
      catalogueHash: 'c',
      webKey: 'foreign-web',
      nativeKey: 'foreign-native',
      mcpKeys: [],
      roots: [],
      commands: [],
      host: 'po@0.0.1+po-web@0.0.1',
    };
    const newestWebKey = vi.fn().mockResolvedValue('foreign-web');
    const refused = { pointer, ownsPointer: false, newestWebKey };
    const nothingPublished = { web: false, native: false };

    // Its own build is not there yet: nothing new is published while its own sync runs.
    expect(await syncedBuildKeys({ ...refused, published: nothingPublished, ownKeys: async () => ({}) })).toEqual({
      webKey: undefined,
      nativeKey: undefined,
    });
    expect(newestWebKey).not.toHaveBeenCalled();

    // Its own build exists: that one, for each kind not published yet.
    const ownKeys = async () => ({ webKey: 'own-web', nativeKey: 'own-native' });
    expect(await syncedBuildKeys({ ...refused, published: nothingPublished, ownKeys })).toEqual({
      webKey: 'own-web',
      nativeKey: 'own-native',
    });
    expect(await syncedBuildKeys({ ...refused, published: { web: true, native: false }, ownKeys })).toEqual({
      webKey: undefined,
      nativeKey: 'own-native',
    });

    // Its own pointer names the keys; before any pointer, the newest web build is the fallback.
    expect(await syncedBuildKeys({ ...refused, ownsPointer: true, published: nothingPublished, ownKeys })).toEqual({
      webKey: 'foreign-web',
      nativeKey: 'foreign-native',
    });
    expect(
      await syncedBuildKeys({ ...refused, pointer: undefined, published: nothingPublished, ownKeys: async () => ({}) }),
    ).toEqual({ webKey: 'foreign-web', nativeKey: undefined });
  });

  it('reports why the last attempt could not prepare a package once sync is done', async () => {
    const { home, globalRoot, workspace, environment } = unbuiltWorkspace();
    fs.mkdirSync(path.join(globalRoot, 'build'), { recursive: true });
    fs.writeFileSync(
      path.join(globalRoot, 'build', 'last-attempt.json'),
      JSON.stringify({
        status: 'partial',
        roots: [
          { root: workspace, status: 'partial', unsynced: [{ selector: './extension', reason: 'no build script' }] },
        ],
      }),
    );
    const notices: string[] = [];
    const checkpoints = createSyncCheckpoints({
      globalRoot,
      homeDirectory: home,
      environment,
      background: createBackgroundSync({ environment: { PO_AUTO_SYNC: '0' }, onNotice: vi.fn() }),
      onNotice: (message) => notices.push(message),
    });

    const status = await checkpoints.check({
      root: workspace,
      label: "Workspace 'workspace'",
      unsynced: ['./extension'],
    });
    expect(status).toEqual({ syncing: false, reasons: ['Sync could not prepare ./extension: no build script.'] });
    expect(notices).toEqual(['Sync could not prepare ./extension: no build script.']);
  });
});

describe('createDeferredNativeBuildRequester', () => {
  it('coalesces while in flight, respects cooldown, and retries after sync exits when still unpublished', async () => {
    let clock = 1_000;
    let published = false;
    let syncing = false;
    const request = vi.fn(async () => {
      syncing = true;
      return true;
    });
    const requester = createDeferredNativeBuildRequester({
      background: {
        request,
        get syncing() {
          return syncing;
        },
      },
      hasNativePublication: () => published,
      cooldownMs: 15_000,
      now: () => clock,
    });

    expect(await requester.request()).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenLastCalledWith('a native client connected', ['native']);

    // Coalesced while in flight even after cooldown elapses.
    clock += 20_000;
    expect(await requester.request()).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);

    // Sync exits without publishing (e.g. failed); retry is allowed after cooldown.
    syncing = false;
    requester.onExit();
    expect(await requester.request()).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);

    // Immediate exit (e.g. PO_AUTO_SYNC=0) is still rate-limited by cooldown.
    syncing = false;
    requester.onExit();
    clock += 5_000;
    expect(await requester.request()).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);

    // Once published, no further native build is requested.
    published = true;
    clock += 20_000;
    expect(await requester.request()).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('requests a native build when a carried-over native publication is still deferred', async () => {
    let clock = 1_000;
    let deferred = true;
    let syncing = false;
    const request = vi.fn(async () => {
      syncing = true;
      return true;
    });
    const requester = createDeferredNativeBuildRequester({
      background: {
        request,
        get syncing() {
          return syncing;
        },
      },
      hasNativePublication: () => true,
      isNativeDeferred: () => deferred,
      cooldownMs: 15_000,
      now: () => clock,
    });

    // Even with a carried-over publication serving, a deferred native build must be rebuilt.
    expect(await requester.request()).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenLastCalledWith('a native client connected', ['native']);

    // Once the non-deferred sync finishes and clears deferred, no further build is requested.
    syncing = false;
    deferred = false;
    requester.onExit();
    clock += 20_000;
    expect(await requester.request()).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('requestStartupSyncIfNeeded', () => {
  it('starts no sync when only local package sources changed, and marks the startup check done', async () => {
    for (const changed of [['local package builds'], ['local package builds', 'web build status']]) {
      const request = vi.fn(async () => true);
      const markStartupChecked = vi.fn();
      const notices: string[] = [];
      const decisions: { needed: boolean; reason: string }[] = [];
      expect(
        await requestStartupSyncIfNeeded({
          homeDirectory: '/home',
          globalRoot: '/home/.po',
          environment: {},
          background: { syncing: false, request, markStartupChecked },
          onNotice: (message) => notices.push(message),
          onDecision: (decision) => decisions.push(decision),
          checkNeeded: async () => ({ needed: true, reason: 'local package builds changed', changed }),
        }),
      ).toBe(false);
      expect(request).not.toHaveBeenCalled();
      expect(markStartupChecked).toHaveBeenCalledOnce();
      expect(notices).toEqual([LOCAL_SOURCES_CHANGED_NOTICE]);
      expect(decisions).toHaveLength(1);
    }
  });

  it('syncs when the selection changed along with local sources', async () => {
    const request = vi.fn(async () => true);
    const markStartupChecked = vi.fn();
    const onNotice = vi.fn();
    expect(
      await requestStartupSyncIfNeeded({
        homeDirectory: '/home',
        globalRoot: '/home/.po',
        environment: {},
        background: { syncing: false, request, markStartupChecked },
        onNotice,
        checkNeeded: async () => ({
          needed: true,
          reason: 'package selection changed',
          changed: ['package selection', 'local package builds'],
        }),
      }),
    ).toBe(true);
    expect(request).toHaveBeenCalledWith('server start');
    expect(markStartupChecked).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('marks the startup check done when nothing needs syncing', async () => {
    const markStartupChecked = vi.fn();
    expect(
      await requestStartupSyncIfNeeded({
        homeDirectory: '/home',
        globalRoot: '/home/.po',
        environment: {},
        background: { syncing: false, request: vi.fn(async () => true), markStartupChecked },
        checkNeeded: async () => ({ needed: false, reason: 'current at generation 2' }),
      }),
    ).toBe(false);
    expect(markStartupChecked).toHaveBeenCalledOnce();
  });
  it('skips spawning when auto-sync is off or the read-only probe reports current state', async () => {
    const request = vi.fn(async () => true);
    const checkNeeded = vi.fn(async (_options: { environment?: Record<string, string | undefined> }) => ({
      needed: false,
      reason: 'current at generation 2',
    }));
    const decisions: { needed: boolean; reason: string }[] = [];

    expect(
      await requestStartupSyncIfNeeded({
        globalRoot: '/tmp/po',
        homeDirectory: '/tmp',
        environment: { PO_AUTO_SYNC: '0' },
        background: { request, syncing: false },
        onDecision: (decision) => decisions.push(decision),
        checkNeeded,
      }),
    ).toBe(false);
    expect(checkNeeded).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();

    expect(
      await requestStartupSyncIfNeeded({
        globalRoot: '/tmp/po',
        homeDirectory: '/tmp',
        environment: { PO_ROOT: '/tmp/repo', PO_PRESET: 'dev' },
        background: { request, syncing: false },
        onDecision: (decision) => decisions.push(decision),
        checkNeeded,
      }),
    ).toBe(false);
    expect(checkNeeded).toHaveBeenCalledWith(
      expect.objectContaining({
        globalRoot: '/tmp/po',
        homeDirectory: '/tmp',
        origin: 'background',
        deferArtifacts: ['native', 'mcp-app'],
      }),
    );
    const passedEnv = checkNeeded.mock.calls[0]?.[0]?.environment;
    expect(passedEnv?.PO_ROOT).toBeUndefined();
    expect(passedEnv?.PO_PRESET).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(decisions.at(-1)).toEqual({ needed: false, reason: 'current at generation 2' });
  });

  it('fails open on probe error and respects cancellation or concurrent sync started mid-probe', async () => {
    const request = vi.fn(async () => true);
    const decisions: { needed: boolean; reason: string }[] = [];

    expect(
      await requestStartupSyncIfNeeded({
        globalRoot: '/tmp/po',
        homeDirectory: '/tmp',
        environment: {},
        background: { request, syncing: false },
        skipArtifactBuilds: true,
        onDecision: (decision) => decisions.push(decision),
        checkNeeded: async () => {
          throw new Error('boom');
        },
      }),
    ).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('server start');
    expect(decisions[0]).toEqual({ needed: true, reason: 'probe failed: boom' });

    // Cancelled while the probe runs: never spawns.
    request.mockClear();
    let cancelled = false;
    expect(
      await requestStartupSyncIfNeeded({
        globalRoot: '/tmp/po',
        homeDirectory: '/tmp',
        environment: {},
        background: { request, syncing: false },
        isCancelled: () => cancelled,
        checkNeeded: async () => {
          cancelled = true;
          return { needed: true, reason: 'stale' };
        },
      }),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();

    // Another checkpoint starts a sync while the probe runs: never queues a duplicate rerun.
    let syncing = false;
    expect(
      await requestStartupSyncIfNeeded({
        globalRoot: '/tmp/po',
        homeDirectory: '/tmp',
        environment: {},
        background: {
          request,
          get syncing() {
            return syncing;
          },
        },
        checkNeeded: async () => {
          syncing = true;
          return { needed: true, reason: 'stale' };
        },
      }),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
});
