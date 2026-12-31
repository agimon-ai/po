import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
/**
 * E2E tests for host step executors
 *
 * Covers `customRun` and `runConfig`: a host executor running steps in-process,
 * the fallback to a shell command without one, and the engine keeping timeout,
 * interruption and artifact checks for executed steps.
 */
/// <reference types="node" />
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Schema as S } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { WorkflowInterruptedError } from '../../../src/dataTypes/workflowInterruptedErrors';
import { StepSchema, WorkflowSchema } from '../../../src/schemas/workflowEngine';
import type { Step, Workflow } from '../../../src/schemas/workflowEngine';
import { RunDirectoryService } from '../../../src/services/RunDirectoryService';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import type {
  CommandStepRequest,
  CustomStepRequest,
  InterpolationContext,
  StepExecution,
  StepExecutionOutcome,
  StepExecutor,
  StepRunOptions,
} from '../../../src/services/workflowEngine/type';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { summarizeWorkflowProgress } from '../../../src/services/WorkflowProgressService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const TIMEOUT_STEP_MINUTES = 0.001;
const SESSION_REF = { kind: 'session', id: 'session-1', label: 'Diagnose' };

function createLogger() {
  const lines: string[] = [];
  return {
    logger: {
      info: (message: string) => lines.push(message),
      error: (message: string) => lines.push(message),
      warn: (message: string) => lines.push(message),
    },
    lines,
  };
}

function context(env: Record<string, string> = {}): InterpolationContext {
  return { inputs: new Map([['issue', 'login fails']]), matrix: {}, secrets: new Map(), env };
}

function options(overrides: Partial<StepRunOptions> = {}): StepRunOptions {
  return { dryRun: false, continueOnError: false, workflowDir: tmpdir(), ...overrides };
}

/** An execution that settles with `outcome` now, or only once stopped. */
function execution(outcome?: StepExecutionOutcome): StepExecution & { stopped: () => boolean } {
  let settle: (value: StepExecutionOutcome) => void = () => {};
  let stopped = false;
  const completion = new Promise<StepExecutionOutcome>((resolveCompletion) => {
    settle = resolveCompletion;
  });
  if (outcome) settle(outcome);
  return {
    ref: SESSION_REF,
    completion,
    stopped: () => stopped,
    stop: async () => {
      stopped = true;
      settle({ exitCode: 143 });
    },
  };
}

function runner(executor?: StepExecutor) {
  const { logger, lines } = createLogger();
  const service = new StepRunnerService(
    createRuntime(),
    new WorkflowParserService(createRuntime()),
    logger,
    new RunDirectoryService(createRuntime()),
    false,
    executor,
  );
  return { service, lines };
}

const customStep: Step = {
  name: 'Diagnose',
  runConfig: { preset: 'dev', domains: ['engineering', 'review'] },
  customRun: { prompt: 'Diagnose ${{ inputs.issue }} in ${{ runConfig.preset }}' },
};

describe('customRun subagent choices and environment isolation', () => {
  it('passes each attempt span to the trusted executor request, not its environment', async () => {
    const requests: CustomStepRequest[] = [];
    const spans: unknown[] = [];
    const runtime = createRuntime();
    const service = new StepRunnerService(
      runtime,
      new WorkflowParserService(runtime),
      {
        ...createLogger().logger,
        runInSpan: async (name, attributes, work) => {
          spans.push({ name, attributes });
          return work({ traceparent: 'trusted-attempt-parent' });
        },
      },
      undefined,
      false,
      {
        custom: async (request) => {
          requests.push(request);
          return execution({ exitCode: 0 });
        },
      },
    );
    await expect(service.runStep(customStep, context({ PRIVATE: 'SECRET_SENTINEL' }), options())).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.traceparent).toBe('trusted-attempt-parent');
    expect(requests[0]?.env).not.toHaveProperty('traceparent');
    expect(JSON.stringify(spans)).not.toContain('SECRET_SENTINEL');
    expect(spans).toEqual([expect.objectContaining({ name: 'workflow.step.attempt' })]);
  });

  const choices = {
    default: { model: 'ignored', thinking: 'ignored', subagentModel: 'default-child', subagentThinking: 'medium' },
    selected: {
      model: 'ignored',
      thinking: 'ignored',
      subagentModel: 'selected-child',
      subagentThinking: 'high',
      native: { subagentModel: 'ignored-command-child', subagentThinking: 'off' },
    },
  };
  const step: Step = {
    runConfig: { model: 'step-model', thinking: 'low', subagentModel: 'step-child' },
    customRun: {
      native: {
        prompt: '${{ runConfig.model }} ${{ runConfig.subagentModel }} ${{ runConfig.subagentThinking }}',
        runConfig: { model: 'entry-model', thinking: 'off', subagentModel: 'entry-child', entryOnly: 'yes' },
      },
    },
    run: 'echo "CONFIG=$WORKFLOW_RUN_CONFIG"; echo ${{ runConfig.model }} ${{ runConfig.subagentModel }} ${{ runConfig.subagentThinking }}',
  };

  it.each([undefined, 'selected'])('overlays only child preferences on hosted execution (%s)', async (choice) => {
    const requests: CustomStepRequest[] = [];
    const { service } = runner({
      custom: async (request) => {
        requests.push(request);
        return execution({ exitCode: 0 });
      },
    });
    service.useCommandTemplates({ choices, choice });
    await expect(service.runStep(step, context(), options({ runner: 'native' }))).resolves.toBe(true);
    const child = choice ? 'selected-child' : 'default-child';
    const thinking = choice ? 'high' : 'medium';
    expect(requests[0]?.runConfig).toEqual({
      model: 'entry-model',
      thinking: 'off',
      subagentModel: child,
      subagentThinking: thinking,
      entryOnly: 'yes',
    });
    expect(requests[0]?.customRun.prompt).toBe(`entry-model ${child} ${thinking}`);
    expect(JSON.parse(requests[0]?.env.WORKFLOW_RUN_CONFIG ?? 'null')).toEqual(requests[0]?.runConfig);
  });

  it.each([false, true])(
    'keeps fallback settings without copying custom entry settings (declines=%s)',
    async (declines) => {
      const requests: CommandStepRequest[] = [];
      const { service, lines } = runner(
        declines
          ? {
              command: async (request) => {
                requests.push(request);
                return undefined;
              },
            }
          : undefined,
      );
      service.useCommandTemplates({ choices, choice: 'selected' });
      await expect(
        service.runStep(step, context({ WORKFLOW_RUN_CONFIG: '{"stale":"yes"}' }), options({ runner: 'native' })),
      ).resolves.toBe(true);
      const expected = {
        model: 'step-model',
        thinking: 'low',
        subagentModel: 'selected-child',
        subagentThinking: 'high',
      };
      expect(lines).toContain('step-model selected-child high');
      const serialized = lines.find((line) => line.startsWith('CONFIG='));
      expect(JSON.parse(serialized?.slice('CONFIG='.length) ?? 'null')).toEqual(expected);
      if (declines) {
        expect(requests[0]?.runConfig).toEqual(expected);
        expect(JSON.parse(requests[0]?.env.WORKFLOW_RUN_CONFIG ?? 'null')).toEqual(expected);
      }
    },
  );

  it('clears inherited preferences for unconfigured hosted and shell steps after configured steps', async () => {
    const stale = JSON.stringify({ subagentModel: 'stale', subagentThinking: 'high' });
    vi.stubEnv('WORKFLOW_RUN_CONFIG', stale);
    try {
      const requests: CustomStepRequest[] = [];
      const { service, lines } = runner({
        custom: async (request) => {
          requests.push(request);
          return execution({ exitCode: 0 });
        },
      });
      const inherited = context({ WORKFLOW_RUN_CONFIG: stale });
      await service.runStep(
        { customRun: { prompt: 'configured' }, runConfig: { subagentModel: 'first' } },
        inherited,
        options(),
      );
      await service.runStep(
        { customRun: { prompt: 'unconfigured' }, env: { WORKFLOW_RUN_CONFIG: stale } },
        inherited,
        options(),
      );
      await service.runStep(
        { run: 'echo "RESET=$WORKFLOW_RUN_CONFIG"', env: { WORKFLOW_RUN_CONFIG: stale } },
        inherited,
        options(),
      );
      expect(JSON.parse(requests[0]?.env.WORKFLOW_RUN_CONFIG ?? 'null')).toEqual({ subagentModel: 'first' });
      expect(requests[1]?.runConfig).toBeUndefined();
      expect(requests[1]?.env.WORKFLOW_RUN_CONFIG).toBe('{}');
      expect(lines).toContain('RESET={}');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('StepSchema', () => {
  it('accepts customRun with runConfig and artifacts', () => {
    const parsed = S.decodeUnknownResult(StepSchema)({
      customRun: { prompt: 'go' },
      runConfig: { preset: 'dev', domains: ['a'] },
      artifacts: ['diagnosis.md'],
    });
    expect(parsed._tag === 'Success').toBe(true);
  });

  it('accepts a customRun keyed by runner, each with its own prompt and settings', () => {
    const parsed = S.decodeUnknownResult(StepSchema)({
      runConfig: { preset: 'dev' },
      customRun: {
        'pi-codex': { prompt: 'go', runConfig: { model: 'openai-codex/gpt-6-sol' } },
        'pi-claude': { prompt: 'go', systemPrompt: 'be brief', runConfig: { model: 'claude-bridge/claude-opus-5-5' } },
      },
    });
    expect(parsed._tag === 'Success').toBe(true);
    expect(S.decodeUnknownResult(StepSchema)({ customRun: { 'pi-codex': { runConfig: {} } } })._tag === 'Success').toBe(
      false,
    );
  });

  it('still rejects artifacts on a plain run step', () => {
    expect(S.decodeUnknownResult(StepSchema)({ run: 'echo', artifacts: ['a.md'] })._tag === 'Success').toBe(false);
  });
});

describe('named custom runners', () => {
  const workflow = S.decodeUnknownSync(WorkflowSchema)({
    runner: 'runA',
    runners: {
      runA: { runConfig: { model: 'openai-codex/gpt-6-luna', thinking: 'low' } },
      runB: { runConfig: { model: 'openai-codex/gpt-6-luna', thinking: 'high' } },
    },
    jobs: {
      plan: {
        preJob: { steps: [{ name: 'Warm up', customRun: { prompt: 'warm' } }] },
        steps: [
          { name: 'Plan', runConfig: { preset: 'dev', thinking: 'off' }, customRun: { prompt: 'plan' } },
          { name: 'Shell', run: 'echo hi' },
        ],
      },
    },
  }) as Workflow;

  it('lays the selected runner over every customRun step, hooks included', () => {
    const selected = new WorkflowParserService(createRuntime()).selectRunner(workflow, 'runB');
    const plan = selected.jobs.plan;

    expect(plan?.steps[0]?.runConfig).toEqual({
      preset: 'dev',
      model: 'openai-codex/gpt-6-luna',
      thinking: 'high',
    });
    expect(plan?.preJob?.steps?.[0]?.runConfig).toEqual({ model: 'openai-codex/gpt-6-luna', thinking: 'high' });
    expect(plan?.steps[1]?.runConfig).toBeUndefined();
    expect(selected.runners).toEqual(workflow.runners);
  });

  it('leaves the workflow alone for a runner it does not declare', () => {
    const parser = new WorkflowParserService(createRuntime());
    expect(parser.selectRunner(workflow, 'terminal')).toBe(workflow);
    expect(parser.selectRunner(workflow, undefined)).toBe(workflow);
  });
});

describe('WorkflowParserService runConfig interpolation', () => {
  it('reads scalars and joins lists with commas', () => {
    const parser = new WorkflowParserService(createRuntime());
    const interpolated = parser.interpolate('--preset ${{ runConfig.preset }} --domains ${{ runConfig.domains }}', {
      ...context(),
      runConfig: { preset: 'dev', domains: ['a', 'b'] },
    });
    expect(interpolated).toBe('--preset dev --domains a,b');
  });
});

describe('StepRunnerService with a host step executor', () => {
  it('runs customRun through the executor with an interpolated prompt', async () => {
    let request: CustomStepRequest | undefined;
    const executor: StepExecutor = {
      custom: async (received) => {
        request = received;
        return execution({ exitCode: 0 });
      },
    };
    const onExecutionStarted = vi.fn();
    const { service } = runner(executor);

    await expect(service.runStep(customStep, context(), options({ onExecutionStarted }))).resolves.toBe(true);

    expect(request?.customRun.prompt).toBe('Diagnose login fails in dev');
    expect(request?.runConfig).toEqual({ preset: 'dev', domains: ['engineering', 'review'] });
    expect(JSON.parse(request?.env.WORKFLOW_RUN_CONFIG ?? '{}')).toEqual(customStep.runConfig);
    expect(request?.env.WORKFLOW_STATUS_FILE).toBeUndefined();
    expect(onExecutionStarted).toHaveBeenCalledWith(SESSION_REF);
  });

  it('runs the command mapped to the selected runner instead of customRun', async () => {
    const custom = vi.fn(async () => execution({ exitCode: 0 }));
    const command = vi.fn(async () => execution({ exitCode: 0 }));
    const { service } = runner({ custom, command });
    const step: Step = { ...customStep, interactiveRun: { terminal: 'po --auto-stop' } };

    await expect(service.runStep(step, context(), options({ runner: 'terminal' }))).resolves.toBe(true);

    expect(custom).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ interactive: true }));
  });

  it('keeps customRun for a runner the step maps no command to', async () => {
    const custom = vi.fn(async () => execution({ exitCode: 0 }));
    const command = vi.fn(async () => execution({ exitCode: 0 }));
    const { service } = runner({ custom, command });
    const step: Step = { ...customStep, interactiveRun: { terminal: 'po --auto-stop' } };

    await expect(service.runStep(step, context(), options({ runner: 'runA' }))).resolves.toBe(true);

    expect(custom).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
  });

  describe('with a customRun keyed by runner', () => {
    const mappedStep: Step = {
      name: 'Develop',
      runConfig: { preset: 'dev', domains: ['development'], thinking: 'medium' },
      customRun: {
        'pi-codex': {
          runConfig: { model: 'openai-codex/gpt-6-sol' },
          prompt: 'Develop ${{ inputs.issue }} on ${{ runConfig.model }}',
        },
        'pi-claude': {
          runConfig: { model: 'claude-bridge/claude-opus-5-5', thinking: 'low' },
          systemPrompt: 'Stay on ${{ inputs.issue }}',
          prompt: 'Develop on ${{ runConfig.model }}',
        },
      },
      interactiveRun: { codex: './pi.sh', claude: './claude.sh' },
    };

    async function requestFor(selected: string | undefined): Promise<CustomStepRequest | undefined> {
      let request: CustomStepRequest | undefined;
      const { service } = runner({
        custom: async (received) => {
          request = received;
          return execution({ exitCode: 0 });
        },
      });
      await service.runStep(mappedStep, context(), options(selected === undefined ? {} : { runner: selected }));
      return request;
    }

    it("runs the runner's own entry with its settings laid over the step's", async () => {
      const request = await requestFor('pi-claude');

      expect(request?.customRun).toEqual({
        prompt: 'Develop on claude-bridge/claude-opus-5-5',
        systemPrompt: 'Stay on login fails',
      });
      expect(request?.runConfig).toEqual({
        preset: 'dev',
        domains: ['development'],
        thinking: 'low',
        model: 'claude-bridge/claude-opus-5-5',
      });
      expect(JSON.parse(request?.env.WORKFLOW_RUN_CONFIG ?? '{}')).toEqual(request?.runConfig);
    });

    it('runs the first entry when no runner is named', async () => {
      const request = await requestFor(undefined);

      expect(request?.customRun).toEqual({ prompt: 'Develop login fails on openai-codex/gpt-6-sol' });
      expect(request?.runConfig?.model).toBe('openai-codex/gpt-6-sol');
    });

    it('runs a runner named by both customRun and a command in-process, and in a terminal without an executor', async () => {
      const namedStep: Step = {
        ...mappedStep,
        interactiveRun: { codex: 'echo codex', 'pi-codex': 'echo terminal fallback' },
      };
      const custom = vi.fn(async () => execution({ exitCode: 0 }));
      const command = vi.fn(async () => execution({ exitCode: 0 }));

      await runner({ custom, command }).service.runStep(namedStep, context(), options({ runner: 'pi-codex' }));
      expect(custom).toHaveBeenCalledOnce();
      expect(command).not.toHaveBeenCalled();

      const withoutExecutor = runner();
      await expect(
        withoutExecutor.service.runStep(
          { ...namedStep, interactiveRun: undefined, run: { 'pi-codex': 'echo terminal fallback' } },
          context(),
          options({ runner: 'pi-codex' }),
        ),
      ).resolves.toBe(true);
      expect(withoutExecutor.lines).toContain('terminal fallback');
    });

    it('leaves a runner with its own command to that command', async () => {
      const command = vi.fn(async () => execution({ exitCode: 0 }));
      const custom = vi.fn(async () => execution({ exitCode: 0 }));
      const { service } = runner({ custom, command });

      await expect(service.runStep(mappedStep, context(), options({ runner: 'codex' }))).resolves.toBe(true);
      expect(custom).not.toHaveBeenCalled();
      expect(command).toHaveBeenCalledOnce();
    });
  });

  it('fails the step when the executor reports an error, with that error as its reason', async () => {
    const { service, lines } = runner({ custom: async () => execution({ error: new Error('harness fault') }) });
    const onFailure = vi.fn();

    await expect(service.runStep(customStep, context(), options({ onFailure }))).resolves.toBe(false);
    expect(lines.some((line) => line.includes('harness fault'))).toBe(true);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('step "Diagnose" failed: harness fault');
  });

  it.each(['failure', 'empty-failure', 'undecided', 'restart'] as const)(
    'keeps required-decision precedence for %s',
    async (scenario) => {
      const runDir = mkdtempSync(join(tmpdir(), 'workflow-executor-decision-'));
      // A tracked run admits the attempt; the bound session is what makes an outcome required.
      const registryRuntime = createTestWorkflowRuntime({
        cwd: runDir,
        homeDirectory: runDir,
        temporaryDirectory: runDir,
        baseEnvironment: {},
      });
      const registry = new WorkflowRegistryService(registryRuntime, join(runDir, 'registry'));
      const handle = await registry.createRun({
        displayName: `decision-${scenario}`,
        dryRun: false,
        workflowPath: join(runDir, 'workflow.yml'),
        pid: process.pid,
      });
      const { service } = runner({
        command: async (request) => {
          await request.outcome?.bind('session-1');
          return execution(
            scenario === 'undecided'
              ? { exitCode: 0 }
              : { error: new Error(scenario === 'empty-failure' ? '' : 'harness fault') },
          );
        },
      });
      service.useCommandTemplates({ commands: { fake: { run: 'fake {{ prompt | shell }}', inProcess: true } } });
      const onFailure = vi.fn();
      const onDecision = vi.fn();
      try {
        const result = await service.runStep(
          {
            name: 'Diagnose',
            prompt: 'Diagnose',
            interactiveRun: [{ command: 'fake' }],
            ...(scenario === 'restart' ? { 'restart-from': 'Plan' } : {}),
          },
          context({
            WORKFLOW_RUN_DIR: runDir,
            WORKFLOW_JOB_NAME: 'work',
            WORKFLOW_DECISION_INSTRUCTIONS: 'Decide',
            WORKFLOW_RESTART_TARGETS: 'Plan',
          }),
          options({ onFailure, onDecision, run: { registry, handle } }),
        );
        if (scenario === 'restart') {
          expect(result).toBe(true);
          expect(onDecision).toHaveBeenCalledWith(
            expect.objectContaining({
              decision: 'fix',
              restartFrom: 'Plan',
              reason: expect.stringContaining('harness fault'),
            }),
          );
          expect(onFailure).not.toHaveBeenCalled();
        } else if (scenario === 'empty-failure') {
          expect(result).toBe(false);
          expect(onFailure).toHaveBeenCalledOnce();
          expect(onFailure.mock.calls[0]![0]).not.toContain('without a workflow outcome');
        } else {
          expect(result).toBe(false);
          expect(onFailure).toHaveBeenCalledExactlyOnceWith(
            scenario === 'undecided'
              ? 'step "Diagnose" ended without a workflow outcome (workflow.complete, workflow.fix or workflow.fail)'
              : 'step "Diagnose" failed: harness fault',
          );
        }
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    },
  );

  it('reports no failure for a step that succeeds', async () => {
    const { service } = runner({ custom: async () => execution({ exitCode: 0 }) });
    const onFailure = vi.fn();

    await expect(service.runStep(customStep, context(), options({ onFailure }))).resolves.toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('fails a customRun-only step when no executor exists', async () => {
    const { service, lines } = runner();

    await expect(service.runStep(customStep, context(), options())).resolves.toBe(false);
    expect(lines.some((line) => line.includes('customRun needs a host step executor'))).toBe(true);
  });

  it('falls back to the command without an executor', async () => {
    const { service, lines } = runner();
    const step: Step = { ...customStep, run: 'echo fallback ${{ runConfig.domains }}' };

    await expect(service.runStep(step, context(), options())).resolves.toBe(true);
    expect(lines).toContain('fallback engineering,review');
  });

  it('falls back to the mapped command for a custom runner without an executor', async () => {
    const { service, lines } = runner();
    const step: Step = { ...customStep, run: { terminal: 'echo terminal fallback' } };

    await expect(service.runStep(step, context(), options({ runner: 'runA' }))).resolves.toBe(true);
    expect(lines).toContain('terminal fallback');
  });

  it('preserves engine identity and job environment across step overrides and retry attempts', async () => {
    const requests: CustomStepRequest[] = [];
    const { service } = runner({
      custom: async (request) => {
        requests.push(request);
        return requests.length === 1 ? execution() : execution({ exitCode: 0 });
      },
    });
    await expect(
      service.runStep(
        {
          ...customStep,
          env: { COLOR: 'jade', WORKFLOW_RUN_ID: 'sibling', WORKFLOW_JOB_NAME: 'other-job' },
          'timeout-minutes': TIMEOUT_STEP_MINUTES,
          'timeout-retries': 1,
        },
        context({ WORKFLOW_RUN_ID: 'actual-run', WORKFLOW_JOB_NAME: 'build', COLOR: 'rose' }),
        options(),
      ),
    ).resolves.toBe(true);
    expect(requests.map(({ attempt }) => attempt)).toEqual([1, 2]);
    for (const request of requests) {
      expect(request.jobEnvironment).toMatchObject({
        COLOR: 'rose',
        WORKFLOW_RUN_ID: 'actual-run',
        WORKFLOW_JOB_NAME: 'build',
      });
      expect(request.env).toMatchObject({ COLOR: 'jade', WORKFLOW_RUN_ID: 'actual-run', WORKFLOW_JOB_NAME: 'build' });
    }
  });

  it('stops a timed-out execution and fails the step', async () => {
    const pending = execution();
    const { service, lines } = runner({ custom: async () => pending });
    const step: Step = { ...customStep, 'timeout-minutes': TIMEOUT_STEP_MINUTES, 'timeout-retries': 0 };

    const onFailure = vi.fn();

    await expect(service.runStep(step, context(), options({ onFailure }))).resolves.toBe(false);
    expect(pending.stopped()).toBe(true);
    expect(lines.some((line) => line.includes('step timed out after'))).toBe(true);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('step timed out after'));
  });

  it('interrupts the workflow when the active execution is stopped', async () => {
    const pending = execution();
    const { service } = runner({ custom: async () => pending });

    const result = service.runStep(customStep, context(), options());
    setTimeout(() => service.stopActiveStep('SIGTERM'), 20);

    await expect(result).rejects.toBeInstanceOf(WorkflowInterruptedError);
    expect(pending.stopped()).toBe(true);
  });

  it('reports a failed start as a spawn error', async () => {
    const { service, lines } = runner({
      custom: async () => {
        throw new Error('session unavailable');
      },
    });

    const onFailure = vi.fn();

    await expect(service.runStep(customStep, context(), options({ onFailure }))).resolves.toBe(false);
    expect(lines.some((line) => line.includes('unable to start step'))).toBe(true);
    // The executor's own message says why, where an OS error would carry a code.
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('session unavailable'));
  });

  it('routes run commands through the command executor', async () => {
    const command = vi.fn(async () => execution({ exitCode: 0 }));
    const { service } = runner({ command });

    await expect(service.runStep({ name: 'Install', run: 'pnpm install' }, context(), options())).resolves.toBe(true);
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ command: 'pnpm install', interactive: false }));
  });

  it('spawns the command itself when the command executor declines', async () => {
    const command = vi.fn(async () => undefined);
    const { service, lines } = runner({ command });

    await expect(service.runStep({ name: 'Echo', run: 'echo spawned-locally' }, context(), options())).resolves.toBe(
      true,
    );
    expect(command).toHaveBeenCalledTimes(1);
    expect(lines).toContain('spawned-locally');
  });

  it('fails a customRun step that leaves its declared artifacts untouched', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'workflow-step-executor-'));
    try {
      const step: Step = { ...customStep, artifacts: ['diagnosis.md'] };
      const untouched = runner({ custom: async () => execution({ exitCode: 0 }) });
      await expect(untouched.service.runStep(step, context({ WORKFLOW_RUN_DIR: runDir }), options())).resolves.toBe(
        false,
      );
      expect(untouched.lines.some((line) => line.includes('diagnosis.md (missing)'))).toBe(true);

      const writing = runner({
        custom: async () => {
          writeFileSync(join(runDir, 'diagnosis.md'), 'root cause', 'utf-8');
          return execution({ exitCode: 0 });
        },
      });
      await expect(writing.service.runStep(step, context({ WORKFLOW_RUN_DIR: runDir }), options())).resolves.toBe(true);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe('summarizeWorkflowProgress', () => {
  it('keeps the execution ref on a step after it finishes', () => {
    const [job] = summarizeWorkflowProgress([
      { at: '1', type: 'step', status: 'running', job: 'diagnose', step: 'Diagnose' },
      { at: '2', type: 'step', status: 'running', job: 'diagnose', step: 'Diagnose', ref: SESSION_REF },
      { at: '3', type: 'step', status: 'completed', job: 'diagnose', step: 'Diagnose' },
    ]);
    expect(job?.steps).toEqual([{ name: 'Diagnose', status: 'completed', ref: SESSION_REF }]);
  });
});

describe('host-shell step conditions', () => {
  it.each(['exit 1', 'test "$WORKFLOW_OUTCOME" = success'])('skips an agent when %s is false', async (predicate) => {
    const custom = vi.fn(async () => execution({ exitCode: 0 }));
    const { service, lines } = runner({ custom });
    await expect(
      service.runStep({ ...customStep, if: predicate }, context({ WORKFLOW_OUTCOME: 'failed' }), options()),
    ).resolves.toBe(true);
    expect(custom).not.toHaveBeenCalled();
    expect(lines.some((line) => line.includes('condition is false'))).toBe(true);
  });

  it('runs a templated in-process step after a true condition', async () => {
    const command = vi.fn(async (_request: CommandStepRequest) => execution({ exitCode: 0 }));
    const { service } = runner({ command });
    service.useCommandTemplates({
      command: 'pi',
      commands: { pi: { inProcess: true, run: 'echo {{ prompt | shell }}' } },
    });
    await expect(
      service.runStep(
        { if: 'test "$READY" = yes', env: { READY: 'yes' }, prompt: 'go', interactiveRun: [{ command: 'pi' }] },
        context(),
        options(),
      ),
    ).resolves.toBe(true);
    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.[0].template?.inProcess).toBe(true);
  });

  it.each(['', 'exit 2', 'definitely_missing_condition_command'])(
    'fails closed for invalid predicate %j',
    async (predicate) => {
      const custom = vi.fn(async () => execution({ exitCode: 0 }));
      const onFailure = vi.fn();
      const { service } = runner({ custom });
      await expect(service.runStep({ ...customStep, if: predicate }, context(), options({ onFailure }))).resolves.toBe(
        false,
      );
      expect(custom).not.toHaveBeenCalled();
      expect(onFailure).toHaveBeenCalledWith(expect.stringContaining('condition'));
    },
  );

  it('uses the step working directory and interpolated context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'condition-'));
    try {
      writeFileSync(join(dir, 'ready'), 'yes');
      const custom = vi.fn(async () => execution({ exitCode: 0 }));
      const { service } = runner({ custom });
      await expect(
        service.runStep(
          {
            ...customStep,
            'working-directory': dir,
            if: 'test -f ready && test "${{ inputs.issue }}" = "login fails"',
          },
          context(),
          options(),
        ),
      ).resolves.toBe(true);
      expect(custom).toHaveBeenCalledOnce();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not execute conditions during a dry run', async () => {
    const { service } = runner();
    await expect(service.runStep({ run: 'exit 0', if: 'exit 2' }, context(), options({ dryRun: true }))).resolves.toBe(
      true,
    );
  });

  it('never starts the agent after a condition times out', async () => {
    const custom = vi.fn(async () => execution({ exitCode: 0 }));
    const { service } = runner({ custom });
    await expect(
      service.runStep({ ...customStep, if: 'sleep 10', 'timeout-minutes': TIMEOUT_STEP_MINUTES }, context(), options()),
    ).resolves.toBe(false);
    expect(custom).not.toHaveBeenCalled();
  });
});

function createRuntime() {
  return createTestWorkflowRuntime({
    cwd: tmpdir(),
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { ...process.env },
  });
}
