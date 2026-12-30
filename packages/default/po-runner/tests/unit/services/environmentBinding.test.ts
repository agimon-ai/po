import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { Shell } from '@agimon-ai/po-core/platform';
import type { PoShellEnvironmentBinding, PoShellVariables } from '@agimon-ai/po-core/shell';
import { Data, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { BashRunService } from '../../../src/services/bashRunService';
import { createEdgeBashTool } from '../../../src/services/edgeBash';
import type { EdgeRunnerSession } from '../../../src/services/edgeBash/type';
import { ENVIRONMENT_CHANGED_MESSAGE } from '../../../src/services/environmentBinding';
import { createRunnerSequenceService } from '../../../src/services/runnerSequence';
import type { RunnerSequenceStore } from '../../../src/services/runnerSequenceStore';
import type { BashRunRequest, BashRunResult, IBashRunService } from '../../../src/types/bashRunService';
import type { IClock } from '../../../src/types/clock';
import type { ILauncher, RunHandle } from '../../../src/types/launcher';
import type { IRmuxBackend } from '../../../src/types/rmuxBackend';
import type { IRtkProcessor } from '../../../src/types/rtkProcessor';
import type { IRunnerRegistry } from '../../../src/types/runnerRegistry';
import type { RunnerSequenceRecord } from '../../../src/types/runnerSequence';
import { runnerEffectsForTest } from '../../doubles';

class ProviderUnavailable extends Data.TaggedError('ProviderUnavailable')<{ readonly message: string }> {}

const clock: IClock = {
  now: () => 1_700_000_000_000,
  after: () => () => undefined,
};

const rtkProcessor: IRtkProcessor = {
  process: async () => ({ kind: 'skipped' }),
};

const noRmux: IRmuxBackend = {
  launch: async () => undefined,
  stop: async () => false,
  watch: async () => undefined,
  input: async () => false,
  readOutcome: async () => undefined,
  capture: async () => undefined,
  get: () => undefined,
};

function makeRegistry(): {
  registry: IRunnerRegistry;
  register: ReturnType<typeof vi.fn>;
} {
  const register = vi.fn(async (input) => ({
    ...input,
    startedAt: '2026-01-01T00:00:00.000Z',
    state: 'running' as const,
    promoted: false,
    hostPid: process.pid,
  }));
  const registry: IRunnerRegistry = {
    register,
    get: async () => undefined,
    list: async () => [],
    complete: async () => undefined,
    markPromoted: async () => undefined,
    requestTermination: async () => undefined,
    listBySession: async () => [],
    listByRootSession: async () => [],
    listAll: async () => [],
    release: async () => undefined,
    pruneDead: async () => [],
    subscribe: () => () => undefined,
    close: () => undefined,
  };
  return { registry, register };
}

function makeHandle(
  id: string,
  opts?: { completion?: Promise<{ code: number | null; signal: NodeJS.Signals | null }> },
): RunHandle {
  const completion = opts?.completion ?? Promise.resolve({ code: 0, signal: null });
  return {
    id,
    name: id,
    pid: 1234,
    logPath: `/tmp/${id}.log`,
    backend: 'native',
    output: async () => 'ok',
    completion: () => completion,
    stop: async () => true,
    detach: () => undefined,
  };
}

function makeBashService(opts: {
  launcher: Pick<ILauncher, 'launch'>;
  variables: () => PoShellVariables | undefined;
  registry?: IRunnerRegistry;
  rmuxBackend?: IRmuxBackend;
}) {
  const { registry, register } = opts.registry ? { registry: opts.registry, register: vi.fn() } : makeRegistry();
  const service = new BashRunService(
    runnerEffectsForTest(),
    { stop: async () => false, ...opts.launcher },
    opts.rmuxBackend ?? noRmux,
    { allocate: async (_cmd, _sid, name) => name ?? 'run-1' },
    registry,
    clock,
    rtkProcessor,
    '/repo',
    {},
    undefined,
    opts.variables,
  );
  return { service, register };
}

function makeSnapshotProvider(
  getState: () => { profileId: string; generation: number; variables: Record<string, string> } | undefined,
) {
  const binding = vi.fn(() => {
    const state = getState();
    return state
      ? Effect.succeed({ profileId: state.profileId, generation: state.generation })
      : Effect.fail(new ProviderUnavailable({ message: 'unavailable' }));
  });
  const snapshot = vi.fn(() => {
    const state = getState();
    return state
      ? Effect.succeed({ profileId: state.profileId, generation: state.generation, variables: state.variables })
      : Effect.fail(new ProviderUnavailable({ message: 'unavailable' }));
  });
  const variables = vi.fn(() => {
    const state = getState();
    return state ? Effect.succeed(state.variables) : Effect.fail(new ProviderUnavailable({ message: 'unavailable' }));
  });
  return { binding, snapshot, variables };
}

function makeMemorySequenceStore(): RunnerSequenceStore {
  const records = new Map<string, RunnerSequenceRecord>();
  return {
    save: async (record) => {
      records.set(record.id, structuredClone(record));
    },
    get: async (id) => {
      const found = records.get(id);
      return found ? structuredClone(found) : undefined;
    },
    list: async () => [...records.values()].map((record) => structuredClone(record)),
    stopRequested: async () => false,
    requestStop: async (id) => ({ id, requested: true as const }),
    acknowledgeNotification: async (id) => {
      const found = records.get(id);
      if (found) found.notificationPending = false;
    },
  };
}

function makeExecutionContext(sessionId = 'session-1'): PoHeadlessExecutionContext {
  return {
    sessionId,
    cwd: '/repo',
    environment: { HOME: '/home/po' },
    toolContinuation: {
      admit: async ({ args }: { args: Record<string, unknown> }) => args,
      finalize: async ({ result }: { result: unknown }) => result,
    },
  } as unknown as PoHeadlessExecutionContext;
}

describe('Phase 2B runner environment binding fencing', () => {
  describe('BashRunService', () => {
    it('uses atomic snapshot() and persists only non-secret binding metadata', async () => {
      const provider = makeSnapshotProvider(() => ({
        profileId: 'env-a',
        generation: 1,
        variables: { API_MODE: 'staging', TOKEN_HINT: 'do-not-persist' },
      }));
      const launch = vi.fn(async (req) => makeHandle(req.id));
      const { service, register } = makeBashService({
        launcher: { launch },
        variables: () => provider,
      });

      const result = await service.run({ command: 'echo ok', sessionId: 'session-1', backend: 'native' });

      expect(result.kind).toBe('completed');
      expect(provider.snapshot).toHaveBeenCalledTimes(1);
      expect(provider.variables).not.toHaveBeenCalled();
      expect(launch.mock.calls[0]?.[0].env).toEqual({ API_MODE: 'staging', TOKEN_HINT: 'do-not-persist' });
      const registered = register.mock.calls[0]?.[0];
      expect(registered.environmentBinding).toEqual({ profileId: 'env-a', generation: 1 });
      expect(JSON.stringify(registered)).not.toContain('do-not-persist');
      expect(JSON.stringify(registered)).not.toContain('API_MODE');
      await service.dispose();
    });

    it('rejects expectedBinding mismatch including A -> B -> A generation change before spawn', async () => {
      let state = { profileId: 'env-a', generation: 3, variables: { ENV_NAME: 'a3' } };
      const provider = makeSnapshotProvider(() => state);
      const launch = vi.fn(async (req) => makeHandle(req.id));
      const { service } = makeBashService({
        launcher: { launch },
        variables: () => provider,
      });

      // A(gen 1) -> B(gen 2) -> A(gen 3): same profileId, newer generation must fail.
      const mismatch = await service.run({
        command: 'echo stale',
        sessionId: 'session-1',
        backend: 'native',
        expectedBinding: { profileId: 'env-a', generation: 1 },
      });

      expect(mismatch).toMatchObject({ kind: 'failed', error: ENVIRONMENT_CHANGED_MESSAGE });
      expect(launch).not.toHaveBeenCalled();

      // A fresh command with matching expectedBinding succeeds under A(gen 3).
      state = { profileId: 'env-a', generation: 3, variables: { ENV_NAME: 'a3' } };
      const fresh = await service.run({
        command: 'echo fresh',
        sessionId: 'session-1',
        backend: 'native',
        expectedBinding: { profileId: 'env-a', generation: 3 },
      });
      expect(fresh.kind).toBe('completed');
      expect(launch).toHaveBeenCalledTimes(1);
      await service.dispose();
    });

    it('fails closed when expectedBinding is set and the environment provider disappears', async () => {
      let available = true;
      const provider = makeSnapshotProvider(() => ({ profileId: 'env-a', generation: 1, variables: {} }));
      const launch = vi.fn(async (req) => makeHandle(req.id));
      const { service } = makeBashService({
        launcher: { launch },
        variables: () => (available ? provider : undefined),
      });

      available = false;
      const result = await service.run({
        command: 'echo blocked',
        sessionId: 'session-1',
        backend: 'native',
        expectedBinding: { profileId: 'env-a', generation: 1 },
      });

      expect(result).toMatchObject({ kind: 'failed', error: ENVIRONMENT_CHANGED_MESSAGE });
      expect(launch).not.toHaveBeenCalled();
      await service.dispose();
    });

    it('blocks launch in beforeStart if the environment switches between snapshot and spawn gate', async () => {
      let state = { profileId: 'env-a', generation: 1, variables: { ENV_NAME: 'a1' } };
      const provider = makeSnapshotProvider(() => state);
      let gateReleased = false;
      const launch = vi.fn(async (req) => {
        // Simulate a switch right before the supervisor gate opens (no subscription notification needed).
        state = { profileId: 'env-b', generation: 2, variables: { ENV_NAME: 'b2' } };
        await req.beforeStart?.(1234);
        gateReleased = true;
        return makeHandle(req.id);
      });
      const { service } = makeBashService({
        launcher: { launch },
        variables: () => provider,
      });

      const result = await service.run({ command: 'echo race', sessionId: 'session-1', backend: 'native' });

      expect(result).toMatchObject({ kind: 'failed', error: ENVIRONMENT_CHANGED_MESSAGE });
      expect(gateReleased).toBe(false);
      await service.dispose();
    });

    it('leaves an already-running process undisturbed while a new command launches under B', async () => {
      let state = { profileId: 'env-a', generation: 1, variables: { ENV_NAME: 'a1' } };
      const provider = makeSnapshotProvider(() => state);
      let finishFirst!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const firstDone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        finishFirst = resolve;
      });
      const stopFirst = vi.fn(async () => true);
      const launch = vi.fn(async (req) => {
        if (req.command === 'cmd-a') {
          return { ...makeHandle(req.id, { completion: firstDone }), stop: stopFirst };
        }
        return makeHandle(req.id);
      });
      const { service } = makeBashService({
        launcher: { launch },
        variables: () => provider,
      });

      const runningA = service.run({ command: 'cmd-a', sessionId: 'session-1', backend: 'native' });
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));

      // Switch to B while cmd-a is still executing.
      state = { profileId: 'env-b', generation: 2, variables: { ENV_NAME: 'b2' } };

      const resultB = await service.run({ command: 'cmd-b', sessionId: 'session-1', backend: 'native' });
      expect(resultB.kind).toBe('completed');
      expect(launch.mock.calls[0]?.[0].env).toEqual({ ENV_NAME: 'a1' });
      expect(launch.mock.calls[1]?.[0].env).toEqual({ ENV_NAME: 'b2' });
      expect(stopFirst).not.toHaveBeenCalled();

      finishFirst({ code: 0, signal: null });
      const resultA = await runningA;
      expect(resultA).toMatchObject({ kind: 'completed', exitCode: 0 });
      await service.dispose();
    });
  });

  describe('runnerSequence', () => {
    function makeSequenceHarness(
      getState: () => { profileId: string; generation: number; variables: Record<string, string> } | undefined,
      runImpl: (req: BashRunRequest) => Promise<BashRunResult>,
    ) {
      const provider = makeSnapshotProvider(getState);
      const store = makeMemorySequenceStore();
      const bashRunService: IBashRunService = { run: vi.fn(runImpl) };
      const service = createRunnerSequenceService({
        effects: runnerEffectsForTest(),
        dependencies: {
          clock,
          environment: { HOME: '/home/po' },
          bashRunService,
        } as unknown as Parameters<typeof createRunnerSequenceService>[0]['dependencies'],
        variables: () => (getState() === undefined ? undefined : provider),
        store,
        sessionId: 'session-1',
        summarizeLog: async () => ({ tail: 'cmd-output', bytes: 10, lines: 1, tailLines: 1, truncated: false }),
        onChange: () => undefined,
        onWarning: () => undefined,
      });
      return { service, store, bashRunService: bashRunService.run as ReturnType<typeof vi.fn>, provider };
    }

    it('lets command 1 finish under A and blocks commands 2 and 3 after switching to B', async () => {
      let state = { profileId: 'env-a', generation: 1, variables: { E: 'a' } };
      const harness = makeSequenceHarness(
        () => state,
        async (req) => {
          expect(req.expectedBinding).toEqual({ profileId: 'env-a', generation: 1 });
          if (req.command === 'cmd-1') state = { profileId: 'env-b', generation: 2, variables: { E: 'b' } };
          return {
            kind: 'completed',
            id: `run-${req.command}`,
            name: req.command,
            output: 'one-ok',
            exitCode: 0,
            signal: null,
            logPath: `/tmp/${req.command}.log`,
            backend: 'native',
          };
        },
      );

      const result = await harness.service.run(
        { command: ['cmd-1', 'cmd-2', 'cmd-3'] },
        makeExecutionContext(),
        'tool-1',
      );

      expect(harness.bashRunService).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          type: 'text',
          text: expect.stringContaining(ENVIRONMENT_CHANGED_MESSAGE),
        },
      ]);
      const stored = (await harness.store.list())[0]!;
      expect(stored.outcome).toBe('interrupted');
      expect(stored.stages.map((s) => s.state)).toEqual(['completed', 'cancelled', 'cancelled']);
      expect(stored.stages[0]?.exitCode).toBe(0);
      await harness.service.dispose();
    });

    it('blocks remaining commands on A -> B -> A generation change', async () => {
      let state = { profileId: 'env-a', generation: 1, variables: { E: 'a1' } };
      const harness = makeSequenceHarness(
        () => state,
        async (req) => {
          // A -> B -> A before command 2 starts.
          state = { profileId: 'env-a', generation: 3, variables: { E: 'a3' } };
          return {
            kind: 'completed',
            id: 'run-1',
            name: req.command,
            output: 'ok',
            exitCode: 0,
            signal: null,
            logPath: '/tmp/1.log',
            backend: 'native',
          };
        },
      );

      const result = await harness.service.run({ command: ['cmd-1', 'cmd-2'] }, makeExecutionContext(), 'tool-2');

      expect(harness.bashRunService).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      const stored = (await harness.store.list())[0]!;
      expect(stored.outcome).toBe('interrupted');
      expect(stored.stages.map((s) => s.state)).toEqual(['completed', 'cancelled']);
      await harness.service.dispose();
    });

    it('marks sequence interrupted when bashRunService rejects at spawn gate with EnvironmentChanged', async () => {
      const state = { profileId: 'env-a', generation: 1, variables: { E: 'a1' } };
      const harness = makeSequenceHarness(
        () => state,
        async (req) => ({
          kind: 'failed',
          id: 'run-1',
          name: req.command,
          error: ENVIRONMENT_CHANGED_MESSAGE,
          reason: 'launch_failed',
        }),
      );

      const result = await harness.service.run({ command: ['cmd-1', 'cmd-2'] }, makeExecutionContext(), 'tool-3');

      expect(result.isError).toBe(true);
      const stored = (await harness.store.list())[0]!;
      expect(stored.outcome).toBe('interrupted');
      expect(stored.stages.map((s) => s.state)).toEqual(['cancelled', 'cancelled']);
      await harness.service.dispose();
    });
  });

  describe('edgeBash', () => {
    function makeFakeShell(
      opts: {
        hostManagedEnvironment?: boolean;
        onExec?: (command: string, index: number) => void;
      } = {},
    ) {
      let index = 0;
      const exec = vi.fn(
        async (command: string, execOpts: { onOutput?: (text: string) => void; env?: Record<string, string> }) => {
          execOpts.onOutput?.(`out-${command}`);
          opts.onExec?.(command, index++);
          return { ok: true as const, value: { exitCode: 0, stdout: `out-${command}`, stderr: '' } };
        },
      );
      const shell: Shell = {
        ...(opts.hostManagedEnvironment ? { hostManagedEnvironment: true } : {}),
        authorizeCommand: () => true,
        exec,
      } as unknown as Shell;
      return { shell, exec };
    }

    function makeRunners(): EdgeRunnerSession {
      return { available: false, runs: new Map(), publish: () => undefined };
    }

    it('fences multi-command batches on A -> B -> A and keeps completed output and non-secret binding', async () => {
      let state = { profileId: 'env-a', generation: 1, variables: { SECRET_VAR: 'never-store' } };
      const provider = makeSnapshotProvider(() => state);
      const runners = makeRunners();
      const { shell, exec } = makeFakeShell({
        onExec: () => {
          state = { profileId: 'env-a', generation: 3, variables: { SECRET_VAR: 'other' } };
        },
      });
      const tool = createEdgeBashTool(runnerEffectsForTest(), {
        runners,
        variables: () => provider,
        shell: () => shell,
        signal: new AbortController().signal,
      });

      const result = await tool.execute(
        'call-1',
        { command: ['first', 'second', 'third'] },
        undefined,
        undefined,
        makeExecutionContext(),
      );

      expect(exec).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ interrupted: true, exitCode: 0 });
      const text = result.content.map((p) => ('text' in p ? p.text : '')).join('\n');
      expect(text).toContain('$ first');
      expect(text).toContain('(exit 0)');
      expect(text).toContain('out-first');
      expect(text).toContain(ENVIRONMENT_CHANGED_MESSAGE);
      const recordedRun = [...runners.runs.values()][0]!.run;
      expect(recordedRun.environmentBinding).toEqual({ profileId: 'env-a', generation: 1 });
      expect(JSON.stringify(recordedRun)).not.toContain('never-store');
    });

    it('enforces binding-only fencing on hostManagedEnvironment without reading snapshot or variables', async () => {
      let binding: PoShellEnvironmentBinding = { profileId: 'env-a', generation: 1 };
      const bindingFn = vi.fn(() => Effect.succeed(binding));
      const snapshotFn = vi.fn(() =>
        Effect.fail(new ProviderUnavailable({ message: 'must not call snapshot on hostManagedEnvironment' })),
      );
      const variablesFn = vi.fn(() =>
        Effect.fail(new ProviderUnavailable({ message: 'must not call variables on hostManagedEnvironment' })),
      );
      const provider: PoShellVariables = {
        binding: bindingFn,
        snapshot: snapshotFn,
        variables: variablesFn,
      };
      const { shell, exec } = makeFakeShell({
        hostManagedEnvironment: true,
        onExec: () => {
          binding = { profileId: 'env-b', generation: 2 };
        },
      });
      const tool = createEdgeBashTool(runnerEffectsForTest(), {
        runners: makeRunners(),
        variables: () => provider,
        shell: () => shell,
        signal: new AbortController().signal,
      });

      const result = await tool.execute(
        'call-2',
        { command: ['first', 'second'] },
        undefined,
        undefined,
        makeExecutionContext(),
      );

      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0]?.[1]?.env).toEqual({});
      expect(snapshotFn).not.toHaveBeenCalled();
      expect(variablesFn).not.toHaveBeenCalled();
      expect(bindingFn).toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({ interrupted: true, exitCode: 0 });
      expect(result.content.map((p) => ('text' in p ? p.text : '')).join('\n')).toContain(ENVIRONMENT_CHANGED_MESSAGE);
    });
  });
});
