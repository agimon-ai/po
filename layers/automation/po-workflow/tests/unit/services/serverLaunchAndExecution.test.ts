import { Clock, Effect, Fiber, Latch } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowAuthorizationError } from '../../../src/dataTypes/WorkflowAuthorizationError';
import { WorkflowConfigurationError } from '../../../src/dataTypes/WorkflowConfigurationError';
import { WorkflowExecutionError } from '../../../src/dataTypes/WorkflowExecutionError';
import { WorkflowLifecycleError } from '../../../src/dataTypes/WorkflowLifecycleError';
import type { WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { createServerLauncher, watchClosingRecoveryEffect } from '../../../src/services/serverLaunch';
import type { ServerLaunchDependencies } from '../../../src/services/serverLaunch/type';
import type { StepTelemetry } from '../../../src/services/stepExecutor/type';
import {
  awaitRunAck,
  awaitRunAckEffect,
  createWorkflowLaunchExecutor,
  type LaunchOutcome,
  type WorkflowLaunchContext,
} from '../../../src/services/workflowExecution';
import type { WorkflowRuntimeContext } from '../../../src/services/workflowRuntime/type';

const runRecord = {
  runId: 'run-1',
  runKey: 'key-1',
  workspace: '/tmp/ws',
  displayName: 'Test workflow',
  startedAt: new Date(0).toISOString(),
  stage: 'running',
} as unknown as WorkflowRunRecord;

describe('awaitRunAckEffect (TestClock)', () => {
  it('returns the registered record after polling and ignores transient find errors', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          let calls = 0;
          const neverSettled = new Promise<LaunchOutcome>(() => undefined);

          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              awaitRunAckEffect(
                neverSettled,
                async () => {
                  calls += 1;
                  if (calls === 1) throw new Error('transient read error');
                  if (calls === 2) return undefined;
                  return runRecord;
                },
                100,
                500,
              ),
              Clock.Clock,
              clock,
            ),
          );

          yield* clock.adjust(100);
          expect(calls).toBe(1);
          yield* clock.adjust(100);
          expect(calls).toBe(2);
          yield* clock.adjust(100);
          expect(calls).toBe(3);

          const ack = yield* Fiber.join(fiber);
          expect(ack).toEqual({ kind: 'record', record: runRecord });
        }),
      ),
    );
  });

  it('hands off on timeout without cancelling the underlying launch promise', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          let finish!: (outcome: LaunchOutcome) => void;
          const settled = new Promise<LaunchOutcome>((resolve) => {
            finish = resolve;
          });
          let settledObserved = false;
          void settled.then(() => {
            settledObserved = true;
          });

          const find = vi.fn(async () => undefined);
          const fiber = yield* Effect.forkChild(
            Effect.provideService(awaitRunAckEffect(settled, find, 100, 300), Clock.Clock, clock),
          );

          yield* clock.adjust(100);
          yield* clock.adjust(100);
          yield* clock.adjust(100);

          const ack = yield* Fiber.join(fiber);
          expect(ack).toEqual({ kind: 'handoff' });
          expect(find).toHaveBeenCalledTimes(3);
          expect(settledObserved).toBe(false);

          // The underlying launch still completes independently after handoff.
          finish({ kind: 'value', result: { content: [{ type: 'text', text: 'done' }] } });
          yield* Effect.promise(() => settled);
          expect(settledObserved).toBe(true);
        }),
      ),
    );
  });

  it('returns settled immediately when the launch completes before polling fires', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const outcome: LaunchOutcome = { kind: 'value', result: { content: [{ type: 'text', text: 'ok' }] } };
          const find = vi.fn(async () => undefined);

          const fiber = yield* Effect.forkChild(
            Effect.provideService(awaitRunAckEffect(Promise.resolve(outcome), find, 500, 5_000), Clock.Clock, clock),
          );

          const ack = yield* Fiber.join(fiber);
          expect(ack).toEqual({ kind: 'settled', outcome });
          expect(find).not.toHaveBeenCalled();
        }),
      ),
    );
  });
});

describe('createWorkflowLaunchExecutor typed errors', () => {
  const ctx: WorkflowLaunchContext = { sessionManager: { getSessionId: () => 'session-1' } };

  it('only requires an Agiflow prompt for the user_prompt trigger', async () => {
    const execute = vi.fn(async () => ({ content: [] }));
    const executor = createWorkflowLaunchExecutor<WorkflowLaunchContext>({
      environment: {},
      runTool: { execute },
      trackPendingRun: (run) => run,
    });
    const input = {
      workflowPath: 'w.yaml',
      env: { AGIFLOW_JOB_KIND: 'task', AGIFLOW_JOB_ID: 'id', AGIFLOW_PROJECT_ID: 'project' },
    };
    await executor.execute({ ...input, definition: { jobs: {} } }, ctx);
    await expect(
      executor.execute({ ...input, definition: { jobs: {}, on: { user_prompt: {} } } }, ctx),
    ).rejects.toThrow('non-empty prompt');
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it('raises WorkflowConfigurationError on invalid Agiflow job identity', async () => {
    const executor = createWorkflowLaunchExecutor<WorkflowLaunchContext>({
      environment: {},
      runTool: { execute: vi.fn() },
      trackPendingRun: (run) => run,
    });

    await expect(
      executor.execute({ workflowPath: 'w.yaml', env: { AGIFLOW_JOB_KIND: 'task' } }, ctx),
    ).rejects.toBeInstanceOf(WorkflowConfigurationError);
  });

  it('raises WorkflowConfigurationError when capacity is exceeded', async () => {
    const executor = createWorkflowLaunchExecutor<WorkflowLaunchContext>({
      environment: { WORKFLOW_MCP_MAX_CONCURRENT: '1' },
      activeRunCount: async () => 1,
      runTool: { execute: vi.fn() },
      trackPendingRun: (run) => run,
    });

    await expect(executor.execute({ workflowPath: 'w.yaml' }, ctx)).rejects.toBeInstanceOf(WorkflowConfigurationError);
  });

  it('raises WorkflowAuthorizationError when runner is rejected', async () => {
    const executor = createWorkflowLaunchExecutor<WorkflowLaunchContext>({
      environment: {},
      rejectRunner: () => 'runner blocked',
      runTool: { execute: vi.fn() },
      trackPendingRun: (run) => run,
    });

    await expect(executor.execute({ workflowPath: 'w.yaml', runner: 'bad' }, ctx)).rejects.toBeInstanceOf(
      WorkflowAuthorizationError,
    );
  });

  it('raises WorkflowExecutionError when runTool returns isError', async () => {
    const executor = createWorkflowLaunchExecutor<WorkflowLaunchContext>({
      environment: {},
      runTool: { execute: async () => ({ content: [{ type: 'text', text: 'boom' }], isError: true }) },
      trackPendingRun: (run) => run,
    });

    await expect(executor.execute({ workflowPath: 'w.yaml' }, ctx)).rejects.toBeInstanceOf(WorkflowExecutionError);
  });
});

describe('watchClosingRecoveryEffect (TestClock)', () => {
  it('waits on closingLatch with zero polling until opened, then polls until stop reports done', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const closingLatch = Latch.makeUnsafe(false);
          const neverSettled = new Promise<void>(() => undefined);
          let stopCalls = 0;

          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              watchClosingRecoveryEffect(
                closingLatch,
                neverSettled,
                async () => {
                  stopCalls += 1;
                  return stopCalls >= 2;
                },
                100,
              ),
              Clock.Clock,
              clock,
            ),
          );

          // While the latch stays closed, advancing the clock must not trigger any stop poll.
          yield* clock.adjust(10_000);
          expect(stopCalls).toBe(0);

          closingLatch.openUnsafe();
          yield* clock.adjust(0);
          expect(stopCalls).toBe(1);

          yield* clock.adjust(100);
          expect(stopCalls).toBe(2);

          yield* Fiber.join(fiber);
        }),
      ),
    );
  });

  it('exits immediately when the recovery settles before the session closes', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const closingLatch = Latch.makeUnsafe(false);
          const stop = vi.fn(async () => true);

          const fiber = yield* Effect.forkChild(
            Effect.provideService(
              watchClosingRecoveryEffect(closingLatch, Promise.resolve(), stop, 100),
              Clock.Clock,
              clock,
            ),
          );

          yield* Fiber.join(fiber);
          expect(stop).not.toHaveBeenCalled();
        }),
      ),
    );
  });
});

describe('createServerLauncher synchronous creation and lifecycle errors', () => {
  it('creates synchronously without touching invocation.runExit and rejects launches after dispose', async () => {
    const runExit = vi.fn(async () => {
      throw new Error('should not be called during creation');
    });
    const runtime = {
      invocation: { runExit },
      workflowHost: {},
      ioContext: {},
    } as unknown as WorkflowRuntimeContext;

    const launcher = createServerLauncher({
      runtime,
      feature: { registry: {}, createRunService: vi.fn() },
      createRecoverTool: vi.fn(),
      sessionId: 'session-1',
      environment: {},
      notify: vi.fn(),
    } as unknown as ServerLaunchDependencies);

    expect(runExit).not.toHaveBeenCalled();
    expect(launcher.activeRunCount()).toBe(0);

    await launcher.dispose();
    await expect(launcher.launchRegistered({ workflowPath: 'w.yaml' })).rejects.toBeInstanceOf(WorkflowLifecycleError);
  });

  it('uses runtime.invocation.runExit in awaitRunAck when mounted', async () => {
    const runExit = vi.fn(Effect.runPromiseExit);
    const runtime = {
      invocation: { runExit },
    } as unknown as WorkflowRuntimeContext;
    const outcome: LaunchOutcome = { kind: 'value', result: { content: [{ type: 'text', text: 'ok' }] } };

    const ack = await awaitRunAck(Promise.resolve(outcome), async () => undefined, 50, 200, runtime);
    expect(ack).toEqual({ kind: 'settled', outcome });
    expect(runExit).toHaveBeenCalledTimes(1);
  });

  it('logs launcher scope closure failure via telemetry.recordWarning instead of swallowing it', async () => {
    let calls = 0;
    const scopeCloseError = new Error('scope close boom');
    const runExit = vi.fn(async (effect: Effect.Effect<unknown, unknown>) => {
      calls += 1;
      if (calls === 2) throw scopeCloseError;
      return Effect.runPromiseExit(effect);
    });
    const recordWarning = vi.fn(async () => undefined);
    const runtime = {
      invocation: { runExit },
      workflowHost: {},
      ioContext: {},
    } as unknown as WorkflowRuntimeContext;
    const registry = {
      readRunByKey: vi.fn(async () => undefined),
      requestStop: vi.fn(async () => undefined),
    };
    const launcher = createServerLauncher({
      runtime,
      feature: { registry, createRunService: vi.fn() },
      createRecoverTool: () => ({ execute: async () => ({ content: [{ type: 'text', text: 'recovered' }] }) }),
      sessionId: 'session-1',
      environment: {},
      telemetry: { recordWarning } as unknown as StepTelemetry,
      notify: vi.fn(),
      launchAckPollMs: 5,
      launchAckTimeoutMs: 20,
    } as unknown as ServerLaunchDependencies);

    await launcher.recover({ workspace: '/tmp/ws', runKey: 'k1' }, {});
    await launcher.dispose();

    expect(recordWarning).toHaveBeenCalledWith('po_workflow.run_stop_failed', scopeCloseError);
  });

  it('propagates launcher scope closure failure on dispose when telemetry is absent', async () => {
    let calls = 0;
    const scopeCloseError = new Error('scope close propagate');
    const runExit = vi.fn(async (effect: Effect.Effect<unknown, unknown>) => {
      calls += 1;
      if (calls === 2) throw scopeCloseError;
      return Effect.runPromiseExit(effect);
    });
    const runtime = {
      invocation: { runExit },
      workflowHost: {},
      ioContext: {},
    } as unknown as WorkflowRuntimeContext;
    const registry = {
      readRunByKey: vi.fn(async () => undefined),
      requestStop: vi.fn(async () => undefined),
    };
    const launcher = createServerLauncher({
      runtime,
      feature: { registry, createRunService: vi.fn() },
      createRecoverTool: () => ({ execute: async () => ({ content: [{ type: 'text', text: 'recovered' }] }) }),
      sessionId: 'session-1',
      environment: {},
      notify: vi.fn(),
      launchAckPollMs: 5,
      launchAckTimeoutMs: 20,
    } as unknown as ServerLaunchDependencies);

    await launcher.recover({ workspace: '/tmp/ws', runKey: 'k1' }, {});
    await expect(launcher.dispose()).rejects.toBe(scopeCloseError);
  });
});
