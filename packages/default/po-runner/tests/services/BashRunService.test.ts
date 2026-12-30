import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHostExecutionBudget } from '@agimon-ai/po-core/packageApi';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BashRunService } from '../../src/services/bashRunService';
import { Launcher } from '../../src/services/launcher';
import { RmuxBackend } from '../../src/services/rmuxBackend';
import type { IRunnerNamer } from '../../src/services/runnerNamer/type';
import type { IRunnerPaths } from '../../src/services/runnerPaths/type';
import type { RunHandle } from '../../src/types/launcher';
import type { IRmuxBackend } from '../../src/types/rmuxBackend';
import type { IRtkProcessor } from '../../src/types/rtkProcessor';
import type {
  CompleteRunnerInput,
  IRunnerRegistry,
  RegisterRunnerInput,
  RunnerRecord,
} from '../../src/types/runnerRegistry';
import type { ExitResult } from '../../src/types/spawner';
import { runnerEffectsForTest } from '../doubles';
import {
  deferred,
  FakeClock,
  FakeLogFile,
  FakeProcessControl,
  FakeRtkProcessor,
  FakeRunnerPaths,
  FakeSpawner,
} from '../doubles';
import { createTestRunnerPlatform } from '../helpers/platform';

const rmuxMocks = vi.hoisted(() => ({
  capabilities: vi.fn(async () => ({})),
  cmd: vi.fn(async () => ({})),
  displayMessage: vi.fn(),
  sessionKill: vi.fn(async () => undefined),
  captureText: vi.fn(async () => ''),
  sendText: vi.fn(async () => ({})),
  resize: vi.fn(async () => ({})),
}));

vi.mock('@rmux/sdk', () => ({
  RMUX: class {
    capabilities = rmuxMocks.capabilities;
    cmd = rmuxMocks.cmd;
    displayMessage = rmuxMocks.displayMessage;

    session() {
      const pane = {
        server: { session: () => ({ kill: rmuxMocks.sessionKill }) },
        captureText: rmuxMocks.captureText,
        sendText: rmuxMocks.sendText,
        resize: rmuxMocks.resize,
      };
      return { kill: rmuxMocks.sessionKill, pane: () => pane };
    }
  },
}));

const THRESHOLD_MS = 60_000;
const OUTPUT_UPDATE_POLL_MS = 100;

/** Records what was registered without touching the real registry. */
class RecordingRegistry implements IRunnerRegistry {
  readonly registered: RegisterRunnerInput[] = [];
  readonly completed: Array<{ id: string; outcome: CompleteRunnerInput }> = [];
  readonly released: string[] = [];

  async register(input: RegisterRunnerInput): Promise<RunnerRecord> {
    this.registered.push(input);
    return { ...input, startedAt: 'now', state: 'running', promoted: false, hostPid: 1 };
  }

  async list(): Promise<RunnerRecord[]> {
    return [];
  }

  async listBySession(): Promise<RunnerRecord[]> {
    return [];
  }

  async listByRootSession(): Promise<RunnerRecord[]> {
    return [];
  }

  async listAll(): Promise<RunnerRecord[]> {
    return [];
  }

  async get(): Promise<RunnerRecord | undefined> {
    return undefined;
  }

  async markPromoted(): Promise<RunnerRecord | undefined> {
    return undefined;
  }

  async requestTermination(): Promise<RunnerRecord | undefined> {
    return undefined;
  }
  async complete(id: string, outcome: CompleteRunnerInput): Promise<RunnerRecord | undefined> {
    this.completed.push({ id, outcome });
    return undefined;
  }

  async release(name: string): Promise<void> {
    this.released.push(name);
  }

  async pruneDead(): Promise<string[]> {
    return [];
  }

  subscribe(): () => void {
    return () => undefined;
  }

  close(): void {}
}

const namer: IRunnerNamer = {
  allocate: async (_command, _sessionId, requested) => requested ?? 'derived-name',
};
const rmuxBackend: IRmuxBackend = {
  launch: async () => undefined,
  watch: async () => undefined,
  readOutcome: async () => undefined,
  stop: async () => false,
  input: async () => false,
  capture: async () => undefined,
  get: () => undefined,
};

/** `null` spawns a process that never reported a pid. */
function harness(
  pid: number | null = 4242,
  backend: IRmuxBackend = rmuxBackend,
  rtkProcessor: IRtkProcessor = new FakeRtkProcessor(),
  budget?: PoHostExecutionBudget,
  variables?: ConstructorParameters<typeof BashRunService>[10],
) {
  const spawner = new FakeSpawner(pid ?? undefined);
  const clock = new FakeClock();
  const registry = new RecordingRegistry();
  const control = new FakeProcessControl(new Set([4242]));
  const launcherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-native-'));
  const logFile = new FakeLogFile();
  // Unit launches use an explicit environment, not markers inherited from the test host's Po version.
  const launcher = new Launcher(
    spawner,
    control,
    logFile,
    clock,
    new FakeRunnerPaths(launcherRoot),
    undefined,
    {},
    undefined,
    createTestRunnerPlatform(),
    runnerEffectsForTest(),
  );
  return {
    service: new BashRunService(
      runnerEffectsForTest(),
      launcher,
      backend,
      namer,
      registry,
      clock,
      rtkProcessor,
      '/admitted',
      undefined,
      budget,
      variables,
    ),
    spawner,
    clock,
    registry,
    control,
    rtkProcessor,
    logFile,
  };
}

const request = { command: 'echo hi', cwd: '/repo', sessionId: 'session-a' };

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe('native launch contract', () => {
  it('resolves profile variables per command and shares a snapshot across mux and native fallback', async () => {
    const launch = vi.fn(rmuxBackend.launch);
    let values: Record<string, string> = { DEBUG: 'true' };
    const variables = vi.fn(() => Effect.succeed(values));
    const { service, spawner } = harness(4242, { ...rmuxBackend, launch }, undefined, undefined, () => ({ variables }));
    await service.run({ ...request, background: true });
    expect(launch.mock.calls[0]?.[0].variables).toEqual({ DEBUG: 'true' });
    expect(spawner.last.request.env.DEBUG).toBe('true');
    spawner.last.exit({ code: 0, signal: null });
    values = { MODE: 'profile' };
    await service.run({ ...request, background: true, backend: 'native', env: { MODE: 'explicit' } });
    expect(spawner.last.request.env).not.toHaveProperty('DEBUG');
    expect(spawner.last.request.env.MODE).toBe('explicit');
    expect(variables).toHaveBeenCalledTimes(2);
    spawner.last.exit({ code: 0, signal: null });
  });

  it('bypasses the mux chain and forwards environment with ownership intact', async () => {
    const launch = vi.fn(async () => {
      throw new Error('mux must not be used');
    });
    const { service, spawner, registry } = harness(4242, { ...rmuxBackend, launch });
    const result = await service.run({
      ...request,
      background: true,
      backend: 'native',
      env: { SERVICE_PORT: '49123', PO_SESSION_ID: 'forged' },
    });
    expect(result).toMatchObject({ kind: 'promoted', backend: 'native' });
    expect(launch).not.toHaveBeenCalled();
    expect(spawner.last).toBeDefined();
    expect(registry.registered[0]).toMatchObject({ sessionId: 'session-a', backend: 'native', interactive: false });
    expect(spawner.last.request.env).toMatchObject({ SERVICE_PORT: '49123', PO_SESSION_ID: 'session-a' });
    expect(spawner.last.request.env).not.toHaveProperty('PI_SESSION_ID');
    spawner.last.exit({ code: 0, signal: null });
  });
});

describe('host-wide resource admission', () => {
  it.each(['committed', 'write failed', 'cancelled'])(
    'gates a racing host grant until queue persistence is %s',
    async (outcome) => {
      const commit = deferred<void>();
      const exit = deferred<ExitResult>();
      const caller = new AbortController();
      const release = vi.fn();
      const callbackFailed = vi.fn();
      const onQueued = vi.fn(() => commit.promise);
      const launch = vi.fn(async (): Promise<RunHandle> => ({
        id: 'process',
        name: 'fixture',
        pid: 42,
        logPath: '/unused.log',
        backend: 'rmux',
        completion: () => exit.promise,
        detach() {},
        output: async () => '',
        stop: async () => false,
      }));
      const acquire = vi.fn<PoHostExecutionBudget['acquire']>(async (_signal, options) => {
        // Deliberately grant without waiting for persistence, unlike today's Node host.
        void Promise.resolve(options?.onQueued?.({ position: 1, buckets: options.buckets! })).catch(callbackFailed);
        return release;
      });
      const { service, registry } = harness(4242, { ...rmuxBackend, launch }, new FakeRtkProcessor(), {
        acquire,
        getCommandCaps: () => [{ id: 'prints', limit: 1, commands: ['printf'] }],
        getSnapshot: () => ({ running: 1, queued: 0, limit: 1 }),
      });
      try {
        const run = service.run({
          ...request,
          command: 'printf hello',
          signal: caller.signal,
          onQueued,
          waitForExit: true,
        });
        await vi.waitFor(() => expect(onQueued).toHaveBeenCalledOnce());
        expect(acquire).toHaveBeenCalledWith(expect.any(AbortSignal), expect.objectContaining({ buckets: ['prints'] }));
        expect(launch).not.toHaveBeenCalled();
        expect(registry.registered).toHaveLength(0);
        if (outcome === 'cancelled') caller.abort();
        if (outcome === 'write failed') commit.reject(new Error('manifest write failed'));
        else commit.resolve();
        if (outcome === 'committed') {
          await vi.waitFor(() => expect(registry.registered).toHaveLength(1));
          expect(release).not.toHaveBeenCalled();
          exit.resolve({ code: 0, signal: null });
          await expect(run).resolves.toMatchObject({ kind: 'completed' });
        } else {
          await expect(run).resolves.toMatchObject({
            kind: 'failed',
            ...(outcome === 'cancelled' ? { reason: 'cancelled' } : { error: 'manifest write failed' }),
          });
          expect(launch).not.toHaveBeenCalled();
        }
        if (outcome === 'write failed') expect(callbackFailed).toHaveBeenCalledWith(new Error('manifest write failed'));
        else expect(callbackFailed).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledOnce();
      } finally {
        commit.resolve();
        exit.resolve({ code: 0, signal: null });
        await service.dispose();
      }
    },
  );

  it('returns a queue-full error without reporting a queued stage', async () => {
    const onQueued = vi.fn();
    const { service, spawner } = harness(4242, rmuxBackend, new FakeRtkProcessor(), {
      acquire: async () => {
        throw new Error('The host heavy-job queue is full');
      },
      getCommandCaps: () => [{ id: 'prints', limit: 1, commands: ['printf'] }],
      getSnapshot: () => ({ running: 1, queued: 128, limit: 1 }),
    });
    await expect(service.run({ ...request, command: 'printf hello', onQueued })).resolves.toMatchObject({
      kind: 'failed',
      error: expect.stringContaining('queue is full'),
    });
    expect(onQueued).not.toHaveBeenCalled();
    expect(spawner.children).toHaveLength(0);
    await service.dispose();
  });

  it('retains a slot after background promotion until the child exits', async () => {
    const release = vi.fn();
    const acquire = vi.fn(async () => release);
    const { service, spawner } = harness(4242, rmuxBackend, new FakeRtkProcessor(), {
      acquire,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 2 }),
    });
    const result = await service.run({ ...request, command: 'pnpm test', background: true });
    expect(result.kind).toBe('promoted');
    expect(acquire).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit({ code: 0, signal: null });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });

  it('records the launched PID before returning a promoted heavy runner', async () => {
    const release = Object.assign(vi.fn(), { attachProcess: vi.fn(async () => undefined) });
    const { service, registry, spawner } = harness(4242, rmuxBackend, new FakeRtkProcessor(), {
      acquire: async () => release,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 1 }),
    });
    await expect(service.run({ ...request, command: 'pnpm test', background: true })).resolves.toMatchObject({
      kind: 'promoted',
    });
    expect(registry.registered).toHaveLength(1);
    expect(release.attachProcess).toHaveBeenCalledWith(4242);
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit({ code: 0, signal: null });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });

  it.each([
    { stopped: false, abort: false },
    { stopped: true, abort: false },
    { stopped: false, abort: true },
  ])('keeps attachment failure tracked (stopped=$stopped, abort=$abort)', async ({ stopped, abort }) => {
    let finish: (result: ExitResult) => void = () => undefined;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const stop = vi.fn(async () => {
      if (stopped) finish({ code: null, signal: 'SIGTERM' });
      return true; // Even an acknowledged stop may leave the process live.
    });
    const handle: RunHandle = {
      id: 'attached-runner',
      name: 'derived-name',
      pid: 4242,
      logPath: '/logs/attached-runner.log',
      backend: 'rmux',
      output: async () => '',
      completion: () => completion,
      detach: () => undefined,
      stop,
    };
    const backend: IRmuxBackend = { ...rmuxBackend, launch: async ({ id }) => ({ ...handle, id }) };
    const controller = new AbortController();
    const release = Object.assign(vi.fn(), {
      attachProcess: vi.fn(async () => {
        if (abort) controller.abort();
        throw new Error('attach failed');
      }),
    });
    const { service, registry, clock } = harness(4242, backend, new FakeRtkProcessor(), {
      acquire: async () => release,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 1 }),
    });
    const running = service.run({ ...request, command: 'pnpm test', background: true, signal: controller.signal });
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    await clock.advance(OUTPUT_UPDATE_POLL_MS);
    const result = await running;
    expect(stop).toHaveBeenCalledOnce();
    expect(registry.registered).toHaveLength(1);
    expect(result).toMatchObject({ kind: 'failed', error: 'attach failed' });
    if (!stopped) {
      expect(registry.completed).toEqual([]);
      expect(release).not.toHaveBeenCalled();
      finish({ code: 0, signal: null });
    }
    await flushPromises();
    expect(registry.completed).toHaveLength(1);
    expect(release).toHaveBeenCalledOnce();
  });

  it('supervises and holds admission after a registry write fails', async () => {
    const release = vi.fn();
    let finish!: (outcome: ExitResult) => void;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const stop = vi.fn(async () => false);
    const backend: IRmuxBackend = {
      ...rmuxBackend,
      launch: async ({ id, name }) => ({
        id,
        name,
        pid: 4242,
        logPath: '/logs/runner.log',
        backend: 'rmux',
        output: async () => '',
        completion: () => completion,
        detach: () => undefined,
        stop,
      }),
    };
    const { service, registry } = harness(4242, backend, new FakeRtkProcessor(), {
      acquire: async () => release,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 1 }),
    });
    const register = registry.register.bind(registry);
    vi.spyOn(registry, 'register').mockImplementationOnce(async (input) => {
      await register(input);
      throw new Error('registry persistence failed');
    });
    await expect(service.run({ ...request, command: 'pnpm test' })).resolves.toMatchObject({
      kind: 'failed',
      error: 'registry persistence failed',
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(registry.completed).toEqual([]);
    expect(release).not.toHaveBeenCalled();
    finish({ code: null, signal: 'SIGTERM' });
    await vi.waitFor(() => expect(registry.completed).toHaveLength(1));
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([false, true])('does not launch a cancelled queued command (interactive=%s)', async (interactive) => {
    const acquire = vi.fn(
      (signal?: AbortSignal) =>
        new Promise<() => void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const controller = new AbortController();
    const { service, spawner } = harness(4242, rmuxBackend, new FakeRtkProcessor(), {
      acquire,
      getSnapshot: () => ({ running: 2, queued: 1, limit: 2 }),
    });
    const running = service.run({ ...request, command: 'pnpm test', interactive, signal: controller.signal });
    await flushPromises();
    controller.abort(new Error('queue cancelled'));
    await expect(running).resolves.toMatchObject({ kind: 'failed', error: 'queue cancelled', reason: 'cancelled' });
    expect(spawner.children).toHaveLength(0);
  });

  it.each(['budget', 'mux'] as const)('does not retry failed %s acquisition', async (failure) => {
    const release = vi.fn();
    const primary = new Error(`${failure} unavailable`);
    const acquire = vi.fn(async () => {
      if (failure === 'budget') throw primary;
      return release;
    });
    const launch = vi.fn(async () => {
      throw primary;
    });
    const { service, spawner, registry } = harness(4242, { ...rmuxBackend, launch }, undefined, {
      acquire,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 2 }),
    });
    await expect(service.run({ ...request, command: 'pnpm test' })).resolves.toMatchObject({
      kind: 'failed',
      error: primary.message,
      reason: 'launch_failed',
    });
    expect(acquire).toHaveBeenCalledOnce();
    expect(launch).toHaveBeenCalledTimes(failure === 'mux' ? 1 : 0);
    expect(release).toHaveBeenCalledTimes(failure === 'mux' ? 1 : 0);
    expect(spawner.children).toHaveLength(0);
    expect(registry.registered).toHaveLength(0);
  });
  it('releases admission when no process is started', async () => {
    const release = vi.fn();
    const { service } = harness(null, rmuxBackend, new FakeRtkProcessor(), {
      acquire: async () => release,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 2 }),
    });
    await expect(service.run({ ...request, command: 'pnpm test' })).resolves.toMatchObject({
      kind: 'failed',
      reason: 'launch_failed',
    });
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([{ command: 'git status' }, { command: 'git status', interactive: true }])(
    'does not queue the lightweight command $command with interactive=$interactive',
    async (options) => {
      const acquire = vi.fn(async () => () => undefined);
      const { service, spawner } = harness(4242, rmuxBackend, new FakeRtkProcessor(), {
        acquire,
        getSnapshot: () => ({ running: 0, queued: 0, limit: 2 }),
      });
      await service.run({ ...request, ...options, background: true });
      expect(acquire).not.toHaveBeenCalled();
      if (spawner.children.length) spawner.last.exit({ code: 0, signal: null });
    },
  );
  it('releases an interactive heavy slot when RMUX is unavailable', async () => {
    const release = vi.fn();
    const acquire = vi.fn(async () => release);
    const { service } = harness(4242, rmuxBackend, new FakeRtkProcessor(), {
      acquire,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 2 }),
    });
    await expect(service.run({ ...request, command: 'pnpm test', interactive: true })).resolves.toMatchObject({
      kind: 'failed',
      reason: 'launch_failed',
    });
    expect(acquire).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });
});

describe('BashRunService', () => {
  it('uses a compact timestamped URL-safe runner ID', async () => {
    const { service } = harness();

    const result = await service.run({ ...request, background: true });

    expect(result.id).toMatch(/^[a-z0-9]+-[A-Za-z0-9_-]{4}$/);
  });

  it('returns the output when the command finishes inside the window', async () => {
    const { service, spawner } = harness();
    const running = service.run(request);

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('hi\n');
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit({ code: 0, signal: null });

    await expect(running).resolves.toMatchObject({
      kind: 'completed',
      name: 'derived-name',
      output: 'hi\n',
      exitCode: 0,
      signal: null,
      backend: 'native',
    });
  });

  it('reports a log write failure without crashing the host process', async () => {
    const release = vi.fn();
    const { service, spawner, logFile, registry } = harness(4242, rmuxBackend, new FakeRtkProcessor(), {
      acquire: async () => release,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 1 }),
    });
    logFile.failAppendWith = new Error('disk full');
    const running = service.run({ ...request, command: 'pnpm test' });

    await vi.waitFor(() => expect(registry.registered).toHaveLength(1));
    expect(() => spawner.last.emit('unwritten output\n')).not.toThrow();
    await flushPromises();
    expect(registry.completed).toEqual([]);
    expect(release).not.toHaveBeenCalled();
    spawner.last.exit({ code: null, signal: 'SIGTERM' });
    await expect(running).resolves.toMatchObject({ kind: 'failed', error: 'disk full', reason: 'supervision_failed' });
    expect(release).toHaveBeenCalledOnce();
    expect(registry.completed).toHaveLength(1);
  });
  it('attaches RTK output only after preserving the completed raw result', async () => {
    const process = vi.fn(async () => ({
      kind: 'processed' as const,
      result: { filter: 'cargo-test' as const, head: '', output: '2 passed\n', bytes: 9, lines: 1 },
    }));
    const { service, spawner } = harness(4242, rmuxBackend, { process });
    const running = service.run({ ...request, command: 'cargo test' });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('verbose raw output\n');
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit({ code: 0, signal: null });

    await expect(running).resolves.toMatchObject({
      kind: 'completed',
      output: 'verbose raw output\n',
      rtkOutput: { filter: 'cargo-test', output: '2 passed\n' },
    });
    expect(process).toHaveBeenCalledWith({
      command: 'cargo test',
      logPath: expect.stringMatching(/^\/logs\/.+\.log$/u),
    });
  });

  it('preserves a successful command result when RTK falls back', async () => {
    const process = vi.fn(async () => ({
      kind: 'fallback' as const,
      warning: 'Warning: RTK is unavailable; showing raw output.',
    }));
    const { service, spawner } = harness(4242, rmuxBackend, { process });
    const running = service.run({ ...request, command: 'cargo test' });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('raw output\n');
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit({ code: 0, signal: null });

    await expect(running).resolves.toMatchObject({
      kind: 'completed',
      output: 'raw output\n',
      exitCode: 0,
      rtkWarning: 'Warning: RTK is unavailable; showing raw output.',
    });
  });
  it('keeps the command result when the RTK processor throws', async () => {
    const rtkProcessor = new FakeRtkProcessor();
    rtkProcessor.failWith = new Error('spawn EACCES');
    const { service, spawner } = harness(4242, rmuxBackend, rtkProcessor);
    const running = service.run({ ...request, command: 'cargo test' });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('raw output\n');
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit({ code: 0, signal: null });

    await expect(running).resolves.toMatchObject({
      kind: 'completed',
      output: 'raw output\n',
      exitCode: 0,
      rtkWarning: 'Warning: RTK processing failed; showing raw output.',
    });
  });

  it('streams changed foreground output and stops polling after completion', async () => {
    const { service, spawner, clock } = harness();
    const updates: string[] = [];
    const running = service.run({ ...request, onOutput: (output) => updates.push(output) });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('one\n');
    await clock.advance(OUTPUT_UPDATE_POLL_MS);
    await flushPromises();
    expect(updates).toEqual(['one\n']);

    await clock.advance(OUTPUT_UPDATE_POLL_MS);
    await flushPromises();
    expect(updates).toEqual(['one\n']);

    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('two\n');
    await clock.advance(OUTPUT_UPDATE_POLL_MS);
    expect(updates).toEqual(['one\n', 'one\ntwo\n']);

    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit();
    await running;
    expect(clock.pending).toBe(0);
  });

  it('flushes output when a command completes before the first poll', async () => {
    const { service, spawner, clock } = harness();
    const updates: string[] = [];
    const running = service.run({ ...request, onOutput: (output) => updates.push(output) });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('quick\n');
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit();

    await running;
    expect(updates).toEqual(['quick\n']);
    expect(clock.pending).toBe(0);
  });

  it('streams output from an RMUX-backed foreground handle', async () => {
    let output = '';
    let finish: (result: ExitResult) => void = () => undefined;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const handle: RunHandle = {
      id: 'rmux-id',
      name: 'derived-name',
      pid: 4242,
      logPath: '/logs/rmux.log',
      backend: 'rmux',
      backendTarget: 'po-runner-rmux-id',
      output: async () => output,
      completion: () => completion,
      detach: () => undefined,
      stop: async () => true,
    };
    const backend: IRmuxBackend = { ...rmuxBackend, launch: async () => handle };
    const { service, clock } = harness(4242, backend);
    const updates: string[] = [];
    const running = service.run({ ...request, onOutput: (snapshot) => updates.push(snapshot) });

    await flushPromises();
    output = 'rmux output\n';
    await clock.advance(OUTPUT_UPDATE_POLL_MS);
    expect(updates).toEqual(['rmux output\n']);

    finish({ code: 0, signal: null });
    await running;
    expect(clock.pending).toBe(0);
  });

  it('reports a non-zero exit rather than treating it as a failure', async () => {
    const { service, spawner } = harness();
    const running = service.run(request);

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit({ code: 2, signal: null });

    await expect(running).resolves.toMatchObject({ kind: 'completed', exitCode: 2 });
  });

  it('promotes a command that outlives the threshold after flushing its output', async () => {
    const { service, spawner, clock, registry } = harness();
    const updates: string[] = [];
    const running = service.run({ ...request, onOutput: (output) => updates.push(output) });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.emit('starting\n');
    await clock.advance(THRESHOLD_MS);

    await expect(running).resolves.toMatchObject({
      kind: 'promoted',
      name: 'derived-name',
      pid: 4242,
      backend: 'native',
      reason: 'threshold',
    });
    expect(updates).toContain('starting\n');
    expect(clock.pending).toBe(0);
    expect(registry.registered).toEqual([
      expect.objectContaining({
        name: 'derived-name',
        pid: 4242,
        command: 'echo hi',
        cwd: '/repo',
        interactive: false,
        sessionId: 'session-a',
        backend: 'native',
      }),
    ]);
  });

  it.each([
    ['background', { background: true }],
    ['interactive', { interactive: true }],
  ])('does not stream %s runs', async (_mode, options) => {
    const { service, clock } = harness();
    const updates: string[] = [];

    await service.run({ ...request, ...options, onOutput: (output) => updates.push(output) });

    expect(updates).toEqual([]);
    expect(clock.pending).toBe(0);
  });

  it('backgrounds immediately when asked, without waiting', async () => {
    const { service, clock, registry } = harness();

    await expect(service.run({ ...request, background: true })).resolves.toMatchObject({
      kind: 'promoted',
      reason: 'requested',
      backend: 'native',
    });
    expect(registry.registered).toHaveLength(1);
    expect(clock.pending).toBe(0);
  });

  it('releases a promoted runner when its process exits', async () => {
    const { service, spawner, registry } = harness();
    await service.run({ ...request, background: true });

    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit();
    await Promise.resolve();
    await Promise.resolve();

    expect(registry.released).toEqual([]);
  });

  it('honours a requested runner name', async () => {
    const { service } = harness();
    const result = await service.run({ ...request, background: true, name: 'web' });
    expect(result).toMatchObject({ name: 'web', backend: 'native' });
  });

  it('cancels the threshold timer once the command finishes', async () => {
    const { service, spawner, clock } = harness();
    const running = service.run(request);

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit();
    await running;

    expect(clock.pending).toBe(0);
  });

  it('reports a command that never started as a failure', async () => {
    const { service, spawner } = harness();
    const running = service.run(request);

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.fail(new Error('spawn ENOENT'));
    spawner.last.exit();

    // The launch returned a process, so losing it afterwards is a supervision failure.
    await expect(running).resolves.toMatchObject({
      kind: 'failed',
      name: 'derived-name',
      error: 'spawn ENOENT',
      reason: 'supervision_failed',
    });
  });

  it('refuses to background a command that never got a pid', async () => {
    const { service, registry } = harness(null);

    await expect(service.run({ ...request, background: true })).resolves.toMatchObject({ kind: 'failed' });
    expect(registry.registered).toEqual([]);
  });

  it('keeps a runner and its permit until exit if abort stop is acknowledged but ineffective', async () => {
    const release = vi.fn();
    let finish!: (outcome: ExitResult) => void;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const stop = vi.fn(async () => true);
    const handle: RunHandle = {
      id: 'rmux-abort',
      name: 'derived-name',
      pid: 4242,
      logPath: '/logs/rmux-abort.log',
      backend: 'rmux',
      output: async () => 'partial output',
      completion: () => completion,
      detach: () => undefined,
      stop,
    };
    const backend: IRmuxBackend = { ...rmuxBackend, launch: async ({ id }) => ({ ...handle, id }) };
    const { service, registry, clock } = harness(4242, backend, new FakeRtkProcessor(), {
      acquire: async () => release,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 1 }),
    });
    const controller = new AbortController();
    const running = service.run({ ...request, command: 'pnpm test', signal: controller.signal });

    await flushPromises();
    controller.abort();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    await clock.advance(OUTPUT_UPDATE_POLL_MS);

    await expect(running).resolves.toMatchObject({ kind: 'promoted' });
    expect(stop).toHaveBeenCalledOnce();
    expect(registry.registered).toHaveLength(1);
    expect(registry.completed).toEqual([]);
    expect(release).not.toHaveBeenCalled();
    finish({ code: null, signal: 'SIGTERM' });
    await vi.waitFor(() => expect(registry.completed).toHaveLength(1));
    expect(release).toHaveBeenCalledOnce();
  });

  it('keeps a promoted runner alive when the tool call signal aborts after the handoff', async () => {
    let finish: (result: ExitResult) => void = () => undefined;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const stop = vi.fn(async () => {
      finish({ code: null, signal: 'SIGTERM' });
      return true;
    });
    const handle: RunHandle = {
      id: 'rmux-background-abort',
      name: 'derived-name',
      pid: 4242,
      logPath: '/logs/rmux-background-abort.log',
      backend: 'rmux',
      output: async () => '',
      completion: () => completion,
      detach: () => undefined,
      stop,
    };
    const backend: IRmuxBackend = { ...rmuxBackend, launch: async ({ id }) => ({ ...handle, id }) };
    const { service, registry } = harness(4242, backend);
    const controller = new AbortController();

    await expect(service.run({ ...request, background: true, signal: controller.signal })).resolves.toMatchObject({
      kind: 'promoted',
    });
    controller.abort();
    await flushPromises();

    expect(stop).not.toHaveBeenCalled();
    expect(registry.completed).toEqual([]);

    finish({ code: 0, signal: null });
    await flushPromises();

    expect(registry.completed).toEqual([
      { id: registry.registered[0]?.id, outcome: { reason: 'completed', code: 0, signal: null } },
    ]);
  });

  it('stops a runner whose tool call aborted while it was being promoted', async () => {
    let finish: (result: ExitResult) => void = () => undefined;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const stop = vi.fn(async () => {
      finish({ code: null, signal: 'SIGTERM' });
      return true;
    });
    const handle: RunHandle = {
      id: 'rmux-promotion-abort',
      name: 'derived-name',
      pid: 4242,
      logPath: '/logs/rmux-promotion-abort.log',
      backend: 'rmux',
      output: async () => '',
      completion: () => completion,
      detach: () => undefined,
      stop,
    };
    const backend: IRmuxBackend = { ...rmuxBackend, launch: async ({ id }) => ({ ...handle, id }) };
    const { service, registry } = harness(4242, backend);
    const controller = new AbortController();
    const markPromoted = registry.markPromoted.bind(registry);
    registry.markPromoted = async () => {
      controller.abort();
      return markPromoted();
    };

    await service.run({ ...request, background: true, signal: controller.signal });
    await flushPromises();

    expect(stop).toHaveBeenCalledOnce();
    expect(registry.completed).toEqual([
      {
        id: registry.registered[0]?.id,
        outcome: { reason: 'stopped', code: null, signal: 'SIGTERM', terminationReason: 'request_cancelled' },
      },
    ]);
  });

  it('preserves promoted completion when abort stop rejects', async () => {
    let finish: (result: ExitResult) => void = () => undefined;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const stop = vi.fn(async () => {
      throw new Error('stop rejected');
    });
    const handle: RunHandle = {
      id: 'rmux-background-stop-rejection',
      name: 'derived-name',
      pid: 4242,
      logPath: '/logs/rmux-background-stop-rejection.log',
      backend: 'rmux',
      output: async () => '',
      completion: () => completion,
      detach: () => undefined,
      stop,
    };
    const backend: IRmuxBackend = { ...rmuxBackend, launch: async ({ id }) => ({ ...handle, id }) };
    const { service, registry } = harness(4242, backend);
    const controller = new AbortController();

    const markPromoted = registry.markPromoted.bind(registry);
    registry.markPromoted = async () => {
      controller.abort();
      return markPromoted();
    };

    try {
      await service.run({ ...request, background: true, signal: controller.signal });
      await flushPromises();

      expect(registry.completed).toEqual([]);

      finish({ code: 7, signal: null });
      await flushPromises();

      expect(registry.completed).toEqual([
        {
          id: registry.registered[0]?.id,
          outcome: { reason: 'stopped', code: 7, signal: null, terminationReason: 'request_cancelled' },
        },
      ]);
    } finally {
      // no-op
    }
  });

  it('does not launch an already aborted command', async () => {
    const { service, registry } = harness();
    const controller = new AbortController();
    controller.abort();

    await expect(service.run({ ...request, signal: controller.signal })).resolves.toMatchObject({
      kind: 'failed',
      error: 'Operation aborted',
    });
    expect(registry.registered).toEqual([]);
  });

  it('releases capacity without a native fallback when cancelled during mux acquisition', async () => {
    const controller = new AbortController();
    const release = vi.fn();
    const launch = vi.fn(async () => {
      controller.abort();
      return undefined;
    });
    const { service, spawner, registry } = harness(4242, { ...rmuxBackend, launch }, undefined, {
      acquire: async () => release,
      getSnapshot: () => ({ running: 1, queued: 0, limit: 1 }),
    });
    await expect(service.run({ ...request, command: 'pnpm test', signal: controller.signal })).resolves.toMatchObject({
      kind: 'failed',
      reason: 'cancelled',
    });
    expect(launch).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(spawner.children).toHaveLength(0);
    expect(registry.registered).toEqual([]);
  });
  it('stops the command at an explicit timeout instead of promoting it', async () => {
    const { service, clock, registry, control, spawner } = harness();
    const running = service.run({ ...request, timeoutMs: 5_000 });

    await vi.waitFor(() => expect(registry.registered).toHaveLength(1));
    await clock.advance(5_000);
    // The stop path polls for liveness, so the process has to actually die.
    await vi.waitFor(() => expect(control.signals).toHaveLength(1));
    control.die(4242);
    spawner.last.exit({ code: null, signal: 'SIGTERM' });
    await clock.advance(OUTPUT_UPDATE_POLL_MS);

    await expect(running).resolves.toMatchObject({
      kind: 'completed',
      timedOut: true,
      exitCode: null,
      signal: 'SIGTERM',
    });
    expect(registry.registered).toHaveLength(1);
  });

  it('still promotes when the timeout sits beyond the threshold', async () => {
    const { service, clock, registry } = harness();
    const running = service.run({ ...request, timeoutMs: 120_000 });

    await vi.waitFor(() => expect(registry.registered).toHaveLength(1));
    await clock.advance(THRESHOLD_MS);

    await expect(running).resolves.toMatchObject({ kind: 'promoted', reason: 'threshold' });
    expect(registry.registered).toHaveLength(1);
  });

  it('sequence stages wait through the threshold and still enforce their own timeout', async () => {
    const { service, clock, registry, control, spawner } = harness();
    let settled = false;
    const running = service.run({ ...request, waitForExit: true, timeoutMs: 120_000 }).then((result) => {
      settled = true;
      return result;
    });
    await vi.waitFor(() => expect(registry.registered).toHaveLength(1));
    await clock.advance(THRESHOLD_MS);
    expect(settled).toBe(false);
    await clock.advance(THRESHOLD_MS);
    await flushPromises();
    control.die(4242);
    spawner.last.exit({ code: null, signal: 'SIGTERM' });
    await clock.advance(OUTPUT_UPDATE_POLL_MS);
    await expect(running).resolves.toMatchObject({ kind: 'completed', timedOut: true });
    expect(registry.registered).toHaveLength(1);
  });

  it('ignores a timeout of zero', async () => {
    const { service, spawner } = harness();
    const running = service.run({ ...request, timeoutMs: 0 });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit();

    await expect(running).resolves.toMatchObject({ kind: 'completed', exitCode: 0 });
  });

  it('defaults the working directory to the admitted one', async () => {
    const { service, spawner } = harness();
    const running = service.run({ command: 'echo hi', sessionId: 'session-a' });

    await flushPromises();
    await vi.waitFor(() => expect(spawner.children.length).toBeGreaterThan(0));
    spawner.last.exit();
    await running;

    expect(spawner.last.request.cwd).toBe('/admitted');
  });
});

describe('BashRunService interactive runs', () => {
  function availableRmux(): IRmuxBackend {
    let finish!: (result: ExitResult) => void;
    const completion = new Promise<ExitResult>((resolve) => {
      finish = resolve;
    });
    const handle: RunHandle = {
      id: 'rmux-id',
      name: 'derived-name',
      pid: 4242,
      logPath: '/logs/rmux.log',
      backend: 'rmux',
      backendTarget: 'po-runner-rmux-id',
      output: async () => '',
      completion: () => completion,
      detach: () => undefined,
      stop: async () => {
        finish({ code: null, signal: 'SIGTERM' });
        return true;
      },
    };
    return { ...rmuxBackend, launch: async () => handle };
  }

  it('hosts the command in RMUX and backgrounds it straight away', async () => {
    const { service, registry } = harness(4242, availableRmux());

    const result = await service.run({ ...request, interactive: true });

    expect(result).toMatchObject({ kind: 'promoted', reason: 'interactive', name: 'derived-name', backend: 'rmux' });
    expect(registry.registered[0]).toMatchObject({ interactive: true, backend: 'rmux' });
  });

  it('keeps an interactive sequence stage supervised until exit instead of promoting it', async () => {
    const { service, registry, clock } = harness(4242, availableRmux());
    const started = vi.fn();
    let settled = false;
    const running = service
      .run({ ...request, interactive: true, waitForExit: true, timeoutMs: 120_000, onStarted: started })
      .then((result) => {
        settled = true;
        return result;
      });
    await flushPromises();
    expect(started).toHaveBeenCalledOnce();
    await clock.advance(THRESHOLD_MS);
    expect(settled).toBe(false);
    await clock.advance(THRESHOLD_MS);
    expect(await running).toMatchObject({ kind: 'completed', timedOut: true, backend: 'rmux' });
    expect(registry.registered[0]).toMatchObject({ interactive: true });
    expect(registry.completed).toHaveLength(1);
  });
  it('prefers an explicit background request over the interactive reason', async () => {
    const { service } = harness(4242, availableRmux());
    const result = await service.run({ ...request, interactive: true, background: true });
    expect(result).toMatchObject({ reason: 'requested' });
  });

  it('fails instead of falling back when no multiplexer is available', async () => {
    const { service, registry } = harness();

    await expect(service.run({ ...request, interactive: true })).resolves.toMatchObject({
      kind: 'failed',
      name: 'derived-name',
      error: 'A terminal needs rmux or tmux, and neither is available on this machine.',
    });
    expect(registry.registered).toEqual([]);
  });

  it('hosts a preferred terminal in RMUX when it is available', async () => {
    const { service, registry } = harness(4242, availableRmux());

    const result = await service.run({ ...request, preferInteractive: true, background: true });

    expect(result).toMatchObject({ kind: 'promoted', backend: 'rmux' });
    expect(registry.registered[0]).toMatchObject({ interactive: true, backend: 'rmux' });
  });

  it('falls back to plain output when a preferred terminal is unavailable', async () => {
    const { service, registry } = harness();

    const result = await service.run({ ...request, preferInteractive: true, background: true });

    expect(result).toMatchObject({ kind: 'promoted', reason: 'requested' });
    expect(registry.registered[0]).toMatchObject({ interactive: false });
    expect(registry.registered[0]?.backend).not.toBe('rmux');
  });
});

const RMUX_TARGET = 'po-runner-run-a';
const RMUX_PID = 4242;
let rmuxRoot = '';
const rmuxPaths: IRunnerPaths = {
  repositoryPath: async () => '/repo',
  setSessionId: () => undefined,
  logDirectory: () => path.join(rmuxRoot, 'logs'),
  stateDirectory: () => path.join(rmuxRoot, 'state'),
  storeDirectory: () => rmuxRoot,
  logPathFor: (id) => path.join(rmuxRoot, 'logs', `${id}.log`),
  rotatedLogPathFor: (id) => path.join(rmuxRoot, 'logs', `${id}.1.log`),
  rawLogPathFor: (id) => path.join(rmuxRoot, 'logs', `${id}.log.raw`),
  statePathFor: (id) => path.join(rmuxRoot, 'state', `${id}.json`),
  ensureDirectories: async () => {
    fs.mkdirSync(path.join(rmuxRoot, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(rmuxRoot, 'state'), { recursive: true });
  },
  sweepHistory: async () => ({ removed: [], errors: [] }),
};

let rmuxPanePid = RMUX_PID;
let rmuxPaneDead = false;
let rmuxPaneExists = true;
let processKill: ReturnType<typeof vi.spyOn>;
let emitWarning: ReturnType<typeof vi.spyOn>;

describe('RmuxBackend.stop', () => {
  const gone = () => {
    throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    rmuxMocks.capabilities.mockReset().mockResolvedValue({});
    // A session that ends with its pane is now the signal the backend reads, so
    // has-session has to answer honestly rather than succeed at everything.
    rmuxMocks.cmd.mockReset().mockImplementation(async (...args: unknown[]) => {
      if (args[0] === 'has-session') return { returnCode: rmuxPaneExists ? 0 : 1 };
      return {};
    });
    rmuxMocks.sessionKill.mockReset().mockResolvedValue(undefined);
    rmuxMocks.captureText.mockReset().mockResolvedValue('');
    rmuxMocks.sendText.mockReset().mockResolvedValue({});
    rmuxMocks.resize.mockReset().mockResolvedValue({});
    vi.useFakeTimers();
    rmuxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-rmux-test-'));
    rmuxPanePid = RMUX_PID;
    rmuxPaneDead = false;
    rmuxPaneExists = true;
    rmuxMocks.displayMessage.mockImplementation(async (format: string) => {
      if (!rmuxPaneExists) throw new Error('target not found');
      if (format === '#{pane_pid}') return { message: String(rmuxPanePid) };
      if (format === '#{pane_dead}:#{pane_dead_status}:#{session_name}') {
        return { message: rmuxPaneDead ? '1:143:po-runner-run-a' : '0::po-runner-run-a' };
      }
      return { message: '' };
    });
    rmuxMocks.sessionKill.mockImplementation(async () => {
      rmuxPaneExists = false;
    });
    processKill = vi
      .spyOn(process, 'kill')
      .mockImplementation((_pid: number, signal?: string | number) =>
        signal === 0 && (rmuxPaneDead || !rmuxPaneExists) ? gone() : true,
      );
    emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
  });

  afterEach(() => {
    processKill.mockRestore();
    emitWarning.mockRestore();
    fs.rmSync(rmuxRoot, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('does not confirm a stop from a failed session query even when the PID is gone', async () => {
    processKill.mockImplementation(gone);
    rmuxMocks.cmd.mockRejectedValueOnce(new Error('secret'));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });
    await expect(backend.stop(RMUX_TARGET, RMUX_PID)).resolves.toBe(false);
    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('Could not query RMUX session'));
    expect(JSON.stringify(emitWarning.mock.calls)).not.toContain('secret');
    expect(rmuxMocks.sessionKill).not.toHaveBeenCalled();
  });

  it('waits for real exit evidence after a failed pane read', async () => {
    rmuxPaneDead = true;
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });
    const handle = await backend.launch({
      id: 'run-a',
      name: 'run-a',
      command: 'echo done',
      cwd: '/repo',
      sessionId: 'session-a',
      interactive: false,
    });
    rmuxMocks.displayMessage.mockRejectedValueOnce(new Error('secret'));
    fs.writeFileSync(path.join(rmuxRoot, 'state', 'run-a.log.done'), '');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(handle?.completion()).resolves.toMatchObject({ code: 143 });
    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('query RMUX pane'));
    expect(JSON.stringify(emitWarning.mock.calls)).not.toContain('secret');
    expect(rmuxMocks.sessionKill).toHaveBeenCalledOnce();
  });

  it('refuses targets outside the Po Runner namespace', async () => {
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.stop('foreign-session', RMUX_PID)).resolves.toBe(false);

    expect(rmuxMocks.capabilities).not.toHaveBeenCalled();
    expect(processKill).not.toHaveBeenCalled();
  });

  it('refuses a pane whose pid no longer matches the tracked runner', async () => {
    rmuxPanePid = 9999;
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.stop(RMUX_TARGET, RMUX_PID)).resolves.toBe(false);

    expect(processKill).not.toHaveBeenCalled();
    expect(rmuxMocks.sessionKill).not.toHaveBeenCalled();
  });

  it('returns after SIGTERM when the tracked pane exits inside the grace period', async () => {
    processKill.mockImplementation((_pid: number, signal?: string | number) => {
      if (signal === 0) return gone();
      rmuxPaneDead = true;
      return true;
    });
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.stop(RMUX_TARGET, RMUX_PID)).resolves.toBe(true);

    expect(processKill).toHaveBeenCalledWith(RMUX_PID, 'SIGTERM');
    expect(rmuxMocks.sessionKill).not.toHaveBeenCalled();
  });

  it('closes only the revalidated tracked session after the grace period', async () => {
    processKill.mockImplementation((_pid: number, signal?: string | number) => (signal === 0 ? gone() : true));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });
    const stopping = backend.stop(RMUX_TARGET, RMUX_PID);

    await vi.advanceTimersByTimeAsync(3_100);

    await expect(stopping).resolves.toBe(true);
    expect(processKill).toHaveBeenCalledWith(RMUX_PID, 'SIGTERM');
    expect(rmuxMocks.sessionKill).toHaveBeenCalledOnce();
  });

  it('refuses escalation when the pane is replaced during the grace period', async () => {
    let deadProbes = 0;
    rmuxMocks.displayMessage.mockImplementation(async (format: string) => {
      if (format === '#{pane_pid}') return { message: String(rmuxPanePid) };
      if (format === '#{pane_dead}:#{pane_dead_status}:#{session_name}') {
        deadProbes += 1;
        if (deadProbes >= 30) rmuxPanePid = 9999;
        return { message: `0::${RMUX_TARGET}` };
      }
      return { message: '' };
    });
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });
    const stopping = backend.stop(RMUX_TARGET, RMUX_PID);

    await vi.advanceTimersByTimeAsync(3_100);

    await expect(stopping).resolves.toBe(false);
    expect(rmuxMocks.sessionKill).not.toHaveBeenCalled();
  });

  it('reports an exact-session cleanup failure', async () => {
    processKill.mockImplementation((_pid: number, signal?: string | number) => (signal === 0 ? gone() : true));
    rmuxMocks.sessionKill.mockRejectedValueOnce(new Error('rmux close failed'));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });
    const stopping = backend.stop(RMUX_TARGET, RMUX_PID);

    await vi.advanceTimersByTimeAsync(3_100);

    await expect(stopping).resolves.toBe(false);
    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('rmux close failed'));
  });

  it('launches a tracked pane and resolves its monitored exit', async () => {
    rmuxPaneDead = true;
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    const handle = await backend.launch({
      id: 'run-a',
      name: 'run-a',
      command: 'echo done',
      cwd: '/repo',
      sessionId: 'session-a',
      interactive: false,
    });

    expect(handle).toMatchObject({ pid: RMUX_PID, backend: 'rmux', backendTarget: RMUX_TARGET });
    // Preserve the pane before attaching the log reader and releasing the shell.
    expect(rmuxMocks.cmd.mock.calls).toEqual([
      expect.arrayContaining(['new-session']),
      ['set-option', '-t', RMUX_TARGET, 'remain-on-exit', 'on', { check: true }],
      expect.arrayContaining(['pipe-pane']),
    ]);
    const completed = vi.fn();
    void handle?.completion().then(completed);
    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith({ code: 143, signal: null }), { timeout: 4_000 });
    expect(rmuxMocks.sessionKill).toHaveBeenCalled();
  });

  it('takes the pane pid from the call that created the pane', async () => {
    rmuxPaneDead = true;
    // A pid only the launch reports, so a handle carrying it cannot have come
    // from the follow-up display-message round trip.
    rmuxMocks.cmd.mockResolvedValueOnce({ stdout: '5150\n' });
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    const handle = await backend.launch({
      id: 'run-p',
      name: 'run-p',
      command: 'echo done',
      cwd: '/repo',
      sessionId: 'session-a',
      interactive: false,
    });

    expect(handle).toMatchObject({ pid: 5150, backend: 'rmux' });
    const completed = vi.fn();
    void handle?.completion().then(completed);
    await vi.waitFor(() => expect(completed).toHaveBeenCalled(), { timeout: 4_000 });
  });

  it.each(['pane status', 'log drain', 'session cleanup'])(
    'completes from exit evidence when the RMUX %s request stalls',
    async (stage) => {
      const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });
      const handle = await backend.launch({
        id: 'run-a',
        name: 'run-a',
        command: 'echo done | cat | tail -n 1',
        cwd: '/repo',
        sessionId: 'session-a',
        interactive: false,
      });
      const completed = vi.fn();
      void handle?.completion().then(completed);
      if (stage === 'pane status') {
        rmuxMocks.displayMessage.mockImplementation(() => new Promise(() => undefined));
        await vi.advanceTimersByTimeAsync(150);
        expect(rmuxMocks.displayMessage).toHaveBeenCalledWith('#{pane_dead}:#{pane_dead_status}:#{session_name}', {
          target: RMUX_TARGET,
        });
      } else if (stage === 'log drain') {
        rmuxMocks.cmd.mockImplementation(() => new Promise(() => undefined));
      } else {
        rmuxMocks.sessionKill.mockImplementation(() => new Promise(() => undefined));
      }
      fs.writeFileSync(path.join(rmuxRoot, 'state', 'run-a.exit.json'), '{"code":0,"signal":null}\n');
      if (stage !== 'log drain') fs.writeFileSync(path.join(rmuxRoot, 'state', 'run-a.log.done'), '');

      await vi.advanceTimersByTimeAsync(3_200);

      await vi.waitFor(() => expect(completed).toHaveBeenCalledWith({ code: 0, signal: null }), { timeout: 4_000 });
      expect(fs.existsSync(path.join(rmuxRoot, 'state', 'run-a.exit.json'))).toBe(false);
      if (stage === 'pane status') expect(rmuxMocks.displayMessage).toHaveBeenCalledTimes(2);
      else expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('Timed out cleaning up RMUX target'));
    },
  );

  it('falls back to asking for the pane pid when the launch reports none', async () => {
    rmuxPaneDead = true;
    // An rmux that prints nothing for -P -F must not take the launch down with
    // it: the pid is still one display-message away.
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    const handle = await backend.launch({
      id: 'run-q',
      name: 'run-q',
      command: 'echo done',
      cwd: '/repo',
      sessionId: 'session-a',
      interactive: false,
    });

    expect(handle).toMatchObject({ pid: RMUX_PID, backend: 'rmux' });
    expect(emitWarning).not.toHaveBeenCalledWith(expect.stringContaining('RMUX launch unavailable'));
    const completed = vi.fn();
    void handle?.completion().then(completed);
    await vi.waitFor(() => expect(completed).toHaveBeenCalled(), { timeout: 4_000 });
  });

  it('sends input only through the exact RMUX pane', async () => {
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.input(RMUX_TARGET, 'status\n')).resolves.toBe(true);

    expect(rmuxMocks.sendText).toHaveBeenCalledWith('status\n');
  });

  it('reads persisted RMUX exit evidence', async () => {
    await rmuxPaths.ensureDirectories();
    fs.writeFileSync(path.join(rmuxRoot, 'state', 'run-a.exit.json'), '{"code":7,"signal":null}\n');
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    expect(await backend.readOutcome('run-a', 'session-a')).toEqual({ code: 7, signal: null });
  });

  it('reports a watch target that cannot be verified', async () => {
    rmuxMocks.displayMessage.mockRejectedValueOnce(new Error('missing pane'));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.watch('run-a', RMUX_TARGET, 'session-a')).resolves.toBeUndefined();

    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('missing pane'));
  });

  it('refuses invalid tracked pids before contacting RMUX', async () => {
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.stop(RMUX_TARGET, 0)).resolves.toBe(false);

    expect(rmuxMocks.capabilities).not.toHaveBeenCalled();
  });

  it('reports a signal failure for the exact tracked pane', async () => {
    processKill.mockImplementationOnce(() => {
      throw new Error('signal denied');
    });
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.stop(RMUX_TARGET, RMUX_PID)).resolves.toBe(false);

    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('signal denied'));
  });

  it('bounds an RMUX close command that never settles', async () => {
    processKill.mockImplementation((_pid: number, signal?: string | number) => (signal === 0 ? gone() : true));
    rmuxMocks.sessionKill.mockImplementationOnce(() => new Promise(() => undefined));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });
    const stopping = backend.stop(RMUX_TARGET, RMUX_PID);

    await vi.advanceTimersByTimeAsync(4_100);

    await expect(stopping).resolves.toBe(false);
    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('Timed out closing RMUX target'));
  });

  it('reports an RMUX input failure', async () => {
    rmuxMocks.sendText.mockRejectedValueOnce(new Error('input closed'));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.input(RMUX_TARGET, 'status\n')).resolves.toBe(false);

    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('input closed'));
  });

  it('reports malformed persisted exit evidence', async () => {
    await rmuxPaths.ensureDirectories();
    fs.writeFileSync(path.join(rmuxRoot, 'state', 'run-a.exit.json'), 'not-json\n');
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    expect(await backend.readOutcome('run-a', 'session-a')).toBeUndefined();
    expect(emitWarning.mock.calls.some(([call]: readonly unknown[]) => String(call).includes('exit metadata'))).toBe(
      true,
    );
  });

  it('tracks an interactive launch by name until completion', async () => {
    rmuxPaneDead = true;
    rmuxMocks.captureText.mockResolvedValueOnce('ready');
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    const handle = await backend.launch({
      id: 'run-a',
      name: 'interactive-a',
      command: 'echo ready',
      cwd: '/repo',
      sessionId: 'session-a',
      interactive: true,
    });

    expect(backend.get('interactive-a')).toBeDefined();
    const completed = vi.fn();
    void handle?.completion().then(completed);
    await vi.waitFor(() => expect(completed).toHaveBeenCalled(), { timeout: 4_000 });
    expect(backend.get('interactive-a')).toBeUndefined();
  });

  it('falls back when RMUX launch setup fails and reports cleanup failure', async () => {
    rmuxMocks.cmd.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('launch failed'));
    rmuxMocks.sessionKill.mockRejectedValueOnce(new Error('cleanup failed'));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(
      backend.launch({
        id: 'run-a',
        name: 'run-a',
        command: 'echo done',
        cwd: '/repo',
        sessionId: 'session-a',
        interactive: false,
      }),
    ).resolves.toBeUndefined();

    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'));
    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('launch failed'));
  });

  it('does not close an existing session when new-session fails', async () => {
    rmuxMocks.cmd.mockRejectedValueOnce(new Error('duplicate session'));
    rmuxMocks.sessionKill.mockRejectedValue(new Error('must not close existing session'));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(
      backend.launch({
        id: 'run-a',
        name: 'run-a',
        command: 'echo done',
        cwd: '/repo',
        sessionId: 'session-a',
        interactive: false,
      }),
    ).resolves.toBeUndefined();

    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('duplicate session'));
    expect(emitWarning).not.toHaveBeenCalledWith(expect.stringContaining('must not close existing session'));
  });

  it('watches a verified pane whose true-style exit has no numeric status', async () => {
    processKill.mockImplementation((_pid: number, signal?: string | number) => (signal === 0 ? gone() : true));
    rmuxMocks.displayMessage.mockImplementation(async (format: string) => {
      if (format === '#{pane_pid}') return { message: String(RMUX_PID) };
      if (format === '#{pane_dead}:#{pane_dead_status}:#{session_name}')
        return { message: `true:not-a-code:${RMUX_TARGET}` };

      return { message: '' };
    });
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    const completed = vi.fn();
    void backend.watch('run-a', RMUX_TARGET, 'session-a').then(completed);
    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith({ code: null, signal: null }), { timeout: 4_000 });
    expect(rmuxMocks.sessionKill).toHaveBeenCalled();
  });

  it('returns no warning when exit evidence has not been written', async () => {
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    expect(await backend.readOutcome('missing', 'session-a')).toBeUndefined();
    expect(emitWarning).not.toHaveBeenCalled();
  });

  it('reads signaled exit evidence with no numeric code', async () => {
    await rmuxPaths.ensureDirectories();
    fs.writeFileSync(path.join(rmuxRoot, 'state', 'run-a.exit.json'), '{"code":null,"signal":"SIGTERM"}\n');
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    expect(await backend.readOutcome('run-a', 'session-a')).toEqual({ code: null, signal: 'SIGTERM' });
  });

  it('rejects a non-integer tracked pid before contacting RMUX', async () => {
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(backend.stop(RMUX_TARGET, Number.NaN)).resolves.toBe(false);

    expect(rmuxMocks.capabilities).not.toHaveBeenCalled();
  });

  it('falls back safely for every operation when RMUX is unavailable', async () => {
    rmuxMocks.capabilities.mockRejectedValue(new Error('rmux unavailable'));
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    await expect(
      backend.launch({
        id: 'run-a',
        name: 'run-a',
        command: 'echo done',
        cwd: '/repo',
        sessionId: 'session-a',
        interactive: false,
      }),
    ).resolves.toBeUndefined();
    await expect(backend.stop(RMUX_TARGET, RMUX_PID)).resolves.toBe(false);
    await expect(backend.watch('run-a', RMUX_TARGET, 'session-a')).resolves.toBeUndefined();
    await expect(backend.input(RMUX_TARGET, 'status\n')).resolves.toBe(false);
    expect(emitWarning).toHaveBeenCalledWith(expect.stringContaining('rmux unavailable'));
  });

  it.each(['null', '"invalid"'])('rejects non-object exit evidence: %s', async (evidence) => {
    await rmuxPaths.ensureDirectories();
    fs.writeFileSync(path.join(rmuxRoot, 'state', 'run-a.exit.json'), `${evidence}\n`);
    const backend = new RmuxBackend(runnerEffectsForTest(), rmuxPaths, { PO_RMUX_BINARY: 'rmux' });

    expect(await backend.readOutcome('run-a', 'session-a')).toBeUndefined();
  });
});
