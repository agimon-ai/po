import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workflow } from '../../../src/schemas/workflowEngine';
import type { StepRunnerService } from '../../../src/services/StepRunnerService';
import { TriggerService } from '../../../src/services/TriggerService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const readline = vi.hoisted(() => ({ createInterface: vi.fn() }));
vi.mock('node:readline', () => readline);

const workflow: Workflow = { on: { user_prompt: {} }, jobs: {} };
let directory: string;
let prompt: EventEmitter & { close: ReturnType<typeof vi.fn> };
let runStep: ReturnType<typeof vi.fn>;
let trigger: TriggerService;
let logger: {
  info: ReturnType<typeof vi.fn<(message: string) => void>>;
  warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  error: ReturnType<typeof vi.fn<(message: string) => void>>;
};

beforeEach(async () => {
  vi.clearAllMocks();
  directory = await mkdtemp(join(tmpdir(), 'workflow-trigger-'));
  prompt = Object.assign(new EventEmitter(), {
    close: vi.fn(() => {
      prompt.emit('close');
    }),
  });
  readline.createInterface.mockReturnValue(prompt);
  runStep = vi.fn().mockResolvedValue(true);
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  trigger = new TriggerService(
    createTestWorkflowRuntime({
      cwd: directory,
      homeDirectory: directory,
      temporaryDirectory: directory,
      baseEnvironment: {},
    }),
    { runStep } as unknown as StepRunnerService,
    logger,
  );
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('interactive trigger conversations', () => {
  it('collects multiline input until two empty lines without writing a context file', async () => {
    const environment: Record<string, string> = { CONTEXT_FILE: 'nested/context.md' };
    const result = trigger.handleUserPrompt(workflow, null, environment, false);
    prompt.emit('line', 'first');
    prompt.emit('line', 'second');
    prompt.emit('line', '');
    prompt.emit('line', '');
    await expect(result).resolves.toBe(true);
    expect(environment.USER_PROMPT).toBe('first\nsecond');
    await expect(readFile(join(directory, 'nested/context.md'), 'utf8')).rejects.toThrow();
    expect(prompt.close).toHaveBeenCalledTimes(1);
    // Hosts can emit close more than once. It must not settle again.
    prompt.emit('close');
    expect(environment.USER_PROMPT).toBe('first\nsecond');
  });

  it('preserves an interior empty line and accepts EOF without a final separator', async () => {
    const environment: Record<string, string> = {};
    const result = trigger.handleUserPrompt(workflow, null, environment, false);
    prompt.emit('line', 'first');
    prompt.emit('line', '');
    prompt.emit('line', 'last');
    prompt.emit('close');
    await expect(result).resolves.toBe(true);
    expect(environment.USER_PROMPT).toBe('first\n\nlast');
  });

  it('rejects EOF with no prompt instead of starting jobs', async () => {
    const environment: Record<string, string> = {};
    const result = trigger.handleUserPrompt(workflow, null, environment, false);
    prompt.emit('close');
    await expect(result).resolves.toBe(false);
    expect(environment.USER_PROMPT).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('No prompt provided'));
  });

  it.each(['readline', 'owner'] as const)(
    'unwinds an active prompt when interrupted by %s and permits a subsequent conversation',
    async (source) => {
      const environment: Record<string, string> = {};
      const result = trigger.handleUserPrompt(workflow, null, environment, false);
      const rejection = expect(result).rejects.toMatchObject({ signal: source === 'owner' ? 'SIGTERM' : 'SIGINT' });
      if (source === 'owner') trigger.abortActivePrompt('SIGTERM');
      else prompt.emit('SIGINT');
      await rejection;
      expect(environment.USER_PROMPT).toBeUndefined();
      trigger.resetInterruption();
      await expect(trigger.handleUserPrompt(workflow, 'new context', environment, false)).resolves.toBe(true);
      expect(environment.USER_PROMPT).toBe('new context');
    },
  );

  it('ignores a saved context file and uses dry-run context without opening stdin', async () => {
    await writeFile(join(directory, 'context.md'), 'stale export');
    const environment: Record<string, string> = { CONTEXT_FILE: 'context.md' };
    await expect(trigger.handleUserPrompt(workflow, null, environment, true)).resolves.toBe(true);
    expect(environment.USER_PROMPT).toBe('(dry-run: no prompt collected)');
    expect(readline.createInterface).not.toHaveBeenCalled();
  });
});

describe('agent decision admission', () => {
  const steps = [{ run: 'inspect' }, { name: 'decide', run: 'decide' }];
  const agentWorkflow: Workflow = { on: { agent_decision: { steps } }, jobs: {} };
  const inputs = new Map([['ticket', '123']]);
  const secrets = new Map([['token', 'secret']]);
  const options = () => ({ dryRun: false, continueOnError: false, workflowDir: directory });

  it('notifies step starts in order and forwards shared prompt, input, and secret context', async () => {
    const environment: Record<string, string> = {};
    const onStepStarted = vi.fn();
    await expect(
      trigger.handleAgentDecision(
        agentWorkflow,
        environment,
        inputs,
        secrets,
        { ...options(), onStepStarted },
        'first\nsecond',
      ),
    ).resolves.toBe(true);
    expect(environment.HEARTBEAT_PROMPT).toBe('first\nsecond');
    expect(onStepStarted.mock.calls).toEqual([
      ['step 1', 0, 2],
      ['decide', 1, 2],
    ]);
    expect(runStep.mock.calls.map(([step]) => step)).toEqual(steps);
    expect(runStep).toHaveBeenCalledWith(
      steps[0],
      { inputs, secrets, matrix: {}, env: environment },
      expect.any(Object),
    );
    expect(onStepStarted.mock.invocationCallOrder[0]).toBeLessThan(runStep.mock.invocationCallOrder[0]);
  });

  it('stops at the first failed decision without running later steps', async () => {
    runStep.mockResolvedValueOnce(false);
    await expect(trigger.handleAgentDecision(agentWorkflow, {}, inputs, secrets, options(), null)).resolves.toBe(false);
    expect(runStep).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Agent decision aborted workflow'));
  });

  it.each(['absent', 'empty', 'populated'] as const)(
    'requires a populated context file for real execution: %s',
    async (state) => {
      const path = join(directory, 'context.md');
      if (state !== 'absent') await writeFile(path, state === 'empty' ? ' \n ' : 'decision\nreason');
      await expect(
        trigger.handleAgentDecision(agentWorkflow, { CONTEXT_FILE: path }, inputs, secrets, options(), null),
      ).resolves.toBe(state === 'populated');
      if (state !== 'populated')
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining(state === 'absent' ? 'not created' : 'empty'),
        );
      else expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('context has 2 line(s)'));
    },
  );

  it('does not require a context file during dry-run', async () => {
    await expect(
      trigger.handleAgentDecision(
        agentWorkflow,
        { CONTEXT_FILE: 'nested/context.md' },
        inputs,
        secrets,
        { ...options(), dryRun: true },
        'check',
      ),
    ).resolves.toBe(true);
  });

  it.each([{}, { on: {} }, { on: { agent_decision: {} } }])(
    'does nothing without decision steps: %j',
    async (partial) => {
      await expect(
        trigger.handleAgentDecision({ jobs: {}, ...partial } as Workflow, {}, inputs, secrets, options(), null),
      ).resolves.toBe(true);
      expect(runStep).not.toHaveBeenCalled();
    },
  );
});
