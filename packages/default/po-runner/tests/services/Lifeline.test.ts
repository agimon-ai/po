import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { main as runnerHost } from '../../src/bin/runnerHost';
import { LifelineObserver, NodeLifeline } from '../../src/services/lifeline';
import { connectLifeline, LIFELINE_ENV, watchOwner } from '../../src/services/lifeline/client';
import { FakeRunnerPaths, runnerEffectsForTest } from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const platform = createTestRunnerPlatform();
const effects = () => runnerEffectsForTest();
let directory: string;
let previousLifeline: string | undefined;

function pathsFor(): FakeRunnerPaths {
  const paths = new FakeRunnerPaths(directory);
  paths.stateDirectory = () => directory;
  return paths;
}

async function settle(check: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'll-')));
  previousLifeline = process.env[LIFELINE_ENV];
  delete process.env[LIFELINE_ENV];
});

afterEach(() => {
  if (previousLifeline === undefined) delete process.env[LIFELINE_ENV];
  else process.env[LIFELINE_ENV] = previousLifeline;
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('NodeLifeline', () => {
  it('listens on a socket without changing the process environment', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);

    const target = await lifeline.arm('session-a');

    expect(target).toBeDefined();
    expect(fs.statSync(target as string).isSocket()).toBe(true);
    expect(process.env[LIFELINE_ENV]).toBeUndefined();
    await lifeline.dispose();
  });

  it('closes and removes a bound socket if chmod fails', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const chmod = vi.spyOn(platform.fs, 'setMode').mockRejectedValueOnce(new Error('chmod failed'));
    try {
      await expect(lifeline.arm('session-a')).resolves.toBeUndefined();
      expect(chmod).toHaveBeenCalledOnce();
      expect(fs.readdirSync(directory).filter((entry) => entry.endsWith('.sock'))).toEqual([]);
      expect(lifeline.path()).toBeUndefined();
      await expect(lifeline.arm('session-a')).resolves.toEqual(expect.stringMatching(/\.sock$/));
    } finally {
      chmod.mockRestore();
      await lifeline.dispose();
    }
  });

  it('is idempotent and cleans up on dispose', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const first = await lifeline.arm('session-a');

    expect(await lifeline.arm('session-a')).toBe(first);
    expect(lifeline.path()).toBe(first);

    await lifeline.dispose();

    expect(fs.existsSync(first as string)).toBe(false);
    expect(lifeline.path()).toBeUndefined();
    expect(process.env[LIFELINE_ENV]).toBeUndefined();
  });

  it('retains its own generation after disposal instead of adopting a replacement token', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    await lifeline.arm('session-a');
    const generation = lifeline.generation();
    expect(generation).toBeTruthy();
    expect(fs.readFileSync(path.join(directory, '.owner'), 'utf8')).toBe(generation);
    await lifeline.dispose();
    fs.writeFileSync(path.join(directory, '.owner'), 'replacement');
    expect(lifeline.generation()).toBe(generation);
  });

  it('does not reuse a predecessor socket path', async () => {
    const first = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const target = (await first.arm('session-a')) as string;
    await first.dispose();
    // A predecessor killed outright leaves the socket file with nothing behind it.
    fs.writeFileSync(target, '');

    const successor = new NodeLifeline(pathsFor(), undefined, undefined, platform);

    const replacement = await successor.arm('session-a');
    expect(replacement).not.toBe(target);
    expect(fs.statSync(replacement as string).isSocket()).toBe(true);
    await successor.dispose();
  });

  it('uses loopback instead of putting a socket outside a long session temp path', async () => {
    const paths = new FakeRunnerPaths(path.join(directory, 'long'.repeat(40)));
    const lifeline = new NodeLifeline(paths, undefined, undefined, platform);
    const target = await lifeline.arm('session-a');
    expect(target).toMatch(/^tcp:\/\/127\.0\.0\.1:/);
    let lost = false;
    watchOwner(
      () => {
        lost = true;
      },
      target,
      platform,
    );
    await settle(() => false, 50);
    await lifeline.dispose();
    expect(await settle(() => lost)).toBe(true);
  });

  it.each([false, true])(
    'external observer purges files and registry after SIGKILL, active runner: %s',
    async (active) => {
      const environment = {
        ...process.env,
        PO_SESSION_TEMP_DIR: directory,
      };
      const runnerDirectory = path.join(directory, 'po-runner', 'session-a');
      const artifact = path.join(directory, 'artifact.txt');
      fs.writeFileSync(artifact, 'keep');
      const owner = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import fs from 'node:fs';
      import { spawn } from 'node:child_process';
      import { Effect } from 'effect';
      import { createNodePlatform } from '@agimon-ai/po-host-node';
      import { NodeLifeline } from './dist/lifeline.mjs';
      import { RunnerPaths } from './dist/runnerPaths.mjs';
      import { RunnerRegistry } from './dist/runnerRegistry.mjs';
      const np = createNodePlatform();
      const platform = { path: np.path, fs: np.env(process.cwd()), hostRuntime: np.hostRuntime, hostProcess: np.hostProcess, hostNetwork: np.hostNetwork, moduleLoader: np.moduleLoader, hostTerminal: np.hostTerminal };
      const effects = { run: Effect.runPromise };
      const paths = new RunnerPaths(process.cwd(), process.env, platform, effects);
      paths.setSessionId('session-a');
      const lifeline = new NodeLifeline(paths, process.env, undefined, platform, effects);
      const target = await lifeline.arm('session-a');
      if (!target) throw new Error('Not supervised');
      fs.writeFileSync(paths.logPathFor('completed'), 'output');
      fs.writeFileSync(paths.rawLogPathFor('completed'), 'raw');
      fs.writeFileSync(paths.statePathFor('completed'), '{}');
      let runnerPid;
      if (${active}) {
        // The observer waits for a Runner supervisor to tear down its command group.
        const state = paths.statePathFor('active');
        const spec = state + '.spec';
        const gate = state + '.gate';
        const exit = state + '.exit';
        const ready = state + '.ready';
        fs.writeFileSync(spec, JSON.stringify({
          command: 'touch ' + "'" + ready + "'" + '; sleep 60', cwd: process.cwd(),
          env: { ...process.env, ${LIFELINE_ENV}: target },
        }));
        const child = spawn(process.execPath, ['./dist/bin/runnerHost.mjs', spec, gate, exit], {
          detached: true, stdio: ['ignore', 'ignore', 'inherit'],
        });
        runnerPid = child.pid;
        const registry = new RunnerRegistry(effects, paths, {}, undefined, process.env, undefined, platform);
        await registry.register({id: 'active', name: 'active', pid: child.pid, command: 'sleep',
          cwd: process.cwd(), logPath: paths.logPathFor('active'), interactive: false,
          sessionId: 'session-a', backend: 'native'});
        fs.writeFileSync(gate, '');
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(ready)) {
          if (child.exitCode !== null || Date.now() >= deadline) throw new Error('Supervisor did not start the command');
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      process.send({ runnerPid });
      setInterval(() => {}, 1000);
    `,
        ],
        { cwd: process.cwd(), env: environment, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      );
      let runnerPid: number | undefined;
      let stderr = '';
      owner.stderr?.on('data', (chunk) => {
        stderr += chunk;
      });
      try {
        await new Promise<void>((resolve, reject) => {
          owner.once('message', (message: { runnerPid?: number }) => {
            runnerPid = message.runnerPid;
            resolve();
          });
          owner.once('exit', () => reject(new Error(stderr)));
          owner.once('error', reject);
        });
        expect(fs.existsSync(runnerDirectory)).toBe(true);
        owner.kill('SIGKILL');
        expect(await settle(() => !fs.existsSync(runnerDirectory), 10_000), stderr).toBe(true);
        if (runnerPid !== undefined) {
          expect(() => process.kill(runnerPid as number, 0)).toThrow();
        }
        expect(fs.readFileSync(artifact, 'utf8')).toBe('keep');
      } finally {
        owner.kill('SIGKILL');
      }
    },
    30_000,
  );

  it('accepts a runner without keeping the owner process alive', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const target = (await lifeline.arm('session-a')) as string;

    const connection = connectLifeline(target, platform);
    let closed = false;
    connection.on('close', () => {
      closed = true;
    });
    await new Promise<void>((resolve, reject) => {
      connection.on('connect', () => resolve());
      connection.on('error', (error) => reject(error));
    });

    expect(closed).toBe(false);
    connection.destroy();
    await lifeline.dispose();
  });

  it('closes server and removes socket before rethrowing ownObserver close failure', async () => {
    let active = true;
    const assertActive = () => {
      if (!active) throw new Error('HostGrantExpired: Service access expired.');
    };
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    };
    let connected = true;
    const fakeChild = {
      pid: 4244,
      get connected() {
        assertActive();
        return connected;
      },
      exitCode: null,
      signalCode: null,
      stdin: null,
      stdout: null,
      stderr: null,
      kill: vi.fn(() => {
        connected = false;
        return true;
      }),
      disconnect: vi.fn(() => {
        assertActive();
        connected = false;
      }),
      unref: vi.fn(),
      unrefChannel: vi.fn(),
      send: vi.fn((message: unknown, callback?: (error: Error | null) => void) => {
        callback?.(null);
        if (message && typeof message === 'object' && 'generation' in message) {
          queueMicrotask(() => emit('message', { generation: (message as { generation: string }).generation }));
        }
        return true;
      }),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
        if (event === 'message') queueMicrotask(() => emit('message', 'ready'));
        return fakeChild;
      }),
      once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const wrapped = (...args: unknown[]) => {
          listeners.get(event)?.delete(wrapped);
          listener(...args);
        };
        const set = listeners.get(event) ?? new Set();
        set.add(wrapped);
        listeners.set(event, set);
        return fakeChild;
      }),
      off: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.get(event)?.delete(listener);
        return fakeChild;
      }),
    };
    const guardedPlatform = {
      ...platform,
      hostRuntime: { ...platform.hostRuntime, spawnExtendedProcess: vi.fn(() => fakeChild) },
    };
    const lifeline = new NodeLifeline(pathsFor(), process.env, undefined, guardedPlatform, effects());

    const target = (await lifeline.arm('session-own-observer')) as string;
    expect(fs.existsSync(target)).toBe(true);

    active = false;
    await expect(lifeline.dispose()).rejects.toThrow('HostGrantExpired');
    expect(fs.existsSync(target)).toBe(false);
    expect(lifeline.path()).toBeUndefined();
  });

  it('warns on server.close and non-not_found removal errors without throwing', async () => {
    const emitWarning = vi.fn();
    const serverClose = vi.fn(() => {
      throw new Error('close boom');
    });
    const socketPath = path.join(directory, 'warn-dispose.sock');
    const remove = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'permission_denied', message: 'unlink denied' },
      });
    const customPlatform = {
      ...platform,
      fs: Object.assign(Object.create(platform.fs), {
        remove,
        setMode: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
      }),
      hostNetwork: {
        ...platform.hostNetwork,
        createLifelineServer: vi.fn(async () => ({ address: socketPath, close: serverClose })),
      },
      hostTerminal: { ...platform.hostTerminal, emitWarning },
    };
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, customPlatform);

    await expect(lifeline.arm('session-warn')).resolves.toBe(socketPath);
    await expect(lifeline.dispose()).resolves.toBeUndefined();
    expect(serverClose).toHaveBeenCalledOnce();
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('Could not close the po-runner lifeline: Error: close boom'),
    );
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('Could not remove the po-runner lifeline: unlink denied'),
    );
    expect(lifeline.path()).toBeUndefined();

    emitWarning.mockClear();
    const removeNotFound = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'not_found', message: 'already gone' },
      });
    const notFoundPlatform = {
      ...customPlatform,
      fs: Object.assign(Object.create(platform.fs), {
        remove: removeNotFound,
        setMode: vi.fn().mockResolvedValue({ ok: true, value: undefined }),
      }),
      hostNetwork: {
        ...platform.hostNetwork,
        createLifelineServer: vi.fn(async () => ({ address: socketPath, close: vi.fn() })),
      },
    };
    const second = new NodeLifeline(pathsFor(), undefined, undefined, notFoundPlatform);
    await expect(second.arm('session-not-found')).resolves.toBe(socketPath);
    await expect(second.dispose()).resolves.toBeUndefined();
    expect(emitWarning).not.toHaveBeenCalled();
  });
});

describe('LifelineObserver', () => {
  const observersOf = (ownerPid: number): number[] =>
    execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([, ppid, ...args]) => Number(ppid) === ownerPid && args.includes('--observe-sessions'))
      .map(([pid]) => Number(pid));
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** An owner with two armed sessions on one observer: 'end-a' ends one session, anything else ends both. */
  const startOwner = async () => {
    const environment = {
      ...process.env,
      PO_SESSION_TEMP_DIR: directory,
    };
    const owner = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { Effect } from 'effect';
      import { createNodePlatform } from '@agimon-ai/po-host-node';
      import { LifelineObserver, NodeLifeline } from './dist/lifeline.mjs';
      import { RunnerPaths } from './dist/runnerPaths.mjs';
      const np = createNodePlatform();
      const platform = { path: np.path, fs: np.env(process.cwd()), hostRuntime: np.hostRuntime, hostProcess: np.hostProcess, hostNetwork: np.hostNetwork, moduleLoader: np.moduleLoader, hostTerminal: np.hostTerminal };
      const effects = { run: Effect.runPromise };
      const observer = new LifelineObserver(process.env, platform, effects);
      const lifelines = [];
      for (const sessionId of ['session-a', 'session-b']) {
        const paths = new RunnerPaths(process.cwd(), process.env, platform, effects);
        paths.setSessionId(sessionId);
        const lifeline = new NodeLifeline(paths, process.env, observer, platform, effects);
        if (!await lifeline.arm(sessionId)) throw new Error('Not supervised');
        lifelines.push(lifeline);
      }
      process.on('message', async (message) => {
        if (message === 'end-a') await lifelines[0].dispose();
        else {
          for (const lifeline of lifelines) await lifeline.dispose();
          observer.close();
        }
        process.send('done');
      });
      process.send('armed');
      setInterval(() => {}, 1000);
    `,
      ],
      { cwd: process.cwd(), env: environment, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
    );
    let stderr = '';
    owner.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    const reply = () =>
      new Promise<void>((resolve, reject) => {
        owner.once('message', () => resolve());
        owner.once('exit', () => reject(new Error(stderr)));
        owner.once('error', reject);
      });
    const sessions = ['session-a', 'session-b'].map((sessionId) => path.join(directory, 'po-runner', sessionId));
    await reply();
    return {
      owner,
      sessions,
      stderr: () => stderr,
      send: (message: string) => {
        const replied = reply();
        owner.send(message);
        return replied;
      },
    };
  };

  it.each(['SIGKILL', 'dispose'] as const)(
    'one process observes every session of the owner until it ends by %s',
    async (ending) => {
      const { owner, sessions, stderr, send } = await startOwner();
      try {
        expect(sessions.every((session) => fs.existsSync(session))).toBe(true);
        const observers = observersOf(owner.pid as number);
        expect(observers).toHaveLength(1);

        if (ending === 'SIGKILL') owner.kill('SIGKILL');
        else await send('dispose');

        expect(await settle(() => !sessions.some((session) => fs.existsSync(session)), 10_000), stderr()).toBe(true);
        expect(await settle(() => !alive(observers[0] as number), 10_000)).toBe(true);
        if (ending === 'dispose') expect(alive(owner.pid as number)).toBe(true);
      } finally {
        owner.kill('SIGKILL');
      }
    },
    20_000,
  );

  it('leaves a session ended while its owner lives to the owner, and cleans it up once the owner is gone', async () => {
    const { owner, sessions, stderr, send } = await startOwner();
    try {
      const [observer] = observersOf(owner.pid as number);
      await send('end-a');

      // The owner cleans up a session it ends with its own services; the observer only holds it back.
      await settle(() => false, 500);
      expect(fs.existsSync(sessions[0] as string)).toBe(true);
      expect(alive(observer as number)).toBe(true);

      owner.kill('SIGKILL');

      expect(await settle(() => !sessions.some((session) => fs.existsSync(session)), 10_000), stderr()).toBe(true);
      expect(await settle(() => !alive(observer as number), 10_000)).toBe(true);
    } finally {
      owner.kill('SIGKILL');
    }
  }, 20_000);

  it('kills the spawned observer and clears startup state when the IPC send method is missing', async () => {
    const kill = vi.fn(() => true);
    const spawnExtendedProcess = vi.fn(() => ({
      pid: 4242,
      exitCode: null,
      signalCode: null,
      stdin: null,
      stdout: null,
      stderr: null,
      kill,
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
    }));
    const restrictedPlatform = {
      ...platform,
      hostRuntime: { ...platform.hostRuntime, spawnExtendedProcess },
    };
    const observer = new LifelineObserver(process.env, restrictedPlatform, effects());
    const watch = {
      sessionId: 'session-no-ipc',
      target: 'tcp://127.0.0.1:1',
      repository: directory,
      ownerPid: process.pid,
      generation: 'gen-no-ipc',
      marker: path.join(directory, '.owner'),
      environment: process.env,
    };

    await expect(observer.watch(watch)).rejects.toThrow('Runner observer IPC channel is unavailable');
    await expect(observer.watch(watch)).rejects.toThrow('Runner observer IPC channel is unavailable');
    expect(spawnExtendedProcess).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledTimes(2);
  });

  const makeGuardedObserver = (options?: {
    emitReady?: boolean;
    sendError?: Error;
    admit?: boolean;
    onSpawn?: () => void;
    onReady?: () => void;
  }) => {
    let active = true;
    const emitWarning = vi.fn();
    const assertActive = () => {
      if (!active) throw new Error('HostGrantExpired: Service access expired.');
    };
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    };
    let connected = true;
    const sent: unknown[] = [];
    const disconnect = vi.fn(() => {
      assertActive();
      connected = false;
    });
    const kill = vi.fn(() => {
      assertActive();
      connected = false;
      return true;
    });
    const send = vi.fn((message: unknown, callback?: (error: Error | null) => void) => {
      assertActive();
      sent.push(message);
      if (!connected) {
        callback?.(new Error('Channel closed'));
        return false;
      }
      if (options?.sendError) {
        callback?.(options.sendError);
        return false;
      }
      callback?.(null);
      if (
        options?.admit !== false &&
        message &&
        typeof message === 'object' &&
        'generation' in message &&
        typeof (message as { generation?: unknown }).generation === 'string'
      ) {
        queueMicrotask(() => emit('message', { generation: (message as { generation: string }).generation }));
      }
      return true;
    });
    const fakeChild = {
      pid: 4243,
      get connected() {
        assertActive();
        return connected;
      },
      exitCode: null,
      signalCode: null,
      stdin: null,
      stdout: null,
      stderr: null,
      kill,
      disconnect,
      unref: vi.fn(),
      unrefChannel: vi.fn(),
      send,
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
        if (event === 'message' && options?.emitReady !== false) {
          queueMicrotask(() => {
            emit('message', 'ready');
            options?.onReady?.();
          });
        }
        return fakeChild;
      }),
      once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const wrapped = (...args: unknown[]) => {
          listeners.get(event)?.delete(wrapped);
          listener(...args);
        };
        const set = listeners.get(event) ?? new Set();
        set.add(wrapped);
        listeners.set(event, set);
        return fakeChild;
      }),
      off: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.get(event)?.delete(listener);
        return fakeChild;
      }),
    };
    const spawnExtendedProcess = vi.fn(() => {
      assertActive();
      options?.onSpawn?.();
      return fakeChild;
    });
    const guardedPlatform = {
      ...platform,
      hostRuntime: { ...platform.hostRuntime, spawnExtendedProcess },
      hostTerminal: { ...platform.hostTerminal, emitWarning },
    };
    const observer = new LifelineObserver(process.env, guardedPlatform, effects());
    const watch = {
      sessionId: 'session-guarded',
      target: 'tcp://127.0.0.1:1',
      repository: directory,
      ownerPid: process.pid,
      generation: 'gen-guarded',
      marker: path.join(directory, '.owner'),
      environment: process.env,
    };
    return {
      observer,
      watch,
      sent,
      disconnect,
      kill,
      send,
      emit,
      emitWarning,
      spawnExtendedProcess,
      setConnected: (value: boolean) => {
        connected = value;
      },
      revoke: () => {
        active = false;
      },
    };
  };

  it('closes IPC before grant revocation and awaits forget delivery without swallowing errors', async () => {
    const { observer, watch, sent, disconnect, revoke } = makeGuardedObserver();

    await observer.watch(watch);
    await observer.forget(watch.generation);
    expect(sent).toContainEqual({ forget: watch.generation });

    await observer.close();
    expect(disconnect).toHaveBeenCalledOnce();

    // Revoking the grant immediately after close() leaves no pending microtask touching the handle.
    revoke();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(observer.forget(watch.generation)).resolves.toBeUndefined();
  });

  it('propagates HostGrantExpired when close or forget runs after grant expiry', async () => {
    const first = makeGuardedObserver();
    await first.observer.watch(first.watch);
    first.revoke();
    await expect(first.observer.close()).rejects.toThrow('HostGrantExpired');

    const second = makeGuardedObserver();
    await second.observer.watch(second.watch);
    second.revoke();
    await expect(second.observer.forget(second.watch.generation)).rejects.toThrow('HostGrantExpired');
  });

  it('propagates IPC send failures from forget instead of swallowing them', async () => {
    const { observer, watch, send } = makeGuardedObserver();
    await observer.watch(watch);
    send.mockImplementationOnce((_message: unknown, callback?: (error: Error | null) => void) => {
      callback?.(new Error('IPC write failed'));
      return false;
    });
    await expect(observer.forget(watch.generation)).rejects.toThrow('IPC write failed');
    await observer.close();
  });

  it('aborts in-flight startup and disconnects the spawning child before close resolves', async () => {
    const { observer, watch, disconnect, kill, revoke } = makeGuardedObserver({ emitReady: false });

    const watching = observer.watch(watch);
    await vi.waitFor(() => expect(kill).not.toHaveBeenCalled());
    // Let runtimeEntry resolve so spawnExtendedProcess runs and waits for 'ready'.
    await new Promise((resolve) => setTimeout(resolve, 20));

    await observer.close();
    revoke();

    await expect(watching).rejects.toThrow('Runner observer is closed');
    expect(disconnect).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledOnce();
  });

  it('rejects pending admissions on close and rejects watches after close', async () => {
    const { observer, watch, send, disconnect } = makeGuardedObserver({ admit: false });

    const watching = observer.watch(watch);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());

    await observer.close();
    await expect(watching).rejects.toThrow('Runner observer is closed');
    expect(disconnect).toHaveBeenCalledOnce();
    await expect(observer.watch(watch)).rejects.toThrow('Runner observer is closed');
  });

  it('cancels startup if closed before spawn, during spawn, or right as ready resolves', async () => {
    const beforeSpawn = makeGuardedObserver({ emitReady: false });
    const watchingBeforeSpawn = expect(beforeSpawn.observer.watch(beforeSpawn.watch)).rejects.toThrow(
      'Runner observer is closed',
    );
    await beforeSpawn.observer.close();
    await watchingBeforeSpawn;
    expect(beforeSpawn.spawnExtendedProcess).not.toHaveBeenCalled();

    let closeDuringSpawn: Promise<void> | undefined;
    const duringSpawn = makeGuardedObserver({
      emitReady: false,
      onSpawn: () => {
        closeDuringSpawn = duringSpawn.observer.close();
      },
    });
    await expect(duringSpawn.observer.watch(duringSpawn.watch)).rejects.toThrow('Runner observer is closed');
    await closeDuringSpawn;
    expect(duringSpawn.disconnect).toHaveBeenCalledOnce();
    expect(duringSpawn.kill).toHaveBeenCalledOnce();

    let closeAtReady: Promise<void> | undefined;
    const atReady = makeGuardedObserver({
      admit: false,
      onReady: () => {
        closeAtReady = atReady.observer.close();
      },
    });
    const watchingAtReady = expect(atReady.observer.watch(atReady.watch)).rejects.toThrow('Channel closed');
    await vi.waitFor(() => expect(closeAtReady).toBeDefined());
    await closeAtReady;
    await watchingAtReady;
    expect(atReady.disconnect).toHaveBeenCalledOnce();
  });

  it('handles child error, premature exit, admission errors, and watch IPC send failures', async () => {
    const errored = makeGuardedObserver({ emitReady: false });
    const erroredWatch = errored.observer.watch(errored.watch);
    await vi.waitFor(() => expect(errored.spawnExtendedProcess).toHaveBeenCalledOnce());
    errored.emit('error', new Error('spawn ENOENT'));
    await expect(erroredWatch).rejects.toThrow('spawn ENOENT');
    expect(errored.emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('po-runner observer failed: spawn ENOENT'),
    );

    const exitedEarly = makeGuardedObserver({ emitReady: false });
    const earlyWatch = exitedEarly.observer.watch(exitedEarly.watch);
    await vi.waitFor(() => expect(exitedEarly.spawnExtendedProcess).toHaveBeenCalledOnce());
    exitedEarly.emit('exit', 1, null);
    await expect(earlyWatch).rejects.toThrow('Runner observer exited before admission');

    const exitedAdmitting = makeGuardedObserver({ admit: false });
    const admittingWatch = exitedAdmitting.observer.watch(exitedAdmitting.watch);
    await vi.waitFor(() => expect(exitedAdmitting.send).toHaveBeenCalledOnce());
    exitedAdmitting.emit('exit', 1, null);
    await expect(admittingWatch).rejects.toThrow('Runner observer exited');

    const refused = makeGuardedObserver({ admit: false });
    const refusedWatch = refused.observer.watch(refused.watch);
    await vi.waitFor(() => expect(refused.send).toHaveBeenCalledOnce());
    refused.emit('message', { generation: refused.watch.generation, error: 'admission refused' });
    await expect(refusedWatch).rejects.toThrow('admission refused');
    await refused.observer.close();

    const sendFailed = makeGuardedObserver({ sendError: new Error('watch send failed') });
    await expect(sendFailed.observer.watch(sendFailed.watch)).rejects.toThrow('watch send failed');
    await sendFailed.observer.close();
  });

  it('handles forget before start, during startup, when disconnected, and on synchronous send throw', async () => {
    const idle = makeGuardedObserver();
    await expect(idle.observer.forget(idle.watch.generation)).resolves.toBeUndefined();
    expect(idle.spawnExtendedProcess).not.toHaveBeenCalled();

    const startingOk = makeGuardedObserver({ emitReady: false });
    const watchingOk = startingOk.observer.watch(startingOk.watch);
    await vi.waitFor(() => expect(startingOk.spawnExtendedProcess).toHaveBeenCalledOnce());
    const forgettingOk = startingOk.observer.forget(startingOk.watch.generation);
    startingOk.emit('message', 'ready');
    await Promise.all([watchingOk, forgettingOk]);
    expect(startingOk.sent).toContainEqual({ forget: startingOk.watch.generation });
    await startingOk.observer.close();

    const startingFail = makeGuardedObserver({ emitReady: false });
    const watchingFail = startingFail.observer.watch(startingFail.watch);
    await vi.waitFor(() => expect(startingFail.spawnExtendedProcess).toHaveBeenCalledOnce());
    const forgettingFail = startingFail.observer.forget(startingFail.watch.generation);
    startingFail.emit('exit', 1, null);
    await expect(watchingFail).rejects.toThrow('Runner observer exited before admission');
    await expect(forgettingFail).resolves.toBeUndefined();

    const disconnected = makeGuardedObserver();
    await disconnected.observer.watch(disconnected.watch);
    disconnected.setConnected(false);
    disconnected.send.mockClear();
    await expect(disconnected.observer.forget(disconnected.watch.generation)).resolves.toBeUndefined();
    expect(disconnected.send).not.toHaveBeenCalled();
    await disconnected.observer.close();

    const syncThrow = makeGuardedObserver();
    await syncThrow.observer.watch(syncThrow.watch);
    syncThrow.send.mockImplementationOnce(() => {
      throw new Error('sync IPC failure');
    });
    await expect(syncThrow.observer.forget(syncThrow.watch.generation)).rejects.toThrow('sync IPC failure');
    await syncThrow.observer.close();
  });
});
describe('watchOwner', () => {
  it('does nothing when no lifeline is armed', () => {
    let lost = false;

    const detach = watchOwner(
      () => {
        lost = true;
      },
      undefined,
      platform,
    );
    detach();

    expect(lost).toBe(false);
  });

  it('reports the owner dying while the runner is still going', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const target = (await lifeline.arm('session-a')) as string;
    let lost = false;
    watchOwner(
      () => {
        lost = true;
      },
      target,
      platform,
    );
    await settle(() => false, 100);

    expect(lost).toBe(false);

    // Stands in for the owning pi dying: the socket drops either way.
    await lifeline.dispose();

    expect(await settle(() => lost)).toBe(true);
  });

  it('reports an owner that was already gone before the runner started', async () => {
    let lost = false;

    watchOwner(
      () => {
        lost = true;
      },
      path.join(directory, 'never-listened.sock'),
      platform,
    );

    expect(await settle(() => lost)).toBe(true);
  });

  it('stops reporting once detached', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const target = (await lifeline.arm('session-a')) as string;
    let lost = false;

    const detach = watchOwner(
      () => {
        lost = true;
      },
      target,
      platform,
    );
    detach();
    await lifeline.dispose();

    expect(await settle(() => lost, 300)).toBe(false);
  });
});

describe('runner supervisor', () => {
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  let signalListeners: Map<string, unknown[]>;

  beforeEach(() => {
    signalListeners = new Map(signals.map((signal) => [signal, process.listeners(signal)]));
  });

  afterEach(() => {
    // The supervisor forwards these signals to its command; the test process must not keep its handlers.
    for (const signal of signals) {
      for (const listener of process.listeners(signal)) {
        if (!signalListeners.get(signal)!.includes(listener)) process.off(signal, listener);
      }
    }
  });

  function sidecars(command: string, lifeline: string): { spec: string; gate: string; exit: string } {
    const spec = path.join(directory, 'run.spec.json');
    fs.writeFileSync(
      spec,
      JSON.stringify({ command, cwd: directory, env: { PATH: process.env.PATH, [LIFELINE_ENV]: lifeline } }),
    );
    return { spec, gate: path.join(directory, 'run.gate'), exit: path.join(directory, 'run.exit.json') };
  }

  it('stops waiting for a gate the dead owner will never open, and never runs the command', async () => {
    const ran = path.join(directory, 'ran');
    const { spec, gate, exit } = sidecars(`touch '${ran}'`, path.join(directory, 'never-listened.sock'));

    await expect(runnerHost([spec, gate, exit])).resolves.toBe(1);

    expect(JSON.parse(fs.readFileSync(exit, 'utf8'))).toMatchObject({ terminationReason: 'owner_lost' });
    expect(fs.existsSync(ran)).toBe(false);
  });

  it('runs the command once the gate opens and records how it exited', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const { spec, gate, exit } = sidecars('exit 3', (await lifeline.arm('session-a')) as string);
    fs.writeFileSync(gate, '');

    await expect(runnerHost([spec, gate, exit])).resolves.toBe(3);

    expect(JSON.parse(fs.readFileSync(exit, 'utf8'))).toEqual({ code: 3, signal: null });
    await lifeline.dispose();
  });

  it('stops the command when its owner dies mid-run', async () => {
    const lifeline = new NodeLifeline(pathsFor(), undefined, undefined, platform);
    const { spec, gate, exit } = sidecars('sleep 30', (await lifeline.arm('session-a')) as string);
    fs.writeFileSync(gate, '');
    const supervised = runnerHost([spec, gate, exit]);
    await settle(() => false, 200);

    // Stands in for the owning pi dying: the socket drops either way.
    await lifeline.dispose();

    await expect(supervised).resolves.toBe(128 + os.constants.signals.SIGTERM);
    expect(JSON.parse(fs.readFileSync(exit, 'utf8'))).toMatchObject({
      signal: 'SIGTERM',
      terminationReason: 'owner_lost',
    });
  });
});
