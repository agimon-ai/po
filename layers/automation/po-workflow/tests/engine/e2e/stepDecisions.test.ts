import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
/**
 * E2E tests for native step outcomes and parallel groups
 *
 * Covers the session-bound outcome capability agents reach through
 * `workflow.complete/fix/fail`, the gate hosts use to steer an agent that has
 * not decided, the job routing of fix and fail outcomes, and parallel groups
 * whose fix requests merge into one repair.
 */
/// <reference types="node" />
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { RunWorkflowService } from '../../../src/services/RunWorkflowService';
import {
  createStepOutcomeSession,
  gateStepDecision,
  parseStepOutcome,
  type StepOutcomeBinding,
  stepDecisionInstructions,
  writeFixRequest,
} from '../../../src/services/StepDecisionService';
import type { CommandStepRequest, StepExecutor } from '../../../src/services/workflowEngine/type';
import { summarizeWorkflowProgress } from '../../../src/services/WorkflowProgressService';
import { WorkflowRegistryService } from '../../../src/services/WorkflowRegistryService';
import type { WorkflowAttempt, WorkflowOutcome } from '../../../src/services/workflowStore/type';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const TEST_TIMEOUT_MS = 30_000;

const tempDir = resolve(tmpdir(), `workflow-decisions-${process.pid}-${Date.now()}`);

function silentLogger() {
  return { info: () => {}, error: () => {}, warn: () => {} };
}

function writeFile(name: string, content: string): string {
  const path = join(tempDir, name);
  writeFileSync(path, content, 'utf-8');
  return path;
}

/** The single run a test's own workspace holds. */
async function onlyRun(workspace: string): Promise<{ runDir: string; record: WorkflowRunRecord }> {
  const registry = new WorkflowRegistryService(createRuntime());
  const [record] = await registry.listRuns(workspace);
  if (!record) throw new Error(`No run in workspace ${workspace}`);
  return { runDir: await registry.runDirectoryFor(record), record };
}

/** An in-memory binding: the engine's side of one attempt, without a store. */
function memoryBinding(overrides: Partial<StepOutcomeBinding> = {}) {
  let attempt = {
    attemptId: 'a1',
    runId: 'r1',
    job: 'review',
    step: 'Review',
    retry: 0,
    state: 'running',
    allowedRestartTargets: ['plan', 'review'],
    nudges: 0,
  } as unknown as WorkflowAttempt;
  let bound: string | undefined;
  const binding: StepOutcomeBinding = {
    attemptId: 'a1',
    run: { runId: 'r1', runKey: 'k1', workspace: 'w' },
    job: 'review',
    step: 'Review',
    attempt: 0,
    restartTargets: ['plan', 'review'],
    required: true,
    nudgeCap: 2,
    async bind(sessionId) {
      bound = sessionId;
    },
    async read() {
      return attempt;
    },
    async record(sessionId, outcome: WorkflowOutcome) {
      if (sessionId !== bound) throw new Error('foreign session');
      attempt = { ...attempt, outcome };
      return attempt;
    },
    async nudge() {
      if (attempt.nudges >= binding.nudgeCap) return false;
      attempt = { ...attempt, nudges: attempt.nudges + 1 };
      return true;
    },
    async context() {
      return { brief: 'ship it' };
    },
    ...overrides,
  };
  return { binding, current: () => attempt, bound: () => bound };
}

/**
 * A stand-in agent host. A templated step's prompt is a mode: the host binds a session
 * to the engine-admitted attempt and records the outcome natively, as a Po session would.
 */
function agentExecutor(): { executor: StepExecutor; runs: Map<string, number>; systemPrompts: Map<string, string> } {
  const runs = new Map<string, number>();
  const systemPrompts = new Map<string, string>();
  const executor: StepExecutor = {
    async command(request: CommandStepRequest) {
      if (!request.template) return undefined;
      const count = (runs.get(request.stepName) ?? 0) + 1;
      runs.set(request.stepName, count);
      systemPrompts.set(request.stepName, request.template.systemPrompt ?? '');
      const [mode, target = ''] = request.template.prompt.split(':');
      const outcome: WorkflowOutcome | undefined =
        mode === 'complete'
          ? { kind: 'complete', summary: 'done' }
          : mode === 'fail'
            ? { kind: 'fail', reason: 'blocked by missing credentials' }
            : mode === 'fix-then-complete'
              ? count === 1
                ? { kind: 'fix', restartFrom: target, reason: 'the plan misses the migration' }
                : { kind: 'complete' }
              : undefined;
      // Every agent session binds to its attempt; only the modes with an outcome record one.
      if (request.outcome) {
        const session = `session-${request.stepName}-${count}`;
        await request.outcome.bind(session);
        if (outcome) await request.outcome.record(session, outcome);
      }
      return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => {} };
    },
  };
  return { executor, runs, systemPrompts };
}

function agentWorkflow(jobs: string, env: Record<string, string> = {}): string {
  return [
    'name: Agent Decisions',
    ...(Object.keys(env).length > 0
      ? ['env:', ...Object.entries(env).map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`)]
      : []),
    'commands:',
    "  fake: { run: 'echo {{ prompt | shell }}', inProcess: true }",
    'choices:',
    '  default: { model: test-model }',
    'jobs:',
    jobs,
  ].join('\n');
}

beforeAll(() => {
  mkdirSync(tempDir, { recursive: true });
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('StepDecisionService', () => {
  it('holds a required step until it decides, counting each reminder up to the cap', async () => {
    const { binding, current } = memoryBinding();
    const first = await gateStepDecision(createRuntime(), binding, {});
    expect(first).toMatchObject({ action: 'block' });
    expect(first.action === 'block' && first.message).toContain('workflow.complete');
    await gateStepDecision(createRuntime(), binding, {});
    expect(current().nudges).toBe(2);
    await expect(gateStepDecision(createRuntime(), binding, {})).resolves.toEqual({ action: 'allow' });
  });

  it('lets a step stop once it decided, or when it does not have to decide', async () => {
    const decided = memoryBinding();
    await decided.binding.bind('s1');
    await decided.binding.record('s1', { kind: 'fix', restartFrom: 'plan', reason: 'plan is wrong' });
    await expect(gateStepDecision(createRuntime(), decided.binding, {})).resolves.toEqual({ action: 'allow' });
    const optional = memoryBinding({ required: false });
    await expect(gateStepDecision(createRuntime(), optional.binding, {})).resolves.toEqual({ action: 'allow' });
  });

  it('lets an agent stop when its attempt cannot be read', async () => {
    const { binding } = memoryBinding({
      read: async () => {
        throw new Error('store offline');
      },
    });
    await expect(gateStepDecision(createRuntime(), binding, {})).resolves.toEqual({ action: 'allow' });
  });

  it('holds a completed step whose declared artifacts were not updated', async () => {
    const runDir = join(tempDir, 'artifact-run');
    mkdirSync(runDir, { recursive: true });
    const { binding } = memoryBinding();
    await binding.bind('s1');
    await binding.record('s1', { kind: 'complete' });
    const gate = await gateStepDecision(createRuntime(), binding, {
      WORKFLOW_RUN_DIR: runDir,
      WORKFLOW_STEP_ARTIFACTS: JSON.stringify([{ path: 'report.md' }]),
    });
    expect(gate.action === 'block' && gate.message).toContain('report.md: missing');
  });

  it('holds a step that need not decide until its artifacts are written, up to the cap', async () => {
    const runDir = join(tempDir, 'artifact-only-run');
    mkdirSync(runDir, { recursive: true });
    const { binding, current } = memoryBinding({ job: 'draft', step: 'Draft', required: false });
    const env = {
      WORKFLOW_RUN_DIR: runDir,
      WORKFLOW_STEP_ARTIFACTS: JSON.stringify([{ path: 'post.md', description: 'The finished post.' }]),
    };

    const first = await gateStepDecision(createRuntime(), binding, env);
    expect(first.action === 'block' && first.message).toContain('Step "Draft" of job "draft" is not done');
    // What the run directory says the file holds, so the agent knows what to write.
    expect(first.action === 'block' && first.message).toContain('- post.md: missing. It holds: The finished post.');

    writeFileSync(join(runDir, 'post.md'), 'the post');
    await expect(gateStepDecision(createRuntime(), binding, env)).resolves.toEqual({ action: 'allow' });

    // Past the cap the agent may stop; the engine then fails the step with what is missing.
    rmSync(join(runDir, 'post.md'));
    await gateStepDecision(createRuntime(), binding, env);
    await expect(gateStepDecision(createRuntime(), binding, env)).resolves.toEqual({ action: 'allow' });
    expect(current().nudges).toBe(2);
  });

  it('refuses a fix target the step cannot restart from, naming the valid ones', async () => {
    const { binding, current, bound } = memoryBinding();
    await binding.bind('s1');
    const session = createStepOutcomeSession(binding, bound);
    await expect(session.record({ kind: 'fix', restartFrom: 'deploy', reason: 'x' })).rejects.toThrow(
      'Valid targets: plan, review',
    );
    expect(current().outcome).toBeUndefined();
    const noTargets = memoryBinding({ restartTargets: [] });
    await expect(
      createStepOutcomeSession(noTargets.binding, () => 's1').record({ kind: 'fix', restartFrom: 'plan', reason: 'x' }),
    ).rejects.toThrow('cannot request a fix');
  });

  it('records through the bound session only and reports the step view', async () => {
    const { binding, bound } = memoryBinding();
    const unbound = createStepOutcomeSession(binding, bound);
    await expect(unbound.record({ kind: 'complete' })).rejects.toThrow('not bound');
    await binding.bind('s1');
    const view = await unbound.record({ kind: 'complete', summary: 'looks good' });
    expect(view).toMatchObject({
      run: { runId: 'r1', runKey: 'k1', workspace: 'w' },
      job: 'review',
      step: 'Review',
      restartTargets: ['plan', 'review'],
      required: true,
      context: { brief: 'ship it' },
      outcome: { kind: 'complete', summary: 'looks good' },
    });
    await expect(unbound.context()).resolves.toMatchObject({ outcome: { kind: 'complete' } });
  });

  it('validates each outcome tool input strictly', () => {
    expect(parseStepOutcome('complete', undefined)).toEqual({ kind: 'complete' });
    expect(parseStepOutcome('complete', { summary: 'ok' })).toEqual({ kind: 'complete', summary: 'ok' });
    expect(parseStepOutcome('fail', { reason: 'no credentials' })).toEqual({ kind: 'fail', reason: 'no credentials' });
    expect(parseStepOutcome('fix', { restartFrom: 'plan', reason: 'missing migration' })).toEqual({
      kind: 'fix',
      restartFrom: 'plan',
      reason: 'missing migration',
    });
    expect(() => parseStepOutcome('fail', { reason: '  ' })).toThrow();
    // Identity is never accepted from input.
    expect(() => parseStepOutcome('complete', { sessionId: 'forged' })).toThrow();
  });

  it('tells agents the native calls and the restart targets', () => {
    const text = stepDecisionInstructions('review', ['plan', 'review']);
    expect(text).toContain('workflow.complete({ summary })');
    expect(text).toContain('Valid restart targets: plan, review');
    expect(text).not.toContain('workflow-mcp');
    expect(stepDecisionInstructions('triage', [])).not.toContain('workflow.fix');
  });

  it('merges fix requests into one fix.md restarting from the earliest target', async () => {
    const runDir = join(tempDir, 'merge-run');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'fix.md'), '---\nrestart-from: review\n---\nA script found a typo.\n');
    const target = await writeFixRequest(createRuntime(), runDir, ['plan', 'develop', 'review'], 'review', [
      { decision: 'fix', restartFrom: 'develop', reason: 'type error', step: 'typecheck' },
      { decision: 'fix', restartFrom: 'plan', reason: 'unit test failed', step: 'test:unit' },
    ]);
    expect(target).toBe('plan');
    const content = readFileSync(join(runDir, 'fix.md'), 'utf-8');
    expect(content.startsWith('---\nrestart-from: plan\n---')).toBe(true);
    expect(content).toContain('## typecheck (restart-from: develop)\n\ntype error');
    expect(content).toContain('## test:unit (restart-from: plan)');
    expect(content).toContain('A script found a typo.');
  });
});

describe('RunWorkflowService with native step outcomes', () => {
  it(
    'loops back once for an agent fix outcome and passes when it completes',
    async () => {
      const { executor, runs, systemPrompts } = agentExecutor();
      const workflow = writeFile(
        'fix-loop.yml',
        agentWorkflow(
          [
            '  plan:',
            '    description: Plan the change',
            '    steps:',
            '      - name: Plan',
            '        prompt: complete',
            '        interactiveRun: [{ command: fake }]',
            '  review:',
            '    needs: plan',
            '    steps:',
            '      - name: Review',
            '        prompt: fix-then-complete:plan',
            '        interactiveRun: [{ command: fake }]',
          ].join('\n'),
        ),
      );
      const result = await new RunWorkflowService(silentLogger(), {
        runtime: createRuntime(),
        stepExecutor: executor,
      }).run({ workflowPath: workflow, workspace: 'decisions-fix' });
      expect(result.exitCode).toBe(0);
      expect(runs.get('Plan')).toBe(2);
      expect(runs.get('Review')).toBe(2);
      const instructions = systemPrompts.get('Review') ?? '';
      expect(instructions).toContain('Valid restart targets: plan, review');
      expect(instructions).toContain('workflow.complete');
      const { runDir } = await onlyRun('decisions-fix');
      const issues = readdirSync(join(runDir, 'issues'));
      expect(issues).toHaveLength(1);
      expect(readFileSync(join(runDir, 'issues', issues[0] ?? '', 'issue.md'), 'utf-8')).toContain(
        'the plan misses the migration',
      );
      // The run directory carries no retired CLI launcher or decision files.
      expect(readdirSync(runDir)).not.toContain('bin');
      expect(readdirSync(runDir)).not.toContain('decisions');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'runs a parallel group together and merges its failing checks into one repair',
    async () => {
      const counter = join(tempDir, 'develop-count');
      const marks = join(tempDir, 'marks');
      mkdirSync(marks, { recursive: true });
      const check = (name: string) =>
        [
          `          - name: ${name}`,
          `            run: 'node -p Date.now\\(\\) > "$MARKS/${name}.start"; sleep 1; node -p Date.now\\(\\) > "$MARKS/${name}.end"; [ "$(wc -l < "$COUNTER")" -ge 2 ] || { echo "${name} broke"; exit 1; }'`,
          '            restart-from: develop',
        ].join('\n');
      const workflow = writeFile(
        'parallel-checks.yml',
        [
          'name: Parallel Checks',
          'env:',
          `  COUNTER: ${JSON.stringify(counter)}`,
          `  MARKS: ${JSON.stringify(marks)}`,
          'jobs:',
          '  develop:',
          '    description: Change the code',
          '    steps:',
          '      - name: Develop',
          '        run: echo x >> "$COUNTER"',
          '  checks:',
          '    needs: develop',
          '    steps:',
          '      - name: Checks',
          '        parallel:',
          check('typecheck'),
          check('unit'),
        ].join('\n'),
      );
      const result = await new RunWorkflowService(silentLogger(), { runtime: createRuntime() }).run({
        workflowPath: workflow,
        workspace: 'decisions-parallel',
      });
      expect(result.exitCode).toBe(0);
      expect(readFileSync(counter, 'utf-8').trim().split('\n')).toHaveLength(2);
      // Steps run with FORCE_COLOR, so node prints the number in color.
      const time = (name: string) => Number(stripVTControlCharacters(readFileSync(join(marks, name), 'utf-8')).trim());
      // Each check sleeps a second; run in turn, one would start after the other ended.
      expect(time('unit.start') < time('typecheck.end')).toBe(true);
      expect(time('typecheck.start') < time('unit.end')).toBe(true);

      const { runDir, record } = await onlyRun('decisions-parallel');
      const issues = readdirSync(join(runDir, 'issues'));
      expect(issues).toHaveLength(1);
      const issue = readFileSync(join(runDir, 'issues', issues[0] ?? '', 'issue.md'), 'utf-8');
      expect(issue).toContain('## typecheck (restart-from: develop)');
      expect(issue).toContain('typecheck broke');
      expect(issue).toContain('## unit (restart-from: develop)');
      const checks = summarizeWorkflowProgress(
        await new WorkflowRegistryService(createRuntime()).readProgress(record.runId),
      ).find((job) => job.name === 'checks');
      // Parallel steps can start in either order; progress records their actual start order.
      expect(
        checks?.steps
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((step) => [step.name, step.group, step.status]),
      ).toEqual([
        ['typecheck', 'Checks', 'completed'],
        ['unit', 'Checks', 'completed'],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'ends the run on a fail outcome without retrying the job',
    async () => {
      const { executor, runs } = agentExecutor();
      const workflow = writeFile(
        'fail.yml',
        agentWorkflow(
          [
            '  work:',
            '    steps:',
            '      - name: Work',
            '        prompt: fail',
            '        interactiveRun: [{ command: fake }]',
          ].join('\n'),
          { MAX_RETRIES: '3' },
        ),
      );
      const result = await new RunWorkflowService(silentLogger(), {
        runtime: createRuntime(),
        stepExecutor: executor,
      }).run({ workflowPath: workflow, workspace: 'decisions-fail' });
      expect(result.exitCode).toBe(1);
      expect(runs.get('Work')).toBe(1);
      expect((await onlyRun('decisions-fail')).record.failureReason).toBe(
        'Step "Work" failed: blocked by missing credentials',
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'fails and retries an agent step that stops without an outcome',
    async () => {
      const { executor, runs } = agentExecutor();
      const workflow = writeFile(
        'undecided.yml',
        agentWorkflow(
          [
            '  work:',
            '    steps:',
            '      - name: Work',
            '        prompt: none',
            '        interactiveRun: [{ command: fake }]',
          ].join('\n'),
          { MAX_RETRIES: '2' },
        ),
      );
      const result = await new RunWorkflowService(silentLogger(), {
        runtime: createRuntime(),
        stepExecutor: executor,
      }).run({ workflowPath: workflow, workspace: 'decisions-undecided' });
      expect(result.exitCode).toBe(1);
      expect(runs.get('Work')).toBe(2);
      expect(result.output).toContain('ended without a workflow outcome');
    },
    TEST_TIMEOUT_MS,
  );

  it('refuses an unsupported command but persists the effective default choice and warning', async () => {
    const workflow = writeFile(
      'selection.yml',
      agentWorkflow(
        [
          '  work:',
          '    steps:',
          '      - prompt: complete',
          '        interactiveRun: [{ command: fake, choice: private-preference }]',
        ].join('\n'),
      ),
    );
    const service = new RunWorkflowService(silentLogger(), { runtime: createRuntime() });
    await expect(service.run({ workflowPath: workflow, command: 'claude' })).rejects.toThrow(
      'Command "claude" is not offered by every templated step (offered: fake)',
    );
    const result = await new RunWorkflowService(silentLogger(), {
      runtime: createRuntime(),
      stepExecutor: agentExecutor().executor,
    }).run({ workflowPath: workflow, workspace: 'selection', choice: 'deep' });
    expect(result.exitCode).toBe(0);
    expect(result.selectionWarnings).toEqual([
      { code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'default', location: 'launch.choice' },
      { code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'default', location: 'interactiveRun.choice' },
    ]);
    expect((await onlyRun('selection')).record).toMatchObject({
      choice: 'default',
      selectionWarnings: result.selectionWarnings,
    });
  });

  it('records that a step used the host default preset, and stays quiet when the step names one', async () => {
    const step = (name: string, config: string) =>
      writeFile(
        name,
        agentWorkflow(
          [
            '  work:',
            '    steps:',
            '      - prompt: complete',
            `        interactiveRun: [{ command: fake${config} }]`,
          ].join('\n'),
        ),
      );
    const base = createRuntime();
    const run = (workflowPath: string, workspace: string) =>
      new RunWorkflowService(silentLogger(), {
        runtime: { ...base, workflowHost: { ...base.workflowHost, implicitStepPreset: 'dev' } },
        stepExecutor: agentExecutor().executor,
      }).run({ workflowPath, workspace });
    expect((await run(step('implicit.yml', ''), 'implicit')).selectionWarnings).toEqual([
      { code: 'WORKFLOW_IMPLICIT_PRESET', resolution: 'implicit-preset' },
    ]);
    const named = await run(step('named.yml', ', runConfig: { preset: careful }'), 'named');
    expect(named.selectionWarnings).toBeUndefined();
  });
});

let runtime: ReturnType<typeof createTestWorkflowRuntime> | undefined;

/** One runtime, so every service in the file shares one workflow store. */
function createRuntime() {
  runtime ??= createTestWorkflowRuntime({
    cwd: tempDir,
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { ...process.env },
  });
  return runtime;
}
