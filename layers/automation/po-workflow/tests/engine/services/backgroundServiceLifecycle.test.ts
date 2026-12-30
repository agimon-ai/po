import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { Cause, Clock, Effect, Exit, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BackgroundServiceManager,
  BackgroundServicesLayer,
  killRunServices,
} from '../../../src/services/BackgroundServiceManager';
import { BackgroundServices, WorkflowRuntimeEnv } from '../../../src/services/workflowLayers';
import type { WorkflowRuntimeContext } from '../../../src/services/workflowRuntime/type';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const host = vi.hoisted(() => ({
  spawn: vi.fn(),
  signal: vi.fn(),
  execSync: vi.fn(),
  inspectProcesses: vi.fn(),
  existsSync: vi.fn(),
  signalProcess: vi.fn(),
  listProcesses: vi.fn(),
  processStatus: vi.fn(),
  claimPort: vi.fn(),
  releasePort: vi.fn(),
  registerProcess: vi.fn(),
  releaseProcess: vi.fn(),
}));

function childProcess(pid: number | undefined = 43210) {
  return Object.assign(new EventEmitter(), {
    pid,
    killed: false,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
}

function setup() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const runtime = createTestWorkflowRuntime({
    cwd: '/workspace',
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { NODE_ENV: process.env.NODE_ENV },
  });
  const fs = Object.create(runtime.fs) as WorkflowRuntimeContext['fs'];
  fs.exists = async (path) => ({ ok: true, value: host.existsSync(path) as boolean });
  const shell = Object.create(runtime.shell) as NonNullable<WorkflowRuntimeContext['shell']>;
  shell.exec = async (command, options) => {
    host.execSync(command, options);
    return { ok: true, value: { exitCode: 0 } };
  };
  const admitted = {
    ...runtime,
    fs,
    shell,
    workflowHost: {
      ...runtime.workflowHost,
      spawn: host.spawn,
      signal: host.signal,
      inspectProcesses: host.inspectProcesses,
      registries: host,
    },
  };
  return { manager: new BackgroundServiceManager(admitted, logger), logger, runtime: admitted };
}

beforeEach(() => {
  vi.resetAllMocks();
  host.existsSync.mockReturnValue(true);
  host.spawn.mockReturnValue(childProcess());
  host.claimPort.mockResolvedValue({ leaseId: 'p', generation: 1, port: 4711 });
  host.releasePort.mockResolvedValue({ success: true });
  host.registerProcess.mockResolvedValue({ leaseId: 's', generation: 2 });
  host.releaseProcess.mockResolvedValue({ success: true });
  vi.stubEnv('NODE_ENV', 'test');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('background service ownership', () => {
  it.each(['sleep 30', 'exec sleep 30'])(
    'keeps a real service identity stable through fencing: %s',
    async (command) => {
      const directory = fs.mkdtempSync(resolve(tmpdir(), 'workflow-service-real-'));
      const native = createTestWorkflowRuntime({
        cwd: directory,
        homeDirectory: directory,
        temporaryDirectory: directory,
        baseEnvironment: { PATH: '/usr/bin:/bin' },
      });
      const admitted = {
        ...native,
        workflowHost: {
          ...native.workflowHost,
          signal: vi.fn(native.workflowHost.signal),
          registries: host,
        },
      };
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const manager = new BackgroundServiceManager(admitted, logger);
      try {
        const service = await manager.startService(
          { name: 'sleeper', run: command },
          { WORKFLOW_RUN_DIR: directory },
          directory,
          false,
        );
        const ended = new Promise<void>((resolveEnd) => service!.process.once('exit', () => resolveEnd()));
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
        const pid = service!.process.pid!;
        await killRunServices(admitted, directory);
        await ended;
        expect(() => native.workflowHost.signal(pid, 0)).toThrow();
      } finally {
        try {
          // Recheck persisted identity instead of signalling an exited or reused group.
          await killRunServices(admitted, directory);
        } finally {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      }
      expect(
        admitted.workflowHost.signal.mock.calls.filter(([pid, signal]) => pid < 0 && signal === 'SIGKILL'),
      ).toHaveLength(1);
    },
  );

  it('persists process identities and kills matching groups, not reused PIDs', async () => {
    const directory = fs.mkdtempSync(resolve(tmpdir(), 'workflow-service-fence-'));
    try {
      host.existsSync.mockImplementation((path: string) => fs.existsSync(path));
      const { manager, runtime } = setup();
      host.inspectProcesses.mockReturnValue('Mon Jan  1 00:00:00 2026 /bin/zsh -c serve');
      await manager.startService({ name: 'api', run: 'serve' }, { WORKFLOW_RUN_DIR: directory }, '/workspace', false);
      const saved = JSON.parse(fs.readFileSync(resolve(directory, 'services.json'), 'utf8'));
      expect(saved).toEqual([
        { name: 'api', pid: 43210, pgid: 43210, startedAt: 'Mon Jan 1 00:00:00 2026', command: '/bin/zsh -c serve' },
      ]);
      host.signal.mockClear();
      await killRunServices(runtime, directory);
      expect(host.signal).toHaveBeenCalledWith(-43210, 'SIGKILL');
      for (const identity of ['Tue Jan  2 00:00:00 2026 /bin/zsh -c serve', 'Mon Jan  1 00:00:00 2026 unrelated']) {
        host.signal.mockClear();
        host.inspectProcesses.mockReturnValue(identity);
        await killRunServices(runtime, directory);
        expect(host.signal).not.toHaveBeenCalledWith(-43210, 'SIGKILL');
      }
      host.signal.mockImplementation(() => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      });
      await expect(killRunServices(runtime, directory)).resolves.toBeUndefined();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('propagates a service kill failure instead of allowing replay', async () => {
    const directory = fs.mkdtempSync(resolve(tmpdir(), 'workflow-service-fence-'));
    try {
      host.existsSync.mockImplementation((path: string) => fs.existsSync(path));
      const { manager, runtime } = setup();
      host.inspectProcesses.mockReturnValue('Mon Jan  1 00:00:00 2026 serve');
      await manager.startService({ name: 'api', run: 'serve' }, { WORKFLOW_RUN_DIR: directory }, '/workspace', false);
      host.signal.mockImplementation((_pid, signal) => {
        if (signal === 'SIGKILL') throw new Error('denied');
      });
      await expect(killRunServices(runtime, directory)).rejects.toThrow('denied');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retries only occupied ports and launches no registry subprocess', async () => {
    const { manager } = setup();
    host.claimPort.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'PO_REGISTRY_CONFLICT' }));
    await manager.startService(
      { name: 'api', run: 'serve', port: 4710, 'port-range': { min: 4710, max: 4711 } },
      {},
      '/workspace',
      false,
    );
    expect(host.claimPort.mock.calls.map(([request]) => request.port)).toEqual([4710, 4711]);
    expect(host.registerProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKey: host.claimPort.mock.calls[0][0].resourceKey,
        durable: true,
        portClaim: { leaseId: 'p', generation: 1, port: 4711 },
      }),
    );
    await manager.stopAll();
    expect(host.signalProcess).toHaveBeenCalledWith({ leaseId: 's', generation: 2 }, 'SIGTERM', true);
    expect(host.spawn).toHaveBeenCalledOnce();
  });

  it('reserves a port, admits service env and uses that same env for readiness', async () => {
    const { manager, runtime } = setup();
    await manager.startService(
      {
        name: 'api',
        run: 'serve',
        port: 4700,
        'port-range': { min: 4700, max: 4800 },
        host: '0.0.0.0',
        'service-type': 'service',
        'working-directory': 'app',
        env: { NODE_ENV: 'preview', PORT: '9999', SERVICE_HOST: 'custom', ENABLED: 'true' },
      },
      { BASE: 'base' },
      '/workspace',
      false,
    );
    expect(host.claimPort).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKey: JSON.stringify([resolve('/workspace/app'), 'preview', 'service', 'api']),
        port: 4700,
        durable: true,
      }),
    );
    expect(host.spawn).toHaveBeenCalledOnce();
    expect(host.spawn).toHaveBeenCalledWith(
      'serve',
      [],
      expect.objectContaining({
        cwd: resolve('/workspace/app'),
        detached: true,
        env: expect.objectContaining({
          BASE: 'base',
          ENABLED: 'true',
          PORT: '9999',
          SERVICE_PORT: '4711',
          HOST: '0.0.0.0',
          SERVICE_HOST: 'custom',
        }),
      }),
    );
    await expect(
      manager.waitForServiceReady({ name: 'api', run: 'serve', 'ready-check': 'probe' }, '/workspace', {
        BASE: 'changed',
      }),
    ).resolves.toBe(true);
    expect(host.execSync).toHaveBeenCalledWith(
      `'${runtime.workflowHost.shellPath}' -c 'probe'`,
      expect.objectContaining({ env: expect.objectContaining({ BASE: 'base', PORT: '9999' }) }),
    );
    const stopping = manager.stopAll();
    expect(manager.stopAll()).toBe(stopping);
    await stopping;
    expect(host.releaseProcess).toHaveBeenCalledOnce();
    expect(host.releaseProcess).toHaveBeenCalledWith(expect.objectContaining({ leaseId: 's', generation: 2 }));
    expect(manager.getRunningServices()).toEqual([]);
  });

  it.each([{ success: false, error: 'occupied' }, { success: true }])(
    'does not spawn when reservation has no usable port: %j',
    async (response) => {
      host.claimPort.mockRejectedValue(new Error(response.error ?? 'Failed to reserve port'));
      const { manager } = setup();
      await expect(
        manager.startService({ name: 'api', run: 'serve', port: 4700 }, {}, '/workspace', false),
      ).rejects.toThrow(response.error ?? 'Failed to reserve port');
      expect(host.spawn).not.toHaveBeenCalled();
      expect(manager.getRunningServices()).toEqual([]);
    },
  );

  it.each([true, false])('releases a reservation if spawning has no pid (port: %s)', async (withPort) => {
    host.spawn.mockReturnValue(Object.assign(childProcess(), { pid: undefined }));
    const { manager } = setup();
    await expect(
      manager.startService({ name: 'api', run: 'serve', ...(withPort ? { port: 4700 } : {}) }, {}, '/workspace', false),
    ).rejects.toThrow('Failed to spawn');
    expect(host.releasePort).toHaveBeenCalledTimes(withPort ? 1 : 0);
    expect(host.registerProcess).not.toHaveBeenCalled();
    expect(manager.getRunningServices()).toEqual([]);
  });

  it.each([true, false])(
    'terminates an unregistered process and releases its port (kill fallback: %s)',
    async (fallback) => {
      const child = childProcess();
      host.spawn.mockReturnValue(child);
      const kill = host.signal.mockImplementation(() => {
        if (fallback) throw new Error('no process group');
        return true;
      });
      host.registerProcess.mockRejectedValue(undefined);
      const { manager } = setup();
      await expect(
        manager.startService({ name: 'api', run: 'serve', port: 4700 }, {}, '/workspace', false),
      ).rejects.toThrow('Failed to register process');
      expect(kill).toHaveBeenCalledWith(-43210, 'SIGTERM');
      expect(child.kill).toHaveBeenCalledTimes(fallback ? 1 : 0);
      expect(host.releasePort).toHaveBeenCalledTimes(1);
      expect(manager.getRunningServices()).toEqual([]);
    },
  );

  it('preserves registry errors without releasing a port that was never reserved', async () => {
    host.signal.mockReturnValue(undefined);
    host.registerProcess.mockRejectedValue(new Error('registry unavailable'));
    const { manager } = setup();
    await expect(manager.startService({ name: 'worker', run: 'work' }, {}, '/workspace', false)).rejects.toThrow(
      'registry unavailable',
    );
    expect(host.releasePort).not.toHaveBeenCalled();
  });

  it.each([{ success: false, error: 'No matching process entry for api' }, { success: true }])(
    'treats already-released registry ownership as cleaned: %j',
    async (response) => {
      host.releaseProcess.mockResolvedValue(response.success);
      const kill = host.signal.mockReturnValue(undefined);
      const { manager, logger } = setup();
      await manager.startService({ name: 'api', run: 'serve' }, {}, '/workspace', false);
      await manager.stopAll();
      expect(kill).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(manager.getRunningServices()).toEqual([]);
    },
  );

  it.each(['registry unavailable', undefined])(
    'falls back to direct termination if registry cleanup fails: %s',
    async (error) => {
      host.releaseProcess.mockRejectedValue(new Error(error ?? 'Failed to release api'));
      const child = childProcess();
      host.spawn.mockReturnValue(child);
      const kill = host.signal.mockImplementation(() => {
        throw new Error('no process group');
      });
      const { manager, logger } = setup();
      await manager.startService({ name: 'api', run: 'serve' }, {}, '/workspace', false);
      await manager.stopAll();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(error ?? 'Failed to release api'));
      expect(kill).toHaveBeenCalledWith(-43210, 'SIGTERM');
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(manager.getRunningServices()).toEqual([]);
    },
  );

  it('does not signal an already killed child during failed cleanup', async () => {
    host.spawn.mockReturnValue(Object.assign(childProcess(), { killed: true }));
    host.releaseProcess.mockRejectedValue('offline');
    const kill = host.signal.mockReturnValue(undefined);
    const { manager, logger } = setup();
    await manager.startService({ name: 'api', run: 'serve' }, {}, '/workspace', false);
    await manager.stopAll();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('offline'));
    expect(kill).not.toHaveBeenCalled();
  });

  it('reports process errors and prefixes only nonempty stdout and stderr lines', async () => {
    const child = childProcess();
    host.spawn.mockReturnValue(child);
    const { manager, logger } = setup();
    await manager.startService({ name: 'api', run: 'serve' }, {}, '/workspace', false);
    const stdout = logger.info.mockClear();
    const stderr = logger.error.mockClear();
    child.stdout.emit('data', Buffer.from('ready\n \n'));
    child.stderr.emit('data', Buffer.from('warning\n\n'));
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(stdout).toHaveBeenCalledWith(expect.stringMatching(/\[api\].*ready/));
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/\[api\].*warning/));
    child.emit('error', new Error('socket closed'));
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Process error: socket closed'));
  });

  it('falls back to the supplied directory when no workspace marker exists', async () => {
    host.existsSync.mockReturnValue(false);
    vi.stubEnv('NODE_ENV', undefined);
    const { manager } = setup();
    await manager.startService({ name: 'worker', run: 'work' }, {}, '/workspace', false);
    expect(host.registerProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKey: JSON.stringify(['/workspace', 'development', 'tool', 'worker']),
        durable: true,
      }),
    );
  });

  it('aborts a failed ready check before waiting or logging a timeout', async () => {
    host.execSync.mockImplementation(() => {
      throw new Error('not ready');
    });
    const abort = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { manager, logger } = setup();
    await expect(
      manager.waitForServiceReady({ name: 'api', run: 'serve', 'ready-check': 'probe' }, '/workspace', {}, abort),
    ).resolves.toBe(false);
    expect(host.execSync).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('retries readiness without waiting in real time and stops at the deadline', async () => {
    vi.useFakeTimers();
    host.execSync.mockImplementation(() => {
      throw new Error('not ready');
    });
    const { manager, logger } = setup();
    const ready = manager.waitForServiceReady(
      { name: 'api', run: 'serve', 'ready-check': 'probe', 'ready-timeout': 2 },
      '/workspace',
      {},
    );
    await vi.advanceTimersByTimeAsync(2000);
    await expect(ready).resolves.toBe(false);
    expect(host.execSync).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('not ready after 2s'));
  });
});

describe('native capability failure cleanup', () => {
  it('releases its reserved port when the spawn capability throws before returning a child', async () => {
    host.spawn.mockImplementation(() => {
      throw new Error('spawn unavailable');
    });
    const { manager } = setup();
    await expect(
      manager.startService({ name: 'api', run: 'serve', port: 4711 }, {}, '/workspace', false),
    ).rejects.toThrow('spawn unavailable');
    expect(host.releasePort).toHaveBeenCalledWith(expect.objectContaining({ leaseId: 'p', generation: 1 }));
    expect(host.registerProcess).not.toHaveBeenCalled();
    expect(manager.getRunningServices()).toEqual([]);
  });

  it('terminates the child and releases its port when process registration rejects', async () => {
    host.registerProcess.mockRejectedValue(new Error('registry transport unavailable'));
    const { manager } = setup();
    await expect(
      manager.startService({ name: 'api', run: 'serve', port: 4711 }, {}, '/workspace', false),
    ).rejects.toThrow('registry transport unavailable');
    expect(host.signal).toHaveBeenCalledWith(-43210, 'SIGTERM');
    expect(host.releasePort).toHaveBeenCalledTimes(1);
    expect(manager.getRunningServices()).toEqual([]);
  });
});

describe('BackgroundServiceManager (TestClock)', () => {
  it('retries readiness on Schedule.spaced(1s) and succeeds on the second attempt', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          let calls = 0;
          host.execSync.mockImplementation(() => {
            calls += 1;
            if (calls === 1) throw new Error('starting');
          });
          const { manager, logger } = setup();
          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              manager.waitForServiceReadyEffect(
                { name: 'api', run: 'serve', 'ready-check': 'probe', 'ready-timeout': 5 },
                '/workspace',
                {},
              ),
              Clock.Clock,
              clock,
            ),
          );

          yield* clock.adjust(0);
          expect(calls).toBe(1);

          yield* clock.adjust(999);
          expect(calls).toBe(1);

          yield* clock.adjust(1);
          const ready = yield* Fiber.join(fiber);

          expect(ready).toBe(true);
          expect(calls).toBe(2);
          expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('ready'));
        }),
      ),
    );
  });

  it('times out deterministically under TestClock and logs timeout', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          host.execSync.mockImplementation(() => {
            throw new Error('not ready');
          });
          const { manager, logger } = setup();
          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              manager.waitForServiceReadyEffect(
                { name: 'api', run: 'serve', 'ready-check': 'probe', 'ready-timeout': 2 },
                '/workspace',
                {},
              ),
              Clock.Clock,
              clock,
            ),
          );

          yield* clock.adjust(1999);
          expect(host.execSync).toHaveBeenCalledTimes(2);
          expect(logger.error).not.toHaveBeenCalled();

          yield* clock.adjust(1);
          const ready = yield* Fiber.join(fiber);

          expect(ready).toBe(false);
          expect(host.execSync).toHaveBeenCalledTimes(2);
          expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('not ready after 2s'));
        }),
      ),
    );
  });

  it('propagates fiber interruption during readiness polling without logging timeout', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          host.execSync.mockImplementation(() => {
            throw new Error('not ready');
          });
          const { manager, logger } = setup();
          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              manager.waitForServiceReadyEffect(
                { name: 'api', run: 'serve', 'ready-check': 'probe', 'ready-timeout': 10 },
                '/workspace',
                {},
              ),
              Clock.Clock,
              clock,
            ),
          );

          yield* clock.adjust(0);
          expect(host.execSync).toHaveBeenCalledTimes(1);

          yield* Fiber.interrupt(fiber);
          const exit = yield* Fiber.await(fiber);

          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          }
          expect(logger.error).not.toHaveBeenCalled();
        }),
      ),
    );
  });

  it('deduplicates concurrent stopAllEffect calls via Deferred and Semaphore', async () => {
    let resolveRelease!: (value: boolean) => void;
    const released = new Promise<boolean>((resolve) => {
      resolveRelease = resolve;
    });
    host.releaseProcess.mockReturnValue(released);
    const { manager } = setup();
    await manager.startService({ name: 'api', run: 'serve' }, {}, '/workspace', false);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(manager.stopAllEffect);
          const second = yield* Effect.forkChild(manager.stopAllEffect);
          yield* Effect.yieldNow;
          resolveRelease(true);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
        }),
      ),
    );

    expect(host.releaseProcess).toHaveBeenCalledTimes(1);
    expect(manager.getRunningServices()).toEqual([]);
  });

  it('exposes BackgroundServicesLayer backed by WorkflowRuntimeEnv', async () => {
    const { logger, runtime } = setup();
    const layer = BackgroundServicesLayer(logger).pipe(Layer.provide(Layer.succeed(WorkflowRuntimeEnv, runtime)));
    const service = await Effect.runPromise(
      Effect.scoped(Effect.flatMap(Effect.void, () => BackgroundServices).pipe(Effect.provide(layer))),
    );
    expect(service).toBeInstanceOf(BackgroundServiceManager);
  });
});
