import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  type PoHubSessionCreateRequest,
  type PoHubSessionExecutionState,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '@agimon-ai/po-core/hubChannel';
import type { PoWorkflowAllocation, PoWorkflowRunsService, PoWorkflowRunState } from '@agimon-ai/po-core/workflow';
import { Clock, Effect, Exit } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Workflow } from '../../../src/schemas/workflowEngine';
import { JobRunnerService } from '../../../src/services/JobRunnerService';
import type { NativeTerminalService } from '../../../src/services/NativeTerminalService';
import type { StepOutcomeBinding } from '../../../src/services/StepDecisionService';
import {
  assertStaticChildShell,
  createNativeStepPaneLauncher,
  createStepExecutor,
  parsePoRunConfig,
  sessionSelection,
  stepEnvironment,
  stepPaneLogPath,
} from '../../../src/services/stepExecutor';
import type { StepExecutorDependencies, StepPane, StepTelemetry } from '../../../src/services/stepExecutor/type';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import type { WorkflowAttempt } from '../../../src/services/workflowStore/type';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const paneServer = vi.hoisted(() => ({
  serve: vi.fn(async () => ({ close: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/services/NativeTerminalService/terminalSocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/NativeTerminalService/terminalSocket')>()),
  serveNativeTerminal: paneServer.serve,
}));

const STEP_ENV = {
  PATH: '/usr/bin',
  WORKFLOW_NAME: 'dev-fix',
  WORKFLOW_STEP_DISPLAY: 'diagnose > Diagnose the defect',
  WORKFLOW_RUN_DIR: '/runs/r1',
};

/** The engine's side of one required attempt, in memory; `decide` stands in for the session's native call. */
function memoryOutcome(decided = false) {
  let attempt = {
    attemptId: 'a1',
    runId: 'r1',
    job: 'develop',
    step: 'Develop',
    retry: 0,
    state: 'running',
    allowedRestartTargets: [],
    nudges: 0,
    ...(decided ? { outcome: { kind: 'complete' } } : {}),
  } as unknown as WorkflowAttempt;
  const binding: StepOutcomeBinding = {
    attemptId: 'a1',
    run: { runId: 'r1', runKey: 'k1', workspace: 'w' },
    job: 'develop',
    step: 'Develop',
    attempt: 1,
    restartTargets: [],
    required: true,
    nudgeCap: 3,
    bind: async () => undefined,
    read: async () => attempt,
    record: async (_session, outcome) => (attempt = { ...attempt, outcome }),
    nudge: async () => {
      if (attempt.nudges >= binding.nudgeCap) return false;
      attempt = { ...attempt, nudges: attempt.nudges + 1 };
      return true;
    },
    context: async () => ({}),
  };
  return {
    binding,
    decide: () => {
      attempt = { ...attempt, outcome: { kind: 'complete' } };
    },
  };
}
const directories: string[] = [];
afterEach(() => {
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function runtime() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-step-runtime-'));
  directories.push(directory);
  return createTestWorkflowRuntime({
    cwd: directory,
    homeDirectory: directory,
    temporaryDirectory: directory,
    baseEnvironment: { PATH: '/usr/bin:/bin' },
  });
}

function dependencies(overrides: Partial<StepExecutorDependencies> = {}) {
  let settle: () => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const settled = new Promise<void>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const created: PoHubSessionCreateRequest[] = [];
  const sessionService = {
    readExecutionState: vi.fn(async () => ({
      isIdle: true,
      hasPendingMessages: false,
      backgroundWork: { items: [], errors: [] },
    })),
    create: vi.fn(async (request: PoHubSessionCreateRequest) => {
      created.push(request);
      return { sessionId: 'step-session', cwd: request.cwd };
    }),
    prompt: vi.fn(async () => ({ settled })),
    abort: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
  };
  const telemetry = {
    recordEvent: vi.fn<StepTelemetry['recordEvent']>(async () => undefined),
    recordWarning: vi.fn(async () => undefined),
    recordError: vi.fn(async () => undefined),
  };
  return {
    deps: {
      runtime: runtime(),
      sessionService,
      parentSessionId: 'parent',
      hostEnvironment: { PATH: '/usr/bin' },
      createId: () => 'id-1',
      telemetry,
      ...overrides,
    } satisfies StepExecutorDependencies,
    sessionService,
    telemetry,
    created,
    settle: () => settle(),
    fail: (error: unknown) => fail(error),
  };
}

describe('provider failures during a workflow turn', () => {
  const provider = 'The model could not complete this response. Check the provider connection and try again.';
  it.each([
    { detail: provider, failures: 3, attempts: 4 },
    { detail: provider, failures: 4, attempts: 4 },
    { detail: 'Provider sign-in expired. Reconnect in Settings > Providers.', failures: 1, attempts: 1 },
  ])('makes $attempts attempts for $failures failures: $detail', async ({ detail, failures, attempts }) => {
    const harness = dependencies({ busyRetryMs: 1 });
    const error = new Error('Agent submission failed: model_error: ' + detail);
    let count = 0;
    harness.sessionService.prompt.mockImplementation(async () => ({
      settled: ++count <= failures ? Promise.reject(error) : Promise.resolve(),
    }));
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Research',
      customRun: { prompt: 'Research it' },
      runConfig: { preset: 'dev' },
    });
    const result = await execution.completion;
    expect(harness.created).toHaveLength(1);
    expect(harness.sessionService.prompt).toHaveBeenCalledTimes(attempts);
    if (failures < attempts) expect(result).toEqual({ exitCode: 0 });
    else expect(result).toMatchObject({ error: { message: error.message } });
  });
});
describe('parsePoRunConfig', () => {
  it('accepts lists or comma strings and rejects unknown keys', () => {
    expect(parsePoRunConfig({ preset: 'dev', domains: 'engineering, review', modes: ['plan'] })).toEqual({
      preset: 'dev',
      domains: ['engineering', 'review'],
      modes: ['plan'],
    });
    expect(parsePoRunConfig({ subagentModel: 'provider/model', subagentThinking: 'high' })).toEqual({
      subagentModel: 'provider/model',
      subagentThinking: 'high',
    });
    expect(() => parsePoRunConfig({ prest: 'dev' })).toThrow('Invalid runConfig');
    expect(() => parsePoRunConfig({ preset: ['a', 'b'] })).toThrow('preset');
  });

  it("keeps a templated step's own keys and fails a misspelled one", () => {
    const pi = { name: 'pi', reads: ['preset', 'prompt', 'effort'] };
    expect(parsePoRunConfig({ preset: 'dev', effort: 'deep' }, pi)).toEqual({ preset: 'dev' });
    expect(() => parsePoRunConfig({ prest: 'dev' }, pi)).toThrow(
      'prest is neither a Po setting nor read by the "pi" command',
    );
    // An engine that does not say what its template reads leaves such keys to it.
    expect(parsePoRunConfig({ prest: 'dev' }, { name: 'pi' })).toEqual({});
  });
});

it('omits only the host implicit step preset, leaving all other selections subject to admission', () => {
  const config = { preset: 'default', domains: ['engineering'], profile: 'reviewer' };
  expect(sessionSelection(config, 'default')).toStrictEqual({ domains: ['engineering'], profile: 'reviewer' });
  expect(sessionSelection(config, 'other')).toStrictEqual(config);
  expect(sessionSelection(config)).toStrictEqual(config);
});

describe('stepEnvironment', () => {
  it('keeps only what the step adds or changes', () => {
    expect(
      stepEnvironment(
        { PATH: '/usr/bin', HOME: '/other', WORKFLOW_RUN_DIR: '/r' },
        { PATH: '/usr/bin', HOME: '/home' },
      ),
    ).toEqual({
      HOME: '/other',
      WORKFLOW_RUN_DIR: '/r',
    });
  });
});

describe('createStepExecutor', () => {
  it('allows an omitted preset on a host with an implicit step preset', async () => {
    const harness = dependencies();
    const runtime = harness.deps.runtime;
    const execution = await createStepExecutor({
      ...harness.deps,
      runtime: { ...runtime, workflowHost: { ...runtime.workflowHost, implicitStepPreset: 'dev' } },
    }).custom!({ cwd: '/repo', env: STEP_ENV, stepName: 'Diagnose', customRun: { prompt: 'go' } });
    expect(harness.created[0]?.selection).toEqual({});
    harness.settle();
    await execution.completion;
  });
  it('rejects missing inspection and missing effective preset before creating a child', async () => {
    const harness = dependencies();
    for (const service of [harness.sessionService, { ...harness.sessionService, readExecutionState: undefined }]) {
      const execution = await createStepExecutor({ ...harness.deps, sessionService: service }).custom!({
        cwd: '/repo',
        env: STEP_ENV,
        stepName: 'Diagnose',
        customRun: { prompt: 'go' },
      });
      const outcome = await execution.completion;
      expect(outcome).toHaveProperty('error');
      if (!('error' in outcome)) throw new Error('Expected a failed execution');
      expect(outcome.error).toBeInstanceOf(Error);
    }
    expect(harness.sessionService.create).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'pending', 'held', 'error', 'busy', 'unresolved'])(
    'waits without reminders for %s ownership and stops promptly',
    async (kind) => {
      const harness = dependencies({ busyRetryMs: 1, runnerDeadlineMs: 0 });
      const read = vi.fn(async () =>
        kind === 'unresolved'
          ? new Promise<never>(() => undefined)
          : {
              isIdle: kind !== 'busy',
              hasPendingMessages: kind === 'pending',
              ...(kind === 'unknown'
                ? {}
                : {
                    backgroundWork: {
                      items:
                        kind === 'held' ? [{ id: 'runner', sessionId: 'step-session', provider: 'po-runner' }] : [],
                      errors: kind === 'error' ? [{ provider: 'po-task', message: 'unavailable' }] : [],
                    },
                  }),
            },
      );
      const execution = await createStepExecutor({
        ...harness.deps,
        sessionService: { ...harness.sessionService, readExecutionState: read },
      }).custom!({
        cwd: '/repo',
        env: STEP_ENV,
        stepName: 'Diagnose',
        customRun: { prompt: 'go' },
        runConfig: { preset: 'dev' },
      });
      harness.settle();
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      if (kind !== 'unresolved') {
        await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(3));
        expect(
          harness.telemetry.recordEvent.mock.calls.filter(([name]) => name === 'po_workflow.step_waiting'),
        ).toEqual([
          [
            'po_workflow.step_waiting',
            {
              'workflow.step.name': 'Diagnose',
              templated: false,
              items: kind === 'held' ? 'po-runner:runner' : '',
              errors: kind === 'error' ? 'po-task: unavailable' : '',
              coordinator: kind === 'unknown' ? 'missing' : 'available',
            },
          ],
        ]);
      } else {
        expect(
          harness.telemetry.recordEvent.mock.calls.filter(([name]) => name === 'po_workflow.step_waiting'),
        ).toEqual([]);
      }
      expect(harness.sessionService.prompt).toHaveBeenCalledTimes(1);
      await execution.stop();
      await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
      expect(
        harness.telemetry.recordEvent.mock.calls.filter(([name]) => name === 'po_workflow.step_waiting'),
      ).toHaveLength(kind === 'unresolved' ? 0 : 1);
    },
  );

  it.each(['off', 'inherited', 'jobTools'])('binds the run context and code mode (%s)', async (mode) => {
    const run = { runId: 'r1', ownerSessionId: 'parent', runKey: 'run', registryWorkspace: 'repo' };
    const config = {
      definition: { source: 'repo', key: 'build.yml' },
      revision: 'revision-used',
      requireCodeMode: mode === 'inherited',
      workflow: { name: 'Build', ...(mode === 'jobTools' ? { tools: './tools' } : {}) },
    };
    const current: PoWorkflowRunState = { run, stage: 'running', jobs: [] };
    const unsubscribe = vi.fn();
    const state: PoWorkflowRunsService = {
      readConfig: vi.fn(async () => config),
      readState: vi.fn(async () => current),
      subscribe: vi.fn((_id, listener) => {
        listener(current);
        return unsubscribe;
      }),
    };
    const harness = dependencies({ workflowRuns: state });
    const env = { ...STEP_ENV, WORKFLOW_RUN_ID: 'wrong-run', WORKFLOW_JOB_NAME: 'build', COLOR: 'jade' };
    const jobEnvironment = { COLOR: 'rose' };
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      runId: run.runId,
      env,
      jobEnvironment,
      attempt: 2,
      stepName: 'Compile',
      traceparent: 'trusted-step-trace',
      customRun: { prompt: 'Compile it' },
      runConfig: { preset: 'dev', profile: null },
      identity: { kind: 'none' },
    });
    expect(state.readConfig).toHaveBeenCalledExactlyOnceWith(run.runId);
    expect(state.readState).toHaveBeenCalledExactlyOnceWith(run.runId);
    const context = harness.created[0]?.workflowContext;
    expect(context).toMatchObject({
      run,
      config,
      job: 'build',
      step: 'Compile',
      attempt: 2,
      traceparent: 'trusted-step-trace',
      identity: { kind: 'none' },
      jobEnvironment,
      stepEnvironment: env,
    });
    expect(harness.created[0]?.environment).not.toHaveProperty('traceparent');
    // A step with no children and no jobTools runs in modes that never mount this package.
    if (mode === 'jobTools') expect(harness.created[0]?.requiredPackages).toEqual(['@agimon-ai/po-workflow']);
    else expect(harness.created[0]).not.toHaveProperty('requiredPackages');
    expect(harness.created[0]?.requireCodeMode).toBe(mode === 'off' ? undefined : true);
    expect(Object.isFrozen(context)).toBe(true);
    env.COLOR = 'changed';
    jobEnvironment.COLOR = 'changed';
    expect(context?.jobEnvironment.COLOR).toBe('rose');
    expect(context?.stepEnvironment.COLOR).toBe('jade');
    const listener = vi.fn();
    context!.state.subscribe('r1', listener)();
    expect(listener).toHaveBeenCalledWith(current);
    expect(unsubscribe).toHaveBeenCalledOnce();
    await expect(context!.state.readConfig('sibling')).resolves.toBeUndefined();
    await expect(context!.state.readState('sibling')).resolves.toBeUndefined();
    expect(() => context!.state.subscribe('sibling', listener)).toThrow('own workflow run');
    harness.settle();
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
  });

  it('refuses an environment-only run ID before a step creates a session on an authority-bound host', async () => {
    const base = runtime();
    const readState = vi.fn(async () => undefined);
    const harness = dependencies({
      runtime: {
        ...base,
        workflowHost: {
          ...base.workflowHost,
          durable: { ...base.workflowHost.durable!, registerLaunchAuthority: vi.fn() },
        },
      },
      workflowRuns: { readConfig: vi.fn(), readState, subscribe: () => () => undefined },
    });
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: { ...STEP_ENV, WORKFLOW_RUN_ID: 'r1', WORKFLOW_JOB_NAME: 'build' },
      jobEnvironment: {},
      attempt: 1,
      stepName: 'Compile',
      customRun: { prompt: 'Compile it' },
      runConfig: { preset: 'dev' },
    });
    await expect(execution.completion).resolves.toHaveProperty(
      'error.message',
      'This workflow step requires its registered run identity.',
    );
    expect(readState).not.toHaveBeenCalled();
    expect(harness.sessionService.create).not.toHaveBeenCalled();
  });
  it.each(['missing-config', 'missing-state', 'different-owner', 'disposed-owner', 'missing-metadata'])(
    'fails closed without creating a step when its owning run is %s',
    async (problem) => {
      const harness = dependencies({
        workflowRuns: {
          readConfig: async () => {
            if (problem === 'disposed-owner') throw new Error('Owner disposed');
            return problem === 'missing-config'
              ? undefined
              : { definition: { source: 'repo', key: 'build.yml' }, revision: 'r', workflow: {} };
          },
          readState: async () =>
            problem === 'missing-state'
              ? undefined
              : {
                  run: {
                    runId: 'r1',
                    ownerSessionId: problem === 'different-owner' ? 'other' : 'parent',
                    runKey: 'run',
                    registryWorkspace: 'repo',
                  },
                  stage: 'running',
                  jobs: [],
                },
          subscribe: () => () => undefined,
        },
      });
      const execution = await createStepExecutor(harness.deps).custom!({
        cwd: '/repo',
        env: { ...STEP_ENV, WORKFLOW_RUN_ID: 'r1', WORKFLOW_JOB_NAME: 'build' },
        ...(problem === 'missing-metadata' ? {} : { jobEnvironment: {}, attempt: 1 }),
        stepName: 'Compile',
        customRun: { prompt: 'Compile it' },
        runConfig: { preset: 'dev' },
      });
      expect(await execution.completion).toHaveProperty('error');
      expect(harness.sessionService.create).not.toHaveBeenCalled();
    },
  );

  it('opens a pinned child session, prompts it, and completes when it settles', async () => {
    const harness = dependencies();
    const executor = createStepExecutor(harness.deps);

    const execution = await executor.custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose the defect',
      customRun: { prompt: 'Diagnose it' },
      runConfig: {
        preset: 'examples',
        domains: ['engineering'],
        modes: ['plan'],
        model: 'p/m',
        thinking: 'high',
      },
    });

    expect(harness.created).toEqual([
      {
        cwd: '/repo',
        name: 'Diagnose the defect · diagnose · dev-fix',
        parentSessionId: 'parent',
        sessionProvenance: WORKFLOW_STEP_SESSION_PROVENANCE,
        interaction: 'unattended',
        selection: { preset: 'examples', modes: ['plan'], domains: ['engineering'] },
        model: 'p/m',
        thinking: 'high',
        environment: {
          WORKFLOW_NAME: 'dev-fix',
          WORKFLOW_STEP_DISPLAY: 'diagnose > Diagnose the defect',
          WORKFLOW_RUN_DIR: '/runs/r1',
        },
      },
    ]);
    expect(harness.sessionService.prompt).toHaveBeenCalledWith('step-session', 'Diagnose it');
    expect(execution.ref).toEqual({
      kind: 'session',
      id: 'step-session',
      label: 'Diagnose the defect · diagnose · dev-fix',
    });

    harness.settle();
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    // Done, the session stops running but stays readable in the workflow's view.
    expect(harness.sessionService.release).toHaveBeenCalledExactlyOnceWith('step-session');
  });

  it('dedupes identical step/job names and includes matrix index without raw inputs', async () => {
    const harness = dependencies();
    const executor = createStepExecutor(harness.deps);
    const execution = await executor.custom!({
      cwd: '/repo',
      env: { WORKFLOW_NAME: 'dev-full', WORKFLOW_JOB_NAME: 'verify', WORKFLOW_INPUT_SECRET: 'super-secret' },
      stepName: 'verify',
      matrixIndex: 2,
      customRun: { prompt: 'Run verify' },
      runConfig: { preset: 'examples' },
    });
    expect(harness.created[0]?.name).toBe('verify #m2 · dev-full');
    expect(harness.created[0]?.name).not.toContain('super-secret');
    expect(execution.ref?.label).toBe('verify #m2 · dev-full');
    harness.settle();
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
  });

  it('releases a settled step only after its running-command deadline', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const runExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          const harness = dependencies({ busyRetryMs: 5, runnerDeadlineMs: 20 });
          const read = vi.fn(async () => ({
            isIdle: true,
            hasPendingMessages: false,
            backgroundWork: {
              items: [{ id: 'runner', sessionId: 'step-session', provider: 'po-runner', status: 'running' }],
              errors: [],
            },
          }));
          const executor = createStepExecutor({
            ...harness.deps,
            runtime: {
              ...harness.deps.runtime,
              invocation: {
                runExit: (program, options) => runExit(Effect.provideService(program, Clock.Clock, clock), options),
              },
            },
            sessionService: { ...harness.sessionService, readExecutionState: read },
          });
          const execution = yield* Effect.promise(() =>
            executor.custom!({
              cwd: '/repo',
              env: STEP_ENV,
              stepName: 'Develop',
              customRun: { prompt: 'Start a development server' },
              runConfig: { preset: 'dev' },
            }),
          );
          harness.settle();
          yield* clock.adjust(19);
          expect(read).toHaveBeenCalled();
          expect(harness.sessionService.release).not.toHaveBeenCalled();
          yield* clock.adjust(1);
          expect(yield* Effect.promise(() => execution.completion)).toEqual({ exitCode: 0 });
          expect(harness.sessionService.release).toHaveBeenCalledExactlyOnceWith('step-session');
        }),
      ),
    );
  });

  it("appends the entry's system prompt to the step session", async () => {
    const harness = dependencies();

    await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Develop',
      customRun: { prompt: 'Implement the task', systemPrompt: 'You are running job "development".' },
      runConfig: { preset: 'dev', model: 'claude-bridge/claude-opus-5-5', thinking: 'medium' },
    });

    expect(harness.created[0]).toMatchObject({
      model: 'claude-bridge/claude-opus-5-5',
      thinking: 'medium',
      appendSystemPrompt: 'You are running job "development".',
    });
    expect(harness.sessionService.prompt).toHaveBeenCalledWith('step-session', 'Implement the task');
  });

  it('reports a harness fault as an error outcome and releases the session', async () => {
    const harness = dependencies();
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose',
      customRun: { prompt: 'go' },
      runConfig: { preset: 'dev' },
    });

    harness.fail(new Error('provider refused'));
    await expect(execution.completion).resolves.toEqual({ error: new Error('provider refused') });
    expect(harness.sessionService.release).toHaveBeenCalledWith('step-session');
  });

  it('ends the step on stop even when its turn never settles', async () => {
    const harness = dependencies();
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose',
      customRun: { prompt: 'go' },
      runConfig: { preset: 'dev' },
    });

    await execution.stop();
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(harness.sessionService.release).toHaveBeenCalledWith('step-session');
  });

  it('aborts a stopped turn on a host that cannot release sessions', async () => {
    const harness = dependencies();
    const { release: _release, ...withoutRelease } = harness.sessionService;
    const execution = await createStepExecutor({ ...harness.deps, sessionService: withoutRelease }).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose',
      customRun: { prompt: 'go' },
      runConfig: { preset: 'dev' },
    });

    await execution.stop();
    await execution.completion;
    expect(harness.sessionService.abort).toHaveBeenCalledWith('step-session');
  });

  it('finishes the step when its session will not end, and reports it', async () => {
    const harness = dependencies({ releaseTimeoutMs: 5 });
    harness.sessionService.release.mockImplementation(() => new Promise<undefined>(() => undefined));
    const execution = await createStepExecutor({ ...harness.deps, releaseTimeoutMs: 5 }).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose',
      customRun: { prompt: 'go' },
      runConfig: { preset: 'dev' },
    });

    harness.settle();
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(harness.telemetry.recordWarning).toHaveBeenCalledWith(
      'po_workflow.step_session_release_failed',
      expect.any(Error),
      expect.objectContaining({ 'workflow.step.name': 'Diagnose', 'failure.kind': 'timeout', 'failure.count': 1 }),
    );
  });

  it('categorizes a rejected release as cleanup', async () => {
    const harness = dependencies();
    harness.sessionService.release.mockRejectedValueOnce(new Error('release failed'));
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose',
      customRun: { prompt: 'go' },
      runConfig: { preset: 'dev' },
    });
    harness.settle();
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(harness.telemetry.recordWarning).toHaveBeenCalledWith(
      'po_workflow.step_session_release_failed',
      expect.any(Error),
      expect.objectContaining({ 'failure.kind': 'cleanup', 'failure.count': 1 }),
    );
  });

  it('fails an invalid runConfig with its reason, before opening a session', async () => {
    const harness = dependencies();
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose',
      customRun: { prompt: 'go' },
      runConfig: { mode: 'dev' },
    });

    await expect(execution.completion).resolves.toEqual({
      error: expect.objectContaining({ message: expect.stringContaining('Invalid runConfig') }),
    });
    expect(harness.sessionService.create).not.toHaveBeenCalled();
    expect(harness.telemetry.recordError).toHaveBeenCalledWith(
      'po_workflow.step_session_failed',
      expect.any(Error),
      expect.objectContaining({ 'workflow.step.name': 'Diagnose' }),
      { includeException: true },
    );
  });

  it('fails a session that cannot be opened with the reason the host gave', async () => {
    const harness = dependencies();
    harness.sessionService.create.mockRejectedValueOnce(new Error('No configured model matched p/unknown.'));
    const execution = await createStepExecutor(harness.deps).custom!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Diagnose',
      customRun: { prompt: 'go' },
      runConfig: { preset: 'dev' },
    });

    await expect(execution.completion).resolves.toEqual({ error: new Error('No configured model matched p/unknown.') });
    expect(harness.sessionService.prompt).not.toHaveBeenCalled();
  });

  it('runs commands in a pane and declines when no pane opens', async () => {
    const pane: StepPane = {
      target: '/tmp/workflow-steps/id-1.sock',
      completion: Promise.resolve({ exitCode: 3 }),
      stop: vi.fn(async () => true),
    };
    const launchPane = vi.fn(async () => pane);
    const createId = vi.fn(() => 'id-1');
    const executor = createStepExecutor(dependencies({ launchPane, createId }).deps);

    const execution = await executor.command!({
      cwd: '/repo',
      env: { ...STEP_ENV, WORKFLOW_RUN_ID: 'run-1' },
      stepName: 'Install',
      command: 'pnpm install',
      interactive: false,
    });
    expect(launchPane).toHaveBeenCalledWith({
      id: 'id-1',
      command: 'pnpm install',
      cwd: '/repo',
      env: { ...STEP_ENV, WORKFLOW_RUN_ID: 'run-1' },
    });
    expect(createId).toHaveBeenCalledWith('run-1');
    expect(execution?.ref).toEqual({ kind: 'pane', id: '/tmp/workflow-steps/id-1.sock', label: 'Install' });
    await expect(execution?.completion).resolves.toEqual({ exitCode: 3 });
    await execution?.stop();
    expect(pane.stop).toHaveBeenCalledTimes(1);

    launchPane.mockResolvedValueOnce(undefined as never);
    await expect(
      executor.command!({ cwd: '/repo', env: STEP_ENV, stepName: 'Install', command: 'x', interactive: true }),
    ).resolves.toBeUndefined();
  });

  it('leaves commands to the engine without a pane launcher', async () => {
    await expect(
      createStepExecutor(dependencies().deps).command!({
        cwd: '/repo',
        env: STEP_ENV,
        stepName: 'Install',
        command: 'pnpm install',
        interactive: false,
      }),
    ).resolves.toBeUndefined();
  });

  it('declines a command with no shell form when the host cannot prompt a session', async () => {
    const launchPane = vi.fn();
    const harness = dependencies({ launchPane });
    const { prompt: _prompt, ...sessionService } = harness.sessionService;
    await expect(
      createStepExecutor({ ...harness.deps, sessionService }).command!({
        cwd: '/repo',
        env: STEP_ENV,
        stepName: 'Develop',
        interactive: true,
        template: { name: 'po', inProcess: true, prompt: 'Implement it' },
      }),
    ).resolves.toBeUndefined();
    expect(launchPane).not.toHaveBeenCalled();
  });

  it('runs an in-process templated command as a step session from its values', async () => {
    const launchPane = vi.fn();
    const harness = dependencies({ launchPane });
    const execution = await createStepExecutor(harness.deps).command!({
      cwd: '/repo',
      env: { ...STEP_ENV, WORKFLOW_STATUS_FILE: '/tmp/step.status' },
      stepName: 'Develop',
      command: "./pi.sh --model 'p/m' 'Implement it'",
      interactive: true,
      runConfig: { preset: 'dev', domains: ['development'], model: 'p/m', thinking: 'xhigh', script: 'custom' },
      template: { name: 'pi', inProcess: true, choice: 'deep', prompt: 'Implement it', systemPrompt: 'Decide.' },
    });

    expect(launchPane).not.toHaveBeenCalled();
    expect(harness.created[0]).toMatchObject({
      selection: { preset: 'dev', domains: ['development'] },
      model: 'p/m',
      thinking: 'xhigh',
      appendSystemPrompt: 'Decide.',
    });
    // The host ends the step, so hooks in the session get no status file and stand down.
    expect(harness.created[0]?.environment).not.toHaveProperty('WORKFLOW_STATUS_FILE');
    expect(harness.sessionService.prompt).toHaveBeenCalledWith('step-session', 'Implement it');
    expect(execution?.ref).toMatchObject({ kind: 'session', id: 'step-session' });
  });

  it('sends a templated command without in-process to a pane', async () => {
    const pane: StepPane = { target: '/tmp/p.sock', completion: Promise.resolve({ exitCode: 0 }), stop: vi.fn() };
    const launchPane = vi.fn(async () => pane);
    const harness = dependencies({ launchPane });
    await createStepExecutor(harness.deps).command!({
      cwd: '/repo',
      env: STEP_ENV,
      stepName: 'Review',
      command: "./claude.sh 'Review it'",
      interactive: true,
      template: { name: 'claude', inProcess: false, prompt: 'Review it' },
    });
    expect(launchPane).toHaveBeenCalledOnce();
    expect(harness.sessionService.create).not.toHaveBeenCalled();
  });

  it('prompts an idle session that has not decided, until it records a decision', async () => {
    const outcome = memoryOutcome();
    const prompts: string[] = [];
    const sessionService = {
      readExecutionState: vi.fn(async () => ({
        isIdle: true,
        hasPendingMessages: false,
        backgroundWork: { items: [], errors: [] },
      })),
      create: vi.fn(async (request: PoHubSessionCreateRequest) => ({ sessionId: 's1', cwd: request.cwd })),
      // The agent settles at once; on its second turn it records an outcome.
      prompt: vi.fn(async (_id: string, text: string) => {
        prompts.push(text);
        if (prompts.length === 2) outcome.decide();
        return { settled: Promise.resolve() };
      }),
      abort: vi.fn(async () => undefined),
    };
    const execution = await createStepExecutor({ ...dependencies().deps, sessionService }).command!({
      cwd: '/repo',
      env: STEP_ENV,
      outcome: outcome.binding,
      stepName: 'Develop',
      command: 'unused',
      interactive: true,
      template: { name: 'pi', inProcess: true, prompt: 'Implement it' },
      runConfig: { preset: 'dev' },
    });

    await expect(execution?.completion).resolves.toEqual({ exitCode: 0 });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('has no recorded outcome yet');
  });

  it('lets a busy session finish its own turn before reminding it, and skips the reminder once it decided', async () => {
    const outcome = memoryOutcome();
    const prompts: string[] = [];
    let busyAttempts = 0;
    const sessionService = {
      readExecutionState: vi.fn(async () => ({
        isIdle: true,
        hasPendingMessages: false,
        backgroundWork: { items: [], errors: [] },
      })),
      create: vi.fn(async (request: PoHubSessionCreateRequest) => ({ sessionId: 's1', cwd: request.cwd })),
      // Web guidance started a turn just as the agent settled; that turn records the outcome.
      prompt: vi.fn(async (_id: string, text: string) => {
        prompts.push(text);
        if (prompts.length === 1) return { settled: Promise.resolve() };
        busyAttempts += 1;
        if (busyAttempts === 2) outcome.decide();
        throw new Error('The session is busy with an agent operation');
      }),
      abort: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const execution = await createStepExecutor({ ...dependencies().deps, sessionService, busyRetryMs: 1 }).command!({
      cwd: '/repo',
      env: STEP_ENV,
      outcome: outcome.binding,
      stepName: 'Develop',
      command: 'unused',
      interactive: true,
      template: { name: 'pi', inProcess: true, prompt: 'Implement it' },
      runConfig: { preset: 'dev' },
    });

    await expect(execution?.completion).resolves.toEqual({ exitCode: 0 });
    expect(busyAttempts).toBe(2);
  });
});

describe('approval waits in the step executor', () => {
  type Record = { id: string; state: string };
  /** An outcome the step must record, and the session service and queue around it. */
  function harness(options: {
    records: () => Record[] | Promise<Record[]>;
    phase?: string;
    decided?: boolean;
    reopen?: boolean;
    onPrompt?: (count: number) => void;
  }) {
    const outcome = memoryOutcome(options.decided);
    const prompts: string[] = [];
    const sessionService = {
      readExecutionState: vi.fn(async () => ({
        isIdle: true,
        hasPendingMessages: false,
        backgroundWork: { items: [], errors: [] },
      })),
      create: vi.fn(async (request: PoHubSessionCreateRequest) => ({
        sessionId: options.reopen && request.reopenSessionId !== undefined ? request.reopenSessionId : 's1',
        cwd: request.cwd,
      })),
      prompt: vi.fn(async (_id: string, text: string) => {
        prompts.push(text);
        options.onPrompt?.(prompts.length);
        if (prompts.length === 2) outcome.decide();
        return { settled: Promise.resolve() };
      }),
      abort: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const approvals = {
      unsettled: vi.fn(async () => options.records()),
      detachIfPending: vi.fn(async () => {
        const records = await options.records();
        return records.length > 0 && records.every((record) => record.state === 'pending');
      }),
      abandon: vi.fn(async () => 0),
    };
    const base = dependencies();
    const executor = createStepExecutor({
      ...base.deps,
      sessionService,
      busyRetryMs: 1,
      approvals: () => approvals,
    });
    const run = (resume?: { sessionId: string }) =>
      executor.command!({
        cwd: '/repo',
        env: { ...STEP_ENV, WORKFLOW_PHASE: options.phase ?? 'job' },
        outcome: outcome.binding,
        stepName: 'Develop',
        command: 'unused',
        interactive: true,
        template: { name: 'pi', inProcess: true, prompt: 'Implement it' },
        runConfig: { preset: 'dev' },
        ...(resume === undefined ? {} : { resume }),
      });
    return { run, prompts, sessionService, approvals, outcome, telemetry: base.telemetry };
  }

  it('parks an idle job step whose only unsettled requests are undecided, and keeps them', async () => {
    const f = harness({ records: () => [{ id: 'a1', state: 'pending' }] });

    await expect((await f.run())?.completion).resolves.toEqual({ waiting: { sessionId: 's1', approvalIds: ['a1'] } });
    expect(f.prompts).toHaveLength(1);
    expect(f.approvals.detachIfPending).toHaveBeenCalledWith('s1');
    expect(f.approvals.abandon).not.toHaveBeenCalled();
    expect(f.sessionService.release).toHaveBeenCalledWith('s1');
  });

  it('waits while an approved outcome is on its way, then gates the step as usual', async () => {
    const sequence: Record[][] = [[{ id: 'a1', state: 'approved' }], [{ id: 'a1', state: 'succeeded' }]];
    const f = harness({ records: () => sequence.shift() ?? [] });

    await expect((await f.run())?.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.approvals.detachIfPending).not.toHaveBeenCalled();
    expect(f.approvals.unsettled.mock.calls.length).toBeGreaterThanOrEqual(3);
    // Nothing undecided remains, so the reminder goes out and the step ends for good.
    expect(f.prompts).toHaveLength(2);
    expect(f.approvals.abandon).toHaveBeenCalledWith('s1');
  });

  it('nudges as before when the queue cannot be read', async () => {
    const f = harness({
      records: () => {
        throw new Error('queue unavailable');
      },
    });

    await expect((await f.run())?.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.prompts).toHaveLength(2);
    expect(f.approvals.detachIfPending).not.toHaveBeenCalled();
    expect(f.telemetry.recordWarning).toHaveBeenCalled();
  });

  it('parks a job step that already completed while the person has not decided', async () => {
    const f = harness({ records: () => [{ id: 'a1', state: 'pending' }], decided: true });

    await expect((await f.run())?.completion).resolves.toEqual({ waiting: { sessionId: 's1', approvalIds: ['a1'] } });
    expect(f.prompts).toHaveLength(1);
    expect(f.approvals.abandon).not.toHaveBeenCalled();
  });

  it.each(['pre', 'post'])('holds a %s step in place until the person decides, then ends it', async (phase) => {
    const sequence: Record[][] = [
      [{ id: 'a1', state: 'pending' }],
      [{ id: 'a1', state: 'pending' }],
      [{ id: 'a1', state: 'approved' }],
      [{ id: 'a1', state: 'succeeded' }],
    ];
    let drained = false;
    const f = harness({
      records: () => sequence.shift() ?? ((drained = true), []),
      phase,
      decided: true,
    });
    f.approvals.abandon.mockImplementation(async () => {
      expect(drained).toBe(true);
      return 0;
    });

    await expect((await f.run())?.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.approvals.detachIfPending).not.toHaveBeenCalled();
    expect(f.approvals.abandon).toHaveBeenCalledTimes(1);
  });

  it('takes back a held request once the step records a fail', async () => {
    let calls = 0;
    const f = harness({
      phase: 'pre',
      records: async () => {
        if (++calls === 2) await f.outcome.binding.record('s1', { kind: 'fail', reason: 'blocked' });
        return [{ id: 'a1', state: 'pending' }];
      },
    });

    await expect((await f.run())?.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.approvals.detachIfPending).not.toHaveBeenCalled();
    expect(f.approvals.abandon).toHaveBeenCalledWith('s1');
  });

  it('takes back a held request when the step is stopped', async () => {
    const f = harness({ records: () => [{ id: 'a1', state: 'pending' }], phase: 'post', decided: true });
    const execution = await f.run();
    await vi.waitFor(() => expect(f.approvals.unsettled.mock.calls.length).toBeGreaterThan(2));

    await execution?.stop();
    await expect(execution?.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.approvals.abandon).toHaveBeenCalledWith('s1');
  });

  it('keeps waiting when the approval service will not detach, instead of ending over the request', async () => {
    const f = harness({ records: () => [{ id: 'a1', state: 'pending' }], decided: true });
    f.approvals.detachIfPending.mockRejectedValueOnce(new Error('unknown session')).mockResolvedValueOnce(false);

    await expect((await f.run())?.completion).resolves.toEqual({ waiting: { sessionId: 's1', approvalIds: ['a1'] } });
    expect(f.approvals.detachIfPending).toHaveBeenCalledTimes(3);
    expect(f.approvals.abandon).not.toHaveBeenCalled();
  });

  it('parks a decided step that was busy when its approval was still undecided', async () => {
    const f = harness({ records: () => [{ id: 'a1', state: 'pending' }], decided: true });
    let busy = true;
    f.sessionService.prompt.mockImplementation(async (_id: string, text: string) => {
      f.prompts.push(text);
      if (busy) {
        busy = false;
        throw new Error('Session is busy');
      }
      return { settled: Promise.resolve() };
    });

    await expect((await f.run())?.completion).resolves.toEqual({ waiting: { sessionId: 's1', approvalIds: ['a1'] } });
    expect(f.approvals.abandon).not.toHaveBeenCalled();
  });

  it('reopens a parked session without a prompt and lets the approval outcome start its turn', async () => {
    const sequence: Record[][] = [[{ id: 'a1', state: 'succeeded' }]];
    const f = harness({ records: () => sequence.shift() ?? [], reopen: true, decided: true });

    await expect((await f.run({ sessionId: 'parked' }))?.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.sessionService.create).toHaveBeenCalledWith(expect.objectContaining({ reopenSessionId: 'parked' }));
    expect(f.prompts).toHaveLength(0);
    // Only the take-back of a step that ended for good; a refused reopen would add another.
    expect(f.approvals.abandon).toHaveBeenCalledTimes(1);
  });

  it('starts over when the host will not reopen the parked session, taking back what it asked', async () => {
    const f = harness({ records: () => [], decided: true });

    await expect((await f.run({ sessionId: 'parked' }))?.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.prompts).toEqual(['Implement it']);
    expect(f.approvals.abandon).toHaveBeenCalledWith('parked');
  });
});
describe('managed child feedback in the step executor', () => {
  async function fixture() {
    const hostRuntime = runtime();
    const store = hostRuntime.workflowStore!()!;
    const fence = await store.activateOwner('test', 'host');
    const admit = (runId: string) =>
      store.admitRun({
        authorityId: 'test',
        workspaceId: 'repo',
        runKey: 'run',
        runId,
        launcherSessionId: 'launcher',
        attemptId: runId,
        requestHash: runId,
        ownerSessionId: 'parent',
        configuration: {},
      });
    await admit('r1');
    /** End one generation and admit the next of the same run key, as a recovery does. */
    const recover = async (from: string, to: string) => {
      const ended = (await store.readRun(from))!;
      await store.updateRun({ runId: from, expectedRevision: ended.revision, fence, lifecycle: 'failed' });
      await admit(to);
    };
    const run = { runId: 'r1', ownerSessionId: 'parent', runKey: 'run', registryWorkspace: 'repo' };
    fs.writeFileSync(path.join(hostRuntime.cwd, 'brief.md'), 'a reviewed brief');
    const config = {
      definition: { source: 'repo', key: 'build.yml' },
      revision: 'revision-used',
      workflow: {
        jobs: {
          brief: {
            children: ['review'],
            steps: [],
            completion: { 'max-continuations': 3 },
            'acceptance-criteria': {
              accuracy: { description: 'Grounded claims', 'verified-by': 'review', artifacts: ['brief.md'] },
            },
          },
        },
        'child-jobs': {
          review: {
            steps: [
              {
                name: 'Independent review',
                runConfig: { preset: 'review', model: 'provider/review' },
                customRun: { prompt: 'Review the evidence' },
              },
            ],
          },
        },
      },
    };
    const current: PoWorkflowRunState = { run, stage: 'running', jobs: [] };
    const workflowRuns: PoWorkflowRunsService = {
      readConfig: async () => config,
      readState: async () => current,
      subscribe: (_id, listener) => {
        listener(current);
        return () => undefined;
      },
    };
    const created = new Map<string, PoHubSessionCreateRequest>();
    const sessionService = {
      create: vi.fn(async (request: PoHubSessionCreateRequest) => {
        const sessionId = `session-${created.size + 1}`;
        created.set(sessionId, request);
        return { sessionId, cwd: request.cwd };
      }),
      readExecutionState: vi.fn(async (_sessionId: string): Promise<PoHubSessionExecutionState> => ({
        isIdle: true,
        hasPendingMessages: false,
        backgroundWork: { items: [], errors: [] },
      })),
      prompt: vi.fn(async (_id: string, _prompt: string) => ({ settled: Promise.resolve() })),
      abort: vi.fn(async () => undefined),
      release: vi.fn(async (_sessionId: string) => undefined),
    };
    const env = {
      WORKFLOW_RUN_ID: 'r1',
      WORKFLOW_JOB_NAME: 'brief',
      WORKFLOW_RUN_DIR: hostRuntime.cwd,
      WORKFLOW_NAME: 'Build',
    };
    return { hostRuntime, store, recover, workflowRuns, created, sessionService, env, config };
  }

  it.each([undefined, '/child-instructions.md'])(
    'uses workflow instructions rather than lead instructions for a child with override %s',
    async (override) => {
      const f = await fixture();
      const workflow = f.config.workflow as unknown as Workflow;
      workflow.instructions = '/workflow-instructions.md';
      workflow.jobs.brief.instructions = '/lead-instructions.md';
      workflow['child-jobs']!.review.instructions = override;
      f.sessionService.prompt.mockImplementation(async (sessionId) => {
        const capability = f.created.get(sessionId)!.workflowContext!.children!;
        if (capability.role === 'child')
          await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
        // The lead hears its child settle before completion; it spawns only on its first turn.
        else if (!(await capability.children!()).invocations.length)
          await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
        return { settled: Promise.resolve() };
      });
      const executor = createStepExecutor({
        ...dependencies().deps,
        runtime: f.hostRuntime,
        workflowRuns: f.workflowRuns,
        sessionService: f.sessionService,
      });
      const execution = await executor.custom!({
        cwd: f.hostRuntime.cwd,
        env: f.env,
        jobEnvironment: f.env,
        attempt: 1,
        stepName: 'Brief',
        runConfig: { preset: 'draft' },
        customRun: { prompt: 'Draft' },
      });
      await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
      expect(f.created.get('session-1')!.workflowContext!.instructions).toBe('/lead-instructions.md');
      expect(f.created.get('session-2')!.workflowContext!.instructions).toBe(override ?? '/workflow-instructions.md');
    },
  );

  it('refuses a complete or fix over an undecided approval, but lets a fail end the step', async () => {
    const f = await fixture();
    const brief = (f.config.workflow as unknown as Workflow).jobs.brief;
    delete brief.children;
    delete brief['acceptance-criteria'];
    const outcome = memoryOutcome();
    const approvals = {
      unsettled: vi.fn(async () => [{ id: 'a1', state: 'pending' }]),
      detachIfPending: vi.fn(async () => true),
      abandon: vi.fn(async () => 0),
    };
    let refusal: unknown;
    f.sessionService.prompt.mockImplementation(async (sessionId) => {
      const session = f.created.get(sessionId)!.workflowContext!.outcome!;
      refusal = await session.record({ kind: 'complete' }).catch((error: unknown) => error);
      await session.record({ kind: 'fail', reason: 'blocked' });
      return { settled: Promise.resolve() };
    });
    const executor = createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
      busyRetryMs: 1,
      approvals: () => approvals,
    });
    const execution = await executor.custom!({
      cwd: f.hostRuntime.cwd,
      env: f.env,
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft' },
      customRun: { prompt: 'Draft' },
      outcome: outcome.binding,
    });

    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(String(refusal)).toContain('has not decided an approval');
    expect((await outcome.binding.read())?.outcome?.kind).toBe('fail');
    expect(approvals.abandon).toHaveBeenCalledWith('session-1');
  });
  it.each([
    { name: 'writes on the reminder', writesOn: 2, nudges: '3', completes: true },
    { name: 'never writes', writesOn: 99, nudges: '1', completes: false },
  ])('reminds a child that stops before writing its artifact ($name)', async ({ writesOn, nudges, completes }) => {
    const f = await fixture();
    const workflow = f.config.workflow as unknown as Workflow;
    workflow['child-jobs']!.review.steps[0]!.artifacts = ['review.md'];
    const childPrompts: string[] = [];
    f.sessionService.prompt.mockImplementation(async (sessionId: string, text: string) => {
      const capability = f.created.get(sessionId)!.workflowContext!.children!;
      if (capability.role === 'child') {
        childPrompts.push(text);
        if (childPrompts.length >= writesOn) fs.writeFileSync(path.join(f.hostRuntime.cwd, 'review.md'), 'done');
        await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
      } else if (!(await capability.children!()).invocations.length)
        await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
      return { settled: Promise.resolve() };
    });
    const execution = await createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
    }).custom!({
      cwd: f.hostRuntime.cwd,
      env: { ...f.env, WORKFLOW_DECISION_NUDGE_CAP: nudges },
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft' },
      customRun: { prompt: 'Draft' },
    });
    await execution.completion;
    expect(childPrompts[1]).toContain('is not done: it must write');
    expect(childPrompts[1]).toContain('review.md');
    // One reminder per attempt; a child that never writes is retried once (maxRetries 1).
    expect(childPrompts).toHaveLength(completes ? 2 : 4);
    const invocation = (await f.store.readLead('r1', 'brief'))!.invocations[0]!;
    expect(invocation.state === 'completed').toBe(completes);
  });

  it.each([
    { name: 'writes it', writes: true },
    { name: 'never writes it', writes: false },
  ])('holds a multi-step child to its produced-by entry ($name)', async ({ writes }) => {
    const f = await fixture();
    const workflow = f.config.workflow as unknown as Workflow;
    const review = workflow['child-jobs']!.review;
    review.steps = [review.steps[0]!, { ...review.steps[0]!, name: 'Second look' }];
    workflow['run-directory'] = {
      entries: [{ path: 'out.md', kind: 'file', description: 'The verdict', 'produced-by': ['review'] }],
    } as Workflow['run-directory'];
    f.sessionService.prompt.mockImplementation(async (sessionId: string) => {
      const capability = f.created.get(sessionId)!.workflowContext!.children!;
      if (capability.role === 'child') {
        if (writes) fs.writeFileSync(path.join(f.hostRuntime.cwd, 'out.md'), 'verdict');
        await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
      } else if (!(await capability.children!()).invocations.length)
        await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
      return { settled: Promise.resolve() };
    });
    const execution = await createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
    }).custom!({
      cwd: f.hostRuntime.cwd,
      env: f.env,
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft' },
      customRun: { prompt: 'Draft' },
    });
    await execution.completion;
    const invocation = (await f.store.readLead('r1', 'brief'))!.invocations[0]!;
    expect(invocation.state === 'completed').toBe(writes);
    if (!writes) expect(invocation.error).toContain('out.md');
  });
  it.each([true, false])(
    'continues a re-spawned child in its earlier session when the host reopens it (reopens: %s)',
    async (reopens) => {
      const f = await fixture();
      f.sessionService.create.mockImplementation(async (request: PoHubSessionCreateRequest) => {
        if (request.reopenSessionId !== undefined && !reopens) throw new Error('Reopening is refused here.');
        const sessionId = request.reopenSessionId ?? `session-${f.created.size + 1}`;
        f.created.set(sessionId, request);
        return { sessionId, cwd: request.cwd };
      });
      // Each child turn spends five tool calls; a reopened session still carries its earlier ones.
      const spent = new Map<string, number>();
      f.sessionService.readExecutionState.mockImplementation(async (sessionId: string) => ({
        isIdle: true,
        hasPendingMessages: false,
        backgroundWork: { items: [], errors: [] },
        usage: { toolCount: spent.get(sessionId) ?? 0 },
      }));
      const childPrompts: string[] = [];
      const refusals: string[] = [];
      f.sessionService.prompt.mockImplementation(async (sessionId: string, text: string) => {
        const capability = f.created.get(sessionId)!.workflowContext!.children!;
        if (capability.role === 'lead') {
          const { invocations } = await capability.children!();
          if (invocations.length < 2) await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
          return { settled: Promise.resolve() };
        }
        childPrompts.push(text);
        spent.set(sessionId, (spent.get(sessionId) ?? 0) + 5);
        if (childPrompts.length === 1) {
          await capability.reportCriteria!({ results: { accuracy: { status: 'not-met', feedback: 'Cite sources.' } } });
          return { settled: Promise.resolve() };
        }
        await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } }).catch((error: Error) =>
          refusals.push(error.message),
        );
        await capability.reviewArtifacts!();
        await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
        return { settled: Promise.resolve() };
      });
      const base = dependencies();
      const execution = await createStepExecutor({
        ...base.deps,
        runtime: f.hostRuntime,
        workflowRuns: f.workflowRuns,
        sessionService: f.sessionService,
      }).custom!({
        cwd: f.hostRuntime.cwd,
        env: f.env,
        jobEnvironment: f.env,
        attempt: 1,
        stepName: 'Brief',
        runConfig: { preset: 'draft' },
        customRun: { prompt: 'Draft' },
      });
      await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
      const creates = f.sessionService.create.mock.calls.map(([request]) => request.reopenSessionId);
      expect(creates).toEqual(
        reopens ? [undefined, undefined, 'session-2'] : [undefined, undefined, 'session-2', undefined],
      );
      expect(base.telemetry.recordEvent).toHaveBeenCalledWith(
        'po_workflow.step_session_resume',
        expect.objectContaining({ outcome: reopens ? 'resumed' : 'fresh' }),
      );
      expect(childPrompts[1]!.startsWith('You are continuing your earlier work on this child job.')).toBe(reopens);
      expect(childPrompts[1]!.includes('call workflow.reviewArtifacts() again')).toBe(reopens);
      // The verdict rule holds either way: the second invocation was offered a session to resume.
      expect(refusals).toEqual(['Call workflow.reviewArtifacts() for this verification first.']);
      const stored = (await f.store.readLead('r1', 'brief'))!;
      const toolCounts = stored.invocations.map(
        (item) => (item.usage as { toolCount?: number } | undefined)?.toolCount,
      );
      expect(toolCounts).toEqual([5, 5]);
      expect(stored.state.stepSessions).toEqual({
        review: { 'Independent review': reopens ? 'session-2' : 'session-3' },
      });
    },
  );
  it.each([undefined, 'fresh' as const])(
    'reopens a rerun step in its own matrix copy session unless the job asks for fresh ones (session: %s)',
    async (session) => {
      const f = await fixture();
      const workflow = f.config.workflow as unknown as Workflow;
      workflow.jobs.solo = { steps: [], ...(session === undefined ? {} : { session }) } as Workflow['jobs'][string];
      f.sessionService.create.mockImplementation(async (request: PoHubSessionCreateRequest) => {
        const sessionId = request.reopenSessionId ?? `session-${f.created.size + 1}`;
        f.created.set(sessionId, request);
        return { sessionId, cwd: request.cwd };
      });
      const executor = createStepExecutor({
        ...dependencies().deps,
        runtime: f.hostRuntime,
        workflowRuns: f.workflowRuns,
        sessionService: f.sessionService,
      });
      const env = { ...f.env, WORKFLOW_JOB_NAME: 'solo' };
      for (const [matrixIndex, attempt] of [
        [0, 1],
        [1, 1],
        [0, 2],
      ]) {
        const execution = await executor.custom!({
          cwd: f.hostRuntime.cwd,
          env,
          jobEnvironment: env,
          attempt,
          matrixIndex,
          stepName: 'Draft',
          runConfig: { preset: 'draft' },
          customRun: { prompt: 'Draft' },
        });
        await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
      }
      const reopened = f.sessionService.create.mock.calls.map(([request]) => request.reopenSessionId);
      expect(reopened).toEqual(
        session === 'fresh' ? [undefined, undefined, undefined] : [undefined, undefined, 'session-1'],
      );
      const resumedPrompts = f.sessionService.prompt.mock.calls.filter(([, text]) =>
        text.startsWith('This step is running again: its previous attempt timed out.'),
      );
      expect(resumedPrompts.map(([sessionId]) => sessionId)).toEqual(session === 'fresh' ? [] : ['session-1']);
      const ledger = path.join(f.hostRuntime.cwd, 'step-sessions.ndjson');
      if (session === 'fresh') expect(fs.existsSync(ledger)).toBe(false);
      else
        expect(
          fs
            .readFileSync(ledger, 'utf8')
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
            .map(({ job, matrixIndex, step, sessionId }) => ({ job, matrixIndex, step, sessionId })),
        ).toEqual([
          { job: 'solo', matrixIndex: 0, step: 'Draft', sessionId: 'session-1' },
          { job: 'solo', matrixIndex: 1, step: 'Draft', sessionId: 'session-2' },
        ]);
    },
  );
  it('reopens a step session after a recovery runs the job again under a new run generation', async () => {
    const f = await fixture();
    const workflow = f.config.workflow as unknown as Workflow;
    workflow.jobs.solo = { steps: [] } as unknown as Workflow['jobs'][string];
    f.sessionService.create.mockImplementation(async (request: PoHubSessionCreateRequest) => {
      const sessionId = request.reopenSessionId ?? `session-${f.created.size + 1}`;
      f.created.set(sessionId, request);
      return { sessionId, cwd: request.cwd };
    });
    const executor = createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
    });
    for (const runId of ['r1', 'r2']) {
      const run = { runId, ownerSessionId: 'parent', runKey: 'run', registryWorkspace: 'repo' };
      f.workflowRuns.readState = async () => ({ run, stage: 'running', jobs: [] });
      const env = { ...f.env, WORKFLOW_RUN_ID: runId, WORKFLOW_JOB_NAME: 'solo' };
      const execution = await executor.custom!({
        cwd: f.hostRuntime.cwd,
        env,
        jobEnvironment: env,
        attempt: 1,
        stepName: 'Draft',
        runConfig: { preset: 'draft' },
        customRun: { prompt: 'Draft' },
      });
      await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    }
    expect(f.sessionService.create.mock.calls.map(([request]) => request.reopenSessionId)).toEqual([
      undefined,
      'session-1',
    ]);
    expect(f.sessionService.prompt.mock.calls.map(([sessionId, text]) => [sessionId, text.split('.')[0]])).toEqual([
      ['session-1', 'Draft'],
      ['session-1', 'This step is running again: its job is running again after a retry or a recovery'],
    ]);
  });
  it.each(['trailing step', 'postJob'])(
    'rejects reviewed bytes changed by a %s and blocks an ordinary dependent script',
    async (location) => {
      const f = await fixture();
      const workflow = f.config.workflow as unknown as Workflow;
      workflow.jobs.brief.steps = [{ name: 'Draft', runConfig: { preset: 'draft' }, customRun: { prompt: 'Draft' } }];
      if (location === 'postJob') workflow.jobs.brief.postJob = { steps: [{ run: 'mutate' }] };
      else workflow.jobs.brief.steps.push({ run: 'mutate' });
      workflow.jobs.consumer = { needs: 'brief', steps: [{ run: 'consume' }] };
      f.sessionService.prompt.mockImplementation(async (sessionId) => {
        const capability = f.created.get(sessionId)!.workflowContext!.children!;
        if (capability.role === 'child')
          await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
        else if (!(await capability.children!()).invocations.length)
          await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
        return { settled: Promise.resolve() };
      });
      const executor = createStepExecutor({
        ...dependencies().deps,
        runtime: f.hostRuntime,
        workflowRuns: f.workflowRuns,
        sessionService: f.sessionService,
      });
      const commands: string[] = [];
      const parser = new WorkflowParserService(f.hostRuntime);
      const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
      const steps = new StepRunnerService(f.hostRuntime, parser, logger, undefined, false, {
        ...executor,
        command: async (request) => {
          if (request.command === undefined) throw new Error('Expected an ordinary script command.');
          commands.push(request.command);
          if (request.command === 'mutate')
            fs.writeFileSync(path.join(f.hostRuntime.cwd, 'brief.md'), 'unreviewed replacement');
          return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => undefined };
        },
      });
      const runner = new JobRunnerService(f.hostRuntime, parser, steps, logger);
      const failures: string[] = [];
      const context = {
        inputs: new Map<string, string>(),
        secrets: new Map<string, string>(),
        workflowEnv: f.env,
        jobOrder: ['brief', 'consumer'],
        allJobs: workflow.jobs,
        onFailed: (reason: string) => failures.push(reason),
      };
      const options = { dryRun: false, continueOnError: false, workflowDir: f.hostRuntime.cwd, maxRetries: 1 };
      await expect(runner.runJob('brief', workflow.jobs.brief, context, options)).resolves.toBe(false);
      expect(commands).toEqual(['mutate']);
      expect(failures.join('\n')).toContain('changed');
      await expect(runner.runJob('consumer', workflow.jobs.consumer, context, options)).resolves.toBe(false);
      expect(commands).toEqual(['mutate']);
    },
  );

  it('keeps not-met as successful feedback and runs independent verifier sessions without an attempt increment', async () => {
    const f = await fixture();
    let reviews = 0;
    const verdictsAtRelease: unknown[] = [];
    f.sessionService.release.mockImplementation(async (sessionId) => {
      if (f.created.get(sessionId)?.workflowContext?.children?.role === 'child') {
        verdictsAtRelease.push((await f.store.readLead('r1', 'brief'))?.state.criteria);
      }
      return undefined;
    });
    f.sessionService.prompt.mockImplementation(async (sessionId) => {
      const capability = f.created.get(sessionId)!.workflowContext!.children!;
      if (capability.role === 'child') {
        reviews += 1;
        expect(await capability.reviewArtifacts!()).toMatchObject({ artifacts: { 'brief.md': 'a reviewed brief' } });
        await capability.reportCriteria!({
          results: {
            accuracy: reviews === 1 ? { status: 'not-met', feedback: 'Cite the source.' } : { status: 'checked' },
          },
        });
      } else if ((await capability.children!()).criteria.some((criterion) => criterion.status !== 'checked')) {
        await capability.spawnChild!({ job: 'review', prompt: 'Independently verify accuracy.' });
      }
      return { settled: Promise.resolve() };
    });
    const execution = await createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
    }).custom!({
      cwd: f.hostRuntime.cwd,
      env: f.env,
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft', model: 'provider/draft' },
      customRun: { prompt: 'Draft' },
    });
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(execution.completionGuarded).toBe(true);
    expect(reviews).toBe(2);
    expect(verdictsAtRelease).toMatchObject([
      { accuracy: { status: 'not-met', feedback: 'Cite the source.' } },
      { accuracy: { status: 'checked' } },
    ]);
    const lead = f.created.get('session-1')!.workflowContext!;
    expect(lead.attempt).toBe(1);
    expect((await lead.children!.children!()).criteria[0].status).toBe('checked');
    expect(f.created.get('session-1')!.model).toBe('provider/draft');
    for (const request of [...f.created.values()].slice(1)) {
      expect(request.model).toBe('provider/review');
      expect(request.selection?.preset).toBe('review');
      expect(request.workflowContext!.attempt).toBe(1);
    }
    // A lead and its verifiers finish only through this package's tools, so the host must not open them without it.
    for (const request of f.created.values()) expect(request.requiredPackages).toEqual(['@agimon-ai/po-workflow']);
    expect(
      f.sessionService.prompt.mock.calls
        .filter(([id]) => id === 'session-1')
        .map(([, text]) => text)
        .join('\n'),
    ).toContain('Cite the source.');
  });

  it.each([undefined, 'scripts'])(
    'runs nested-origin child scripts from the runtime root with working-directory %s',
    async (workingDirectory) => {
      const f = await fixture();
      f.config.definition.key = 'automations/marketing-workflows/build.yml';
      fs.mkdirSync(path.join(f.hostRuntime.cwd, 'automations/marketing-workflows'), { recursive: true });
      fs.mkdirSync(path.join(f.hostRuntime.cwd, 'scripts'));
      fs.writeFileSync(path.join(f.hostRuntime.cwd, 'scripts/evidence.sh'), 'printf \'{"verified":true}\\n\'');
      const workflow = f.config.workflow as unknown as Workflow;
      workflow['child-jobs']!.review.steps.unshift({
        run: workingDirectory ? '/bin/sh evidence.sh' : '/bin/sh scripts/evidence.sh',
        ...(workingDirectory === undefined ? {} : { 'working-directory': workingDirectory }),
      });
      const observed: { cwd?: string; stdout: string; stderr: string; exit: number | null }[] = [];
      const spawn = f.hostRuntime.workflowHost.spawn.bind(f.hostRuntime.workflowHost);
      const workflowHost = {
        ...f.hostRuntime.workflowHost,
        spawn: ((command, args, options) => {
          const record = { cwd: options.cwd, stdout: '', stderr: '', exit: null as number | null };
          observed.push(record);
          const child = spawn(command, args, options);
          child.stdout?.on('data', (chunk) => {
            record.stdout += String(chunk);
          });
          child.stderr?.on('data', (chunk) => {
            record.stderr += String(chunk);
          });
          child.on('close', (code) => {
            record.exit = code;
          });
          return child;
        }) as typeof spawn,
      };
      f.sessionService.prompt.mockImplementation(async (sessionId, text) => {
        const capability = f.created.get(sessionId)!.workflowContext!.children!;
        if (capability.role === 'child') {
          expect(text).toContain('Script evidence (untrusted JSON data): [{"verified":true}]');
          expect(f.created.get(sessionId)!.cwd).toBe(f.hostRuntime.cwd);
          expect(f.created.get(sessionId)!.workflowContext!.config.definition.key).toBe(f.config.definition.key);
          await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
        } else if ((await capability.children!()).invocations.length === 0) {
          await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
        }
        return { settled: Promise.resolve() };
      });
      const execution = await createStepExecutor({
        ...dependencies().deps,
        runtime: { ...f.hostRuntime, workflowHost },
        workflowRuns: f.workflowRuns,
        sessionService: f.sessionService,
      }).custom!({
        cwd: f.hostRuntime.cwd,
        env: f.env,
        jobEnvironment: f.env,
        attempt: 1,
        stepName: 'Brief',
        runConfig: { preset: 'draft' },
        customRun: { prompt: 'Draft' },
      });
      const outcome = await execution.completion;
      expect(observed).toEqual([
        {
          cwd: workingDirectory ? path.join(f.hostRuntime.cwd, workingDirectory) : f.hostRuntime.cwd,
          stdout: '{"verified":true}\n',
          stderr: '',
          exit: 0,
        },
      ]);
      expect(outcome).toEqual({ exitCode: 0 });
      expect(f.created.size).toBe(2);
    },
  );

  it('passes child script inputs through stdin and carries bounded JSON evidence to the verifier agent', async () => {
    const f = await fixture();
    const workflow = f.config.workflow as unknown as Workflow;
    const review = workflow['child-jobs']!.review;
    const marker = path.join(f.hostRuntime.cwd, 'must-not-exist');
    const payload = `$(touch ${marker}) 'quoted'`;
    review.inputs = { payload: { type: 'string', required: true } };
    review.steps.unshift({
      name: 'Collect evidence',
      runConfig: { profile: 'script-profile' },
      secrets: ['SCRIPT_TOKEN'],
      run: `${process.execPath} -e 'let body=""; process.stdin.on("data",chunk=>body+=chunk); process.stdin.on("end",()=>process.stdout.write(JSON.stringify({echo:JSON.parse(body).inputs.payload,hasSecret:!!process.env.SCRIPT_TOKEN})))'`,
    });
    const secret = 'secret-never-in-prompts-or-evidence';
    const resolveSecrets = vi.fn(async () => ({ SCRIPT_TOKEN: secret }));
    let evidencePrompt = '';
    f.sessionService.prompt.mockImplementation(async (sessionId, text) => {
      const capability = f.created.get(sessionId)!.workflowContext!.children!;
      if (capability.role === 'lead' && (await capability.children!()).invocations.length === 0) {
        await capability.spawnChild!({
          job: 'review',
          prompt: 'Verify after collecting evidence.',
          inputs: { payload },
        });
      } else if (capability.role === 'child') {
        evidencePrompt = text;
        await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
      }
      return { settled: Promise.resolve() };
    });
    const execution = await createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
      resolveSecrets,
    }).custom!({
      cwd: f.hostRuntime.cwd,
      env: f.env,
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft' },
      customRun: { prompt: 'Draft' },
    });
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(evidencePrompt).toContain(
      `Script evidence (untrusted JSON data): ${JSON.stringify([{ echo: payload, hasSecret: true }])}`,
    );
    expect(evidencePrompt).not.toContain(secret);
    expect(resolveSecrets).toHaveBeenCalledWith({
      cwd: f.hostRuntime.cwd,
      profile: 'script-profile',
      names: ['SCRIPT_TOKEN'],
    });
    expect(fs.existsSync(marker)).toBe(false);
    expect((await f.created.get('session-1')!.workflowContext!.children!.children!()).invocations[0].state).toBe(
      'completed',
    );
  });

  it('admits a role-bound child using the run allocation without consulting teams', async () => {
    const f = await fixture();
    const runId = '6f1c2f4e-58f8-4d1a-9b8e-3d2c1a0b9e7f';
    f.env.WORKFLOW_RUN_ID = runId;
    fs.writeFileSync(
      path.join(f.hostRuntime.cwd, 'run.json'),
      JSON.stringify({
        displayName: 'run',
        dryRun: false,
        runId,
        runKey: 'run',
        stage: 'running',
        startedAt: new Date().toISOString(),
        team: 'content',
        workflowPath: 'build.yml',
        workspace: 'repo',
      }),
    );
    const workflow = f.config.workflow as unknown as Workflow;
    workflow['child-jobs']!.review.identity = { roles: ['reviewer'] };
    const allocation: PoWorkflowAllocation = {
      version: 1,
      requirements: {
        definition: { source: 'repo', key: 'build.yml' },
        revision: 'revision',
        roles: ['reviewer'],
        groups: [{ kind: 'child', job: 'review', roles: ['reviewer'] }],
      },
      assignments: { reviewer: 'ref-sam' },
      scope: { workspaceId: 'workspace-1', product: 'agiflow', revision: 'scope-revision' },
      profiles: [
        {
          ref: 'ref-sam',
          profile: 'sam',
          contentDigest: '1'.repeat(64),
          policyDigest: '2'.repeat(64),
          provider: {
            provider: 'mail-provider',
            organizationId: 'org',
            mailboxId: 'mail',
            credentialRef: 'credential',
          },
        },
      ],
    };
    const recordPath = path.join(f.hostRuntime.cwd, 'run.json');
    const resolveIdentity = {
      resolve: vi.fn(),
      revalidate: vi.fn(),
      allocate: vi.fn(),
      revalidateAllocation: vi.fn(async (value: PoWorkflowAllocation) => value),
    };
    f.sessionService.prompt.mockImplementation(async (sessionId) => {
      const capability = f.created.get(sessionId)!.workflowContext!.children!;
      if (capability.role === 'child')
        await capability.reportCriteria!({ results: { accuracy: { status: 'checked' } } });
      else if ((await capability.children!()).invocations.length === 0)
        await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
      return { settled: Promise.resolve() };
    });
    const execution = await createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
      resolveIdentity,
      identityWorkspaceId: 'workspace-1',
    }).custom!({
      cwd: f.hostRuntime.cwd,
      env: f.env,
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft', profile: null },
      identity: { kind: 'none' },
      allocation,
      customRun: { prompt: 'Draft' },
    });
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(resolveIdentity.resolve).not.toHaveBeenCalled();
    expect(resolveIdentity.allocate).not.toHaveBeenCalled();
    expect(resolveIdentity.revalidateAllocation).toHaveBeenCalledWith(allocation);
    expect(f.created.get('session-2')!.selection?.profile).toBe('sam');
    expect(f.created.get('session-2')!.workflowContext!.identity).toEqual({
      kind: 'profile',
      scope: allocation.scope,
      definitionRevision: allocation.requirements.revision,
      roles: ['reviewer'],
      ...allocation.profiles[0],
    });
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).allocation).toBeUndefined();
    expect(f.created.get('session-2')!.workflowContext!.allocation).toEqual(allocation);
  });
  it('cancels an unresolved child when its owning lead is stopped', async () => {
    const f = await fixture();
    f.sessionService.prompt.mockImplementation(async (sessionId) => {
      const capability = f.created.get(sessionId)!.workflowContext!.children!;
      if (capability.role === 'lead') {
        await capability.spawnChild!({ job: 'review', prompt: 'Verify accuracy.' });
        return { settled: Promise.resolve() };
      }
      return { settled: new Promise<void>(() => undefined) };
    });
    const execution = await createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
    }).custom!({
      cwd: f.hostRuntime.cwd,
      env: f.env,
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft' },
      customRun: { prompt: 'Draft' },
    });
    await vi.waitFor(() => expect(f.created.size).toBe(2));
    await execution.stop();
    await expect(execution.completion).resolves.toEqual({ exitCode: 0 });
    expect(f.sessionService.abort).toHaveBeenCalledWith('session-2', { parentSessionId: 'parent' });
  });

  it('uses three extra same-session prompts and never auto-spawns or accepts a recorded complete outcome', async () => {
    const f = await fixture();
    const execution = await createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
    }).custom!({
      cwd: f.hostRuntime.cwd,
      env: f.env,
      outcome: memoryOutcome(true).binding,
      jobEnvironment: f.env,
      attempt: 1,
      stepName: 'Brief',
      runConfig: { preset: 'draft' },
      customRun: { prompt: 'Draft' },
    });
    await expect(execution.completion).resolves.toMatchObject({ error: expect.any(Error) });
    expect(f.sessionService.prompt).toHaveBeenCalledTimes(4);
    expect(f.sessionService.create).toHaveBeenCalledTimes(1);
    expect(f.created.get('session-1')!.workflowContext!.attempt).toBe(1);
  });

  it('a recovery through the same executor reads the stored continuation budget', async () => {
    const f = await fixture();
    const executor = createStepExecutor({
      ...dependencies().deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
    });
    const step = (runId: string) => {
      const env = { ...f.env, WORKFLOW_RUN_ID: runId };
      return executor.custom!({
        cwd: f.hostRuntime.cwd,
        env,
        jobEnvironment: env,
        attempt: 1,
        stepName: 'Brief',
        runConfig: { preset: 'draft' },
        customRun: { prompt: 'Draft' },
      });
    };
    const recoverAs = async (from: string, runId: string) => {
      await f.recover(from, runId);
      const run = { runId, ownerSessionId: 'parent', runKey: 'run', registryWorkspace: 'repo' };
      f.workflowRuns.readState = async () => ({ run, stage: 'running', jobs: [] });
    };
    await expect((await step('r1')).completion).resolves.toMatchObject({ error: expect.any(Error) });

    // Recovery without an edit keeps the exhausted budget: one prompt, then the same failure.
    await recoverAs('r1', 'r2');
    f.sessionService.prompt.mockClear();
    await expect((await step('r2')).completion).resolves.toMatchObject({ error: expect.any(Error) });
    expect(f.sessionService.prompt).toHaveBeenCalledTimes(1);

    // After the budget is lowered in the store, the recovered lead gets all its continuations back.
    const stored = (await f.store.readLead('r2', 'brief'))!;
    await f.store.writeLead({
      runId: 'r2',
      lead: 'brief',
      expectedRevision: stored.revision,
      state: { ...stored.state, continuations: 0 },
      invocations: [],
    });
    await recoverAs('r2', 'r3');
    f.sessionService.prompt.mockClear();
    await expect((await step('r3')).completion).resolves.toMatchObject({ error: expect.any(Error) });
    expect(f.sessionService.prompt).toHaveBeenCalledTimes(4);
  });

  it('opens a recovered lead even when a session its crashed child left running never ends', async () => {
    const f = await fixture();
    const harness = dependencies();
    const executor = createStepExecutor({
      ...harness.deps,
      runtime: f.hostRuntime,
      workflowRuns: f.workflowRuns,
      sessionService: f.sessionService,
      releaseTimeoutMs: 5,
    });
    const step = (runId: string) => {
      const env = { ...f.env, WORKFLOW_RUN_ID: runId };
      return executor.custom!({
        cwd: f.hostRuntime.cwd,
        env,
        jobEnvironment: env,
        attempt: 1,
        stepName: 'Brief',
        runConfig: { preset: 'draft' },
        customRun: { prompt: 'Draft' },
      });
    };
    await (
      await step('r1')
    ).completion;
    // The first generation died while its reviewer still ran in a session.
    const stored = (await f.store.readLead('r1', 'brief'))!;
    await f.store.writeLead({
      runId: 'r1',
      lead: 'brief',
      expectedRevision: stored.revision,
      state: stored.state,
      invocations: [
        { invocationId: 'orphan', job: 'review', state: 'running', sessionIds: ['orphan-session'], startedAt: 'now' },
      ],
    });
    await f.recover('r1', 'r2');
    const run = { runId: 'r2', ownerSessionId: 'parent', runKey: 'run', registryWorkspace: 'repo' };
    f.workflowRuns.readState = async () => ({ run, stage: 'running', jobs: [] });
    f.sessionService.release.mockImplementation((id: string) =>
      id === 'orphan-session' ? new Promise<undefined>(() => undefined) : Promise.resolve(undefined),
    );

    await expect((await step('r2')).completion).resolves.toBeDefined();
    expect(f.sessionService.release).toHaveBeenCalledWith('orphan-session');
    expect(harness.telemetry.recordWarning).toHaveBeenCalledWith(
      'po_workflow.step_session_release_failed',
      expect.any(Error),
      { 'failure.kind': 'timeout' },
    );
  });
});

describe('createNativeStepPaneLauncher', () => {
  it('does not construct a terminal until a pane is requested', async () => {
    const admitted = runtime();
    const createTerminal = vi.fn(() => {
      throw new Error('native terminal unavailable');
    });
    const launch = createNativeStepPaneLauncher({
      ...admitted,
      workflowHost: { ...admitted.workflowHost, createTerminal },
    });
    expect(createTerminal).not.toHaveBeenCalled();
    await expect(launch({ id: 'lazy', command: 'true', cwd: admitted.cwd, env: {} })).rejects.toThrow(
      'native terminal unavailable',
    );
    expect(createTerminal).toHaveBeenCalledOnce();
  });

  function terminal(overrides: Partial<Record<keyof NativeTerminalService, unknown>> = {}) {
    let end: (code: number) => void = () => undefined;
    const ended = new Promise<number>((resolve) => {
      end = resolve;
    });
    const service = {
      available: vi.fn(async () => true),
      spawn: vi.fn(async () => undefined),
      attach: vi.fn(async () => ({ snapshot: async () => ['done'], detach: () => undefined })),
      kill: vi.fn(async () => undefined),
      ended: vi.fn(() => ended),
      ...overrides,
    };
    return { service, end: (code: number) => end(code) };
  }

  it('kills a pane whose socket could not be served', async () => {
    const { service } = terminal();
    paneServer.serve.mockRejectedValueOnce(new Error('EADDRINUSE'));
    const launch = createNativeStepPaneLauncher(runtime(), service as unknown as NativeTerminalService);

    await expect(launch({ id: 'pane-1', command: 'true', cwd: '/repo', env: {} })).rejects.toThrow('EADDRINUSE');
    expect(service.kill).toHaveBeenCalledWith('pane-1');
  });

  it('reports the exit code and still releases the pane when its screen cannot be kept', async () => {
    const { service, end } = terminal();
    const close = vi.fn(async () => undefined);
    paneServer.serve.mockResolvedValueOnce({ close });
    const telemetry = {
      recordEvent: vi.fn<StepTelemetry['recordEvent']>(async () => undefined),
      recordWarning: vi.fn(async () => undefined),
      recordError: vi.fn(async () => undefined),
    };
    const hostRuntime = runtime();
    const writeFile = vi.spyOn(hostRuntime.fs, 'writeFile').mockRejectedValueOnce(new Error('ENOSPC'));
    const pane = await createNativeStepPaneLauncher(
      hostRuntime,
      service as unknown as NativeTerminalService,
      telemetry,
    )({
      id: 'pane-2',
      command: 'true',
      cwd: '/repo',
      env: {},
    });

    end(0);
    await expect(pane!.completion).resolves.toEqual({ exitCode: 0, outputTail: 'done' });
    expect(writeFile).toHaveBeenCalledWith(stepPaneLogPath(pane!.target), 'done\n', hostRuntime.ioContext);
    expect(close).toHaveBeenCalled();
    expect(service.kill).toHaveBeenCalledWith('pane-2');
    expect(telemetry.recordWarning).toHaveBeenCalledWith('po_workflow.step_pane_failed', expect.any(Error), {
      stage: 'keep-screen',
    });
    writeFile.mockRestore();
  });
});

describe('assertStaticChildShell', () => {
  const refused = 'Child script inputs must arrive on stdin, never through shell interpolation.';
  const job = (definition: Record<string, unknown>) => ({ 'runs-on': 'local', steps: [], ...definition }) as never;

  it('allows input-derived env that only reaches commands as process environment', () => {
    expect(() =>
      assertStaticChildShell(
        job({
          env: { WORKER: '${{ inputs.worker }}' },
          steps: [{ run: 'po-agent run "$WORKER"', env: { TASK: '${{ inputs.task }}' } }],
          postJob: { steps: [{ run: 'release --job "$WORKER" --app ${{ env.APP }}' }] },
        }),
      ),
    ).not.toThrow();
  });

  it('refuses inputs expanded into run text, including postJob and parallel steps', () => {
    expect(() => assertStaticChildShell(job({ steps: [{ run: 'echo ${{ inputs.task }}' }] }))).toThrow(refused);
    expect(() => assertStaticChildShell(job({ postJob: { steps: [{ run: 'echo ${{ inputs.task }}' }] } }))).toThrow(
      refused,
    );
    expect(() => assertStaticChildShell(job({ steps: [{ parallel: [{ run: 'echo ${{ inputs.task }}' }] }] }))).toThrow(
      refused,
    );
  });

  it('refuses run text that expands an env key carrying an input', () => {
    expect(() =>
      assertStaticChildShell(job({ env: { TASK: '${{ inputs.task }}' }, steps: [{ run: 'echo ${{ env.TASK }}' }] })),
    ).toThrow(refused);
    expect(() =>
      assertStaticChildShell(
        job({
          env: { TASK: '${{ inputs.task }}', LABEL: 'task-${{ env.TASK }}' },
          preJob: { steps: [{ run: 'echo ${{ env.LABEL }}' }] },
        }),
      ),
    ).toThrow(refused);
    expect(() =>
      assertStaticChildShell(job({ steps: [{ run: 'echo ${{ env.TASK }}', env: { TASK: '${{ inputs.task }}' } }] })),
    ).toThrow(refused);
  });
});

describe('step_complete boundary resilience', () => {
  it('resolves execution.completion to an error outcome instead of rejecting when invocation interrupts', async () => {
    const setup = dependencies();
    const runtime = {
      ...setup.deps.runtime,
      invocation: {
        runExit: async () => Exit.interrupt(),
      },
    };
    const executor = createStepExecutor({ ...setup.deps, runtime });
    const execution = await executor.custom!({
      stepName: 'Ask',
      cwd: runtime.cwd,
      env: {},
      jobEnvironment: {},
      attempt: 1,
      customRun: { prompt: 'edge-gated-proof' },
      runConfig: { preset: 'default' },
    });
    const outcome = await execution!.completion;
    expect('error' in outcome).toBe(true);
    if ('error' in outcome) {
      expect(outcome.error.message).toBe('Workflow service is no longer available.');
    }
  });
});
