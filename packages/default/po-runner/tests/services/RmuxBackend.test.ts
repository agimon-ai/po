import fs from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform, NodePlatformLive } from '@agimon-ai/po-host-node';
import { Effect, Exit, Layer, Scope } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LIFELINE_ENV } from '../../src/services/lifeline/client';
import { RmuxBackend } from '../../src/services/rmuxBackend';
import { bindRunnerEffects } from '../../src/services/runnerEffects';
import { supervisorPaths } from '../../src/services/runnerSupervisor';
import type { ILifeline } from '../../src/types/lifeline';
import { FakeRunnerPaths, runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();
/** Every SDK call stands for one spawned rmux client, so these counts are process spawns. */
const rmux = vi.hoisted(() => ({ captures: 0, paneProbes: 0 }));

vi.mock('@rmux/sdk', () => {
  class RMUX {
    async capabilities(): Promise<object> {
      return {};
    }
    async cmd(...args: unknown[]): Promise<{ stdout: string; returnCode: number }> {
      if (args[0] === 'new-session') return { stdout: '4242', returnCode: 0 };
      // The session is gone once the run ends, so the log drain does not wait out its deadline.
      if (args[0] === 'has-session') return { stdout: '', returnCode: 1 };
      return { stdout: '', returnCode: 0 };
    }
    async displayMessage(format: string): Promise<{ message: string }> {
      if (format.includes('pane_dead')) rmux.paneProbes++;
      return { message: '0::po-runner-run-i' };
    }
    session(): object {
      return {
        kill: async () => undefined,
        pane: () => ({
          captureText: async () => `screen ${rmux.captures++}`,
          sendText: async () => undefined,
          resize: async () => undefined,
          server: this,
        }),
      };
    }
  }
  return { RMUX };
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface RmuxPackageManifest {
  name: string;
  version: string;
  private: boolean;
  files?: string[];
  os?: string[];
  cpu?: string[];
  libc?: string[];
}

interface PlatformFixture {
  directory: string;
  name: string;
  os: string;
  cpu: string;
  /** RMUX is dual licensed; RTK ships Apache only. */
  licenses: string[];
  /** Executables the package must carry, relative to its root. */
  binaries: string[];
}

/** Release bumps rewrite the manifest version, so assert its shape rather than a fixed value. */
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));
const repositoryDirectory = path.resolve(packageDirectory, '../../..');
const platformFixtures: PlatformFixture[] = ['rmux', 'rtk'].flatMap((tool) =>
  [
    { os: 'darwin', cpu: 'arm64' },
    { os: 'darwin', cpu: 'x64' },
    { os: 'linux', cpu: 'arm64' },
    { os: 'linux', cpu: 'x64' },
  ].map(({ os, cpu }) => ({
    directory: `po-runner-${tool}-${os}-${cpu}`,
    name: `@agimon-ai/po-runner-${tool}-${os}-${cpu}`,
    os,
    cpu,
    licenses: tool === 'rmux' ? ['LICENSE-MIT', 'LICENSE-APACHE'] : ['LICENSE-APACHE'],
    binaries:
      tool === 'rmux' ? ['vendor/bin/rmux', 'vendor/bin/rmux-daemon', 'vendor/libexec/rmux/rmux'] : ['vendor/bin/rtk'],
  })),
);

async function readManifest(fixture: PlatformFixture): Promise<RmuxPackageManifest> {
  return JSON.parse(
    await readFile(path.join(repositoryDirectory, 'packages', 'utils', fixture.directory, 'package.json'), 'utf8'),
  ) as RmuxPackageManifest;
}

describe('runner platform package contract', () => {
  it.each(platformFixtures)('selects and packages the matching $os-$cpu runtime', async (fixture) => {
    const packageRoot = path.join(repositoryDirectory, 'packages', 'utils', fixture.directory);
    const manifest = await readManifest(fixture);

    expect(manifest.name).toBe(fixture.name);
    expect(manifest.version).toMatch(SEMVER_PATTERN);
    expect(manifest.private).toBeUndefined();
    expect(manifest.os).toEqual([fixture.os]);
    expect(manifest.cpu).toEqual([fixture.cpu]);
    // The vendored binaries are glibc-linked, so a musl host has to skip the
    // package rather than install one it cannot exec.
    expect(manifest.libc).toEqual(fixture.os === 'linux' ? ['glibc'] : undefined);
    expect(manifest.files).toEqual(expect.arrayContaining(['vendor', ...fixture.licenses]));

    for (const relativePath of [...fixture.binaries, ...fixture.licenses]) {
      await expect(access(path.join(packageRoot, relativePath))).resolves.toBeUndefined();
    }

    for (const relativePath of fixture.binaries) {
      const binary = await stat(path.join(packageRoot, relativePath));
      expect(binary.mode & 0o111).not.toBe(0);
    }
  });

  it('keeps platform selection closed to the four supported target tuples', () => {
    const tuples = platformFixtures.map(({ os, cpu }) => `${os}-${cpu}`);
    expect(new Set(tuples)).toEqual(new Set(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']));
    expect(tuples).not.toContain('freebsd-x64');
    expect(tuples).not.toContain('linux-ppc64');
  });
});

describe('an RMUX run', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rmux-run-')));
    rmux.captures = 0;
    rmux.paneProbes = 0;
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function launch(interactive: boolean, lifeline?: ILifeline) {
    const paths = new FakeRunnerPaths(root);
    const backend = new RmuxBackend(
      runnerEffectsForTest(),
      paths,
      { PO_RMUX_BINARY: 'rmux', [LIFELINE_ENV]: 'stale-owner' },
      undefined,
      lifeline,
    );
    const handle = await backend.launch({
      id: 'run-i',
      name: 'interactive',
      command: 'bash',
      cwd: root,
      sessionId: 'session-1',
      interactive,
    });
    // The supervisor records its command ending in this sidecar, which ends the watch.
    const finish = async (): Promise<void> => {
      fs.writeFileSync(
        supervisorPaths(paths.stateDirectory(), 'run-i', platform).exit,
        JSON.stringify({ code: 0, signal: null }),
      );
      await handle?.completion();
    };
    return { backend, finish, spec: supervisorPaths(paths.stateDirectory(), 'run-i', platform).spec };
  }

  it.each([undefined, '/current-owner.sock'])('uses only the injected lifeline %s', async (target) => {
    const lifeline: ILifeline = { arm: async () => target, path: () => target, dispose: async () => undefined };
    const { spec, finish } = await launch(false, lifeline);
    const value = JSON.parse(fs.readFileSync(spec, 'utf8'));
    expect(value.env[LIFELINE_ENV]).toBe(target);
    expect(value.ownerLostCleanup).toEqual(
      target ? ['rmux', '-L', expect.any(String), 'kill-session', '-t', 'po-runner-run-i'] : undefined,
    );
    await finish();
  });

  it('captures an interactive pane only while someone reads it', async () => {
    const { backend, finish } = await launch(true);
    const run = backend.get('interactive');
    await sleep(250);
    expect(rmux.captures).toBe(0);

    const unsubscribe = run?.onData(() => undefined);
    await vi.waitFor(() => expect(rmux.captures).toBeGreaterThan(1));
    unsubscribe?.();
    await sleep(150);
    const settled = rmux.captures;
    await sleep(250);

    expect(rmux.captures).toBe(settled);
    await finish();
  });

  it('backs off asking whether the pane died while the sidecar watch waits', async () => {
    const { finish } = await launch(false);
    await sleep(1_000);

    // A fixed 100 ms probe asks about ten times a second; doubling from 100 ms asks three times.
    expect(rmux.paneProbes).toBeGreaterThan(0);
    expect(rmux.paneProbes).toBeLessThanOrEqual(4);
    await finish();
  });

  it('releases the permit through the injected platform processControl when monitoring is aborted', async () => {
    const paths = new FakeRunnerPaths(root);
    const scope = Scope.makeUnsafe();
    const effects = Effect.runSync(
      Scope.provide(bindRunnerEffects, scope).pipe(
        Effect.provide(
          Layer.mergeAll(NodePlatformLive, Layer.succeed(PO_FS_CONTRACT)(createNodePlatform().env(process.cwd()))),
        ),
      ),
    );
    const basePlatform = createTestRunnerPlatform();
    const kill = vi.fn(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    const customPlatform = {
      ...basePlatform,
      hostProcess: { ...basePlatform.hostProcess, kill },
    };
    const backend = new RmuxBackend(effects, paths, { PO_RMUX_BINARY: 'rmux' }, undefined, undefined, customPlatform);
    const onProcessExit = vi.fn();

    const handle = await backend.launch({
      id: 'run-abort',
      name: 'abort',
      command: 'bash',
      cwd: root,
      sessionId: 'session-1',
      interactive: false,
      onProcessExit,
    });
    expect(handle).toBeDefined();

    await Effect.runPromise(Scope.close(scope, Exit.void));

    await vi.waitFor(() => expect(onProcessExit).toHaveBeenCalledOnce());
    expect(kill).toHaveBeenCalledWith(4242, 0);
  });

  it('preserves the log-drain failure when pane cleanup also fails and still cleans up supervisor files', async () => {
    const paths = new FakeRunnerPaths(root);
    const aux = supervisorPaths(paths.stateDirectory(), 'run-drain-fail', platform);
    fs.mkdirSync(path.dirname(aux.exit), { recursive: true });
    fs.writeFileSync(aux.exit, JSON.stringify({ code: 0, signal: null }));
    fs.writeFileSync(aux.spec, JSON.stringify({}));
    const warnings: string[] = [];
    const customPlatform = {
      ...platform,
      hostTerminal: {
        ...platform.hostTerminal,
        emitWarning: (message: string) => warnings.push(message),
      },
    };
    const baseEffects = runnerEffectsForTest();
    let exited = false;
    let postExitCalls = 0;
    const drainError = new Error('log drain failed');
    const cleanupError = new Error('cleanup scope failed');
    const effects = {
      ...baseEffects,
      run: <A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }) => {
        if (exited) {
          postExitCalls += 1;
          if (postExitCalls <= 2) return Promise.reject(drainError);
          if (postExitCalls === 3) return Promise.reject(cleanupError);
        }
        return baseEffects.run(effect, options);
      },
    };
    const backend = new RmuxBackend(effects, paths, { PO_RMUX_BINARY: 'rmux' }, undefined, undefined, customPlatform);
    const monitor = (
      backend as unknown as {
        monitor: (
          client: unknown,
          pane: unknown,
          target: string,
          pid: number,
          auxPaths: typeof aux,
          signal: AbortSignal,
          onProcessExit?: () => void,
        ) => Promise<{ code: number | null; signal: string | null }>;
      }
    ).monitor.bind(backend);
    const client = {
      cmd: async () => ({ stdout: '', returnCode: 1 }),
      displayMessage: async () => ({ message: '0::po-runner-run-drain-fail' }),
    };
    const pane = { server: { session: () => ({ kill: async () => undefined }) } };
    const controller = new AbortController();

    await expect(
      monitor(client, pane, 'po-runner-run-drain-fail', 4242, aux, controller.signal, () => {
        exited = true;
      }),
    ).rejects.toBe(drainError);

    expect(warnings.some((message) => message.includes('cleanup scope failed'))).toBe(true);
    expect(fs.existsSync(aux.exit)).toBe(false);
    expect(fs.existsSync(aux.spec)).toBe(false);
  });

  it('throws the cleanup failure when log drain succeeds and still cleans up supervisor files', async () => {
    const paths = new FakeRunnerPaths(root);
    const aux = supervisorPaths(paths.stateDirectory(), 'run-cleanup-fail', platform);
    fs.mkdirSync(path.dirname(aux.exit), { recursive: true });
    fs.writeFileSync(aux.exit, JSON.stringify({ code: 0, signal: null }));
    fs.writeFileSync(aux.spec, JSON.stringify({}));
    fs.writeFileSync(aux.logDone, '');
    const cleanupError = new Error('cleanup scope failed');
    const baseEffects = runnerEffectsForTest();
    let exited = false;
    let postExitCalls = 0;
    const effects = {
      ...baseEffects,
      run: <A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }) => {
        if (exited) {
          postExitCalls += 1;
          if (postExitCalls === 1) return Promise.reject(cleanupError);
        }
        return baseEffects.run(effect, options);
      },
    };
    const backend = new RmuxBackend(effects, paths, { PO_RMUX_BINARY: 'rmux' }, undefined, undefined, platform);
    const monitor = (
      backend as unknown as {
        monitor: (
          client: unknown,
          pane: unknown,
          target: string,
          pid: number,
          auxPaths: typeof aux,
          signal: AbortSignal,
          onProcessExit?: () => void,
        ) => Promise<{ code: number | null; signal: string | null }>;
      }
    ).monitor.bind(backend);
    const client = {
      cmd: async () => ({ stdout: '', returnCode: 1 }),
      displayMessage: async () => ({ message: '0::po-runner-run-cleanup-fail' }),
    };
    const pane = { server: { session: () => ({ kill: async () => undefined }) } };
    const controller = new AbortController();

    await expect(
      monitor(client, pane, 'po-runner-run-cleanup-fail', 4242, aux, controller.signal, () => {
        exited = true;
      }),
    ).rejects.toBe(cleanupError);

    expect(fs.existsSync(aux.exit)).toBe(false);
    expect(fs.existsSync(aux.spec)).toBe(false);
  });
});
