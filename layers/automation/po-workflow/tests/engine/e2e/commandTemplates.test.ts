import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
/**
 * E2E tests for command templates and choices
 *
 * Covers the templated interactiveRun form: `commands` rendered with Liquid,
 * `choices` composing model and thinking per command, what a launch selects
 * with `--command` and `--choice`, and the structured request a host executor
 * receives to run the step without the shell.
 */
/// <reference types="node" />
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Schema as S } from 'effect';
import { afterAll, describe, expect, it } from 'vitest';

import { StepSchema, WorkflowSchema } from '../../../src/schemas/workflowEngine';
import type { Step, Workflow } from '../../../src/schemas/workflowEngine';
import { RunDirectoryService } from '../../../src/services/RunDirectoryService';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import { compatibleCommands, summarizeWorkflow } from '../../../src/services/WorkflowCatalogService';
import type {
  CommandStepRequest,
  InterpolationContext,
  StepExecutor,
  StepRunOptions,
} from '../../../src/services/workflowEngine/type';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const workDir = mkdtempSync(join(tmpdir(), 'workflow-mcp-templates-'));

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const COMMANDS: Workflow['commands'] = {
  pi: {
    inProcess: true,
    run: [
      './pi.sh',
      '{% if preset %}--preset {{ preset | shell }}{% endif %}',
      '{% if domains %}--domains {{ domains | shell }}{% endif %}',
      '--model {{ model | shell }} --thinking {{ thinking | shell }}',
      '{% if systemPrompt %}--append-system-prompt {{ systemPrompt | shell }}{% endif %}',
      '{{ prompt | shell }}',
    ].join(' '),
  },
  claude: './claude.sh --model {{ model | shell }} --effort {{ thinking | shell }} {{ prompt | shell }}',
};

const CHOICES: Workflow['choices'] = {
  default: { model: 'openai-codex/gpt-6-sol', thinking: 'medium', claude: { model: 'sonnet' } },
  deep: { model: 'openai-codex/gpt-6-luna', thinking: 'xhigh', claude: { model: 'opus', thinking: 'high' } },
};

function writeWorkflow(name: string, content: string): string {
  const path = join(workDir, name);
  writeFileSync(path, content, 'utf-8');
  return path;
}

function context(env: Record<string, string> = {}): InterpolationContext {
  return { inputs: new Map([['issue', 'login fails']]), matrix: {}, secrets: new Map(), env };
}

function options(overrides: Partial<StepRunOptions> = {}): StepRunOptions {
  return { dryRun: false, continueOnError: false, workflowDir: workDir, ...overrides };
}

/** A runner on the given host executor, keeping what it logs. */
function runnerWith(executor: StepExecutor | undefined) {
  const lines: string[] = [];
  const service = new StepRunnerService(
    createRuntime(),
    new WorkflowParserService(createRuntime()),
    { info: (line) => lines.push(line), error: (line) => lines.push(line), warn: (line) => lines.push(line) },
    new RunDirectoryService(createRuntime()),
    false,
    executor,
  );
  service.useCommandTemplates({ commands: COMMANDS, choices: CHOICES });
  return { service, lines };
}

/** A runner whose host executor records each command request and exits 0. */
function capturingRunner() {
  const requests: CommandStepRequest[] = [];
  const runner = runnerWith({
    async command(request) {
      requests.push(request);
      return { completion: Promise.resolve({ exitCode: 0 }), stop: async () => {} };
    },
  });
  return { ...runner, requests };
}

const templatedStep: Step = {
  name: 'Develop',
  runConfig: { preset: 'dev', domains: ['development', 'qa'] },
  systemPrompt: 'You own ${{ inputs.issue }}.',
  prompt: 'Fix ${{ inputs.issue }} with ${{ runConfig.model }}',
  interactiveRun: [{ command: 'pi' }, { command: 'claude' }],
};

/** The templated step, offering only a command that has no shell form. */
const inProcessOnlyStep: Step = { ...templatedStep, interactiveRun: [{ command: 'po' }] };

describe('StepSchema templated interactiveRun', () => {
  it('accepts a command list with a step prompt and choice', () => {
    expect(S.decodeUnknownResult(StepSchema)(templatedStep)._tag === 'Success').toBe(true);
  });

  it('requires a prompt on the step or on every command', () => {
    expect(S.decodeUnknownResult(StepSchema)({ interactiveRun: [{ command: 'pi' }] })._tag === 'Success').toBe(false);
    expect(
      S.decodeUnknownResult(StepSchema)({ interactiveRun: [{ command: 'pi', prompt: 'go' }] })._tag === 'Success',
    ).toBe(true);
  });

  it('keeps prompt, systemPrompt and choice to templated steps', () => {
    expect(S.decodeUnknownResult(StepSchema)({ run: 'echo', prompt: 'go' })._tag === 'Success').toBe(false);
    expect(S.decodeUnknownResult(StepSchema)({ interactiveRun: 'claude', choice: 'deep' })._tag === 'Success').toBe(
      false,
    );
  });

  it('refuses a templated interactiveRun beside run or customRun', () => {
    expect(S.decodeUnknownResult(StepSchema)({ ...templatedStep, run: 'echo' })._tag === 'Success').toBe(false);
  });

  it('keeps restart-from to run steps', () => {
    expect(S.decodeUnknownResult(StepSchema)({ run: 'pnpm test', 'restart-from': 'develop' })._tag === 'Success').toBe(
      true,
    );
    expect(S.decodeUnknownResult(StepSchema)({ ...templatedStep, 'restart-from': 'develop' })._tag === 'Success').toBe(
      false,
    );
  });

  it('accepts a parallel group of at least two steps and rejects nesting or extra keys', () => {
    const group = { name: 'Checks', parallel: [{ run: 'a' }, { run: 'b' }] };
    expect(S.decodeUnknownResult(StepSchema)(group)._tag === 'Success').toBe(true);
    expect(S.decodeUnknownResult(StepSchema)({ parallel: [{ run: 'a' }] })._tag === 'Success').toBe(false);
    expect(S.decodeUnknownResult(StepSchema)({ ...group, env: { A: '1' } })._tag === 'Success').toBe(false);
    expect(
      S.decodeUnknownResult(StepSchema)({ parallel: [{ run: 'a' }, { parallel: [{ run: 'b' }, { run: 'c' }] }] })
        ._tag === 'Success',
    ).toBe(false);
  });

  it.each(['subagentModel', 'subagentThinking'])('validates %s at base and command scope', (key) => {
    const workflow = { jobs: {} };
    for (const value of ['provider/child', '', 42, null, {}, []]) {
      for (const choice of [{ [key]: value }, { pi: { [key]: value } }]) {
        expect(
          S.decodeUnknownResult(WorkflowSchema)({ ...workflow, choices: { default: choice } })._tag === 'Success',
        ).toBe(value === 'provider/child');
      }
    }
    expect(
      S.decodeUnknownResult(WorkflowSchema)({ ...workflow, choices: { default: { pi: { typo: 'x' } } } })._tag ===
        'Success',
    ).toBe(false);
    expect(
      S.decodeUnknownResult(StepSchema)({ customRun: { prompt: 'go' }, choice: 'default' })._tag === 'Success',
    ).toBe(false);
  });

  it('rejects a choice override that is not an object, or a base setting that is not a string', () => {
    const workflow = { jobs: { a: { steps: [{ run: 'echo' }] } } };
    expect(S.decodeUnknownResult(WorkflowSchema)({ ...workflow, choices: CHOICES })._tag === 'Success').toBe(true);
    expect(
      S.decodeUnknownResult(WorkflowSchema)({ ...workflow, choices: { bad: { claude: 'opus' } } })._tag === 'Success',
    ).toBe(false);
    expect(
      S.decodeUnknownResult(WorkflowSchema)({ ...workflow, choices: { bad: { model: { id: 'x' } } } })._tag ===
        'Success',
    ).toBe(false);
  });

  it('lets only an in-process command leave out run', () => {
    const workflow = { jobs: {} };
    expect(
      S.decodeUnknownResult(WorkflowSchema)({ ...workflow, commands: { po: { inProcess: true } } })._tag === 'Success',
    ).toBe(true);
    for (const po of [{}, { inProcess: false }]) {
      expect(S.decodeUnknownResult(WorkflowSchema)({ ...workflow, commands: { po } })._tag === 'Success').toBe(false);
    }
  });
});

describe('WorkflowParserService command templates', () => {
  const parser = new WorkflowParserService(createRuntime());

  it('renders with a shell filter that quotes one word and joins lists', () => {
    expect(
      parser.renderCommandTemplate('echo {{ prompt | shell }} {{ domains | shell }}', {
        prompt: "it's $HOME",
        domains: ['a', 'b'],
      }),
    ).toBe("echo 'it'\\''s $HOME' 'a,b'");
  });

  it('fails on an undefined variable, but not in an if', () => {
    expect(() => parser.renderCommandTemplate('run {{ model }}', {})).toThrow();
    expect(parser.renderCommandTemplate('run{% if model %} {{ model }}{% endif %}', {})).toBe('run');
  });

  it('never renders Liquid inside values', () => {
    expect(parser.renderCommandTemplate('{{ prompt }}', { prompt: '{{ secret }}' })).toBe('{{ secret }}');
  });

  it('merges imported commands and choices, the importing file winning per name', async () => {
    mkdirSync(join(workDir, 'templates'), { recursive: true });
    writeWorkflow(
      'templates/base.yml',
      [
        'commands:',
        "  pi: './pi.sh --model {{ model | shell }} {{ prompt | shell }}'",
        "  claude: './claude.sh {{ prompt | shell }}'",
        'choices:',
        '  default: { model: base-model }',
        'jobs: {}',
      ].join('\n'),
    );
    const path = writeWorkflow(
      'imports-commands.yml',
      [
        'imports: [templates/base.yml]',
        'commands:',
        "  claude: './claude.sh --effort {{ thinking | shell }} {{ prompt | shell }}'",
        'jobs:',
        '  work:',
        '    steps:',
        '      - prompt: go',
        '        interactiveRun: [{ command: pi }, { command: claude }]',
      ].join('\n'),
    );
    const workflow = await parser.parseWorkflowFile(path);
    expect(Object.keys(workflow.commands ?? {}).sort()).toEqual(['claude', 'pi']);
    expect(workflow.commands?.claude).toContain('--effort');
    expect(workflow.choices?.default).toEqual({ model: 'base-model' });
  });

  it('does not interpret subagent settings as command names', async () => {
    const path = writeWorkflow(
      'subagent-choices.yml',
      [
        'choices:',
        '  default: { subagentModel: provider/child, subagentThinking: medium }',
        'jobs: { work: { steps: [{ run: echo }] } }',
      ].join('\n'),
    );
    expect((await parser.parseWorkflowFile(path)).choices?.default).toEqual({
      subagentModel: 'provider/child',
      subagentThinking: 'medium',
    });
  });

  it('accepts a command with no run that runs in-process', async () => {
    const path = writeWorkflow(
      'in-process-only.yml',
      [
        'commands:',
        '  po: { inProcess: true }',
        'jobs:',
        '  work:',
        '    steps:',
        '      - prompt: go',
        '        interactiveRun: [{ command: po }]',
      ].join('\n'),
    );
    expect((await parser.parseWorkflowFile(path)).commands?.po).toEqual({ inProcess: true });
  });

  it('reports every cross-reference problem at once', async () => {
    const path = writeWorkflow(
      'invalid-templates.yml',
      [
        'commands:',
        "  raw: './agent {{ prompt }}'",
        "  legacy: './agent ${{ env.X }} {{ prompt | shell }}'",
        "  silent: './agent'",
        'choices:',
        '  odd: { gemini: { model: x } }',
        'pre:',
        '  steps:',
        '    - run: echo',
        '      restart-from: work',
        'jobs:',
        '  work:',
        '    steps:',
        '      - prompt: go',
        '        choice: missing',
        '        interactiveRun: [{ command: nope }]',
        '      - run: pnpm test',
        '        restart-from: nowhere',
      ].join('\n'),
    );
    let message = '';
    try {
      await parser.parseWorkflowFile(path);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Command "raw" prints a prompt unquoted');
    expect(message).toContain('Command "legacy" uses ${{ }}');
    expect(message).toContain('Command "silent" never passes {{ prompt | shell }}');
    expect(message).toContain('Choice "odd" overrides "gemini"');
    expect(message).toContain('pre step 1 sets restart-from');
    expect(message).toContain('runs command "nope"');
    expect(message).not.toContain('names choice "missing"');
    expect(message).toContain('restarts from "nowhere"');
  });
});

describe('StepRunnerService templated command resolution', () => {
  it('resolves independent subagent preferences with partial overrides and existing precedence', async () => {
    const { service, requests } = capturingRunner();
    const choices = {
      default: { model: 'step', thinking: 'low', subagentModel: 'default-child', subagentThinking: 'medium' },
      launch: { model: 'step', thinking: 'low', subagentModel: 'launch-child' },
      pinned: {
        model: 'step',
        thinking: 'low',
        subagentModel: 'pinned-child',
        subagentThinking: 'high',
        pi: { subagentThinking: 'low' },
      },
    };
    const step: Step = {
      ...templatedStep,
      runConfig: { subagentModel: 'step-child', subagentThinking: 'off' },
      interactiveRun: [{ command: 'pi', runConfig: { subagentModel: 'entry-child', subagentThinking: 'medium' } }],
    };
    service.useCommandTemplates({ commands: COMMANDS, choices });
    await service.runStep(step, context(), options());
    service.useCommandTemplates({ commands: COMMANDS, choices, choice: 'launch' });
    await service.runStep(step, context(), options());
    await service.runStep({ ...step, choice: 'pinned' }, context(), options());
    await service.runStep(
      { ...step, choice: 'pinned', interactiveRun: [{ command: 'pi', choice: 'default' }] },
      context(),
      options(),
    );
    expect(requests.map((request) => [request.runConfig?.subagentModel, request.runConfig?.subagentThinking])).toEqual([
      ['default-child', 'medium'],
      ['launch-child', 'medium'],
      ['pinned-child', 'low'],
      ['default-child', 'medium'],
    ]);
    for (const request of requests) {
      expect(request.runConfig).toMatchObject({ model: 'step', thinking: 'low' });
      expect(JSON.parse(request.env.WORKFLOW_RUN_CONFIG ?? 'null')).toEqual(request.runConfig);
    }
  });

  it('renders the first command with the default choice and hands the host structured values', async () => {
    const { service, requests } = capturingRunner();
    await expect(service.runStep(templatedStep, context(), options())).resolves.toBe(true);
    const [request] = requests;
    // Interactive commands run under a terminal-title prefix; the rendered command ends it.
    expect(
      request?.command?.endsWith(
        "./pi.sh --preset 'dev' --domains 'development,qa' --model 'openai-codex/gpt-6-sol' --thinking 'medium' --append-system-prompt 'You own login fails.' 'Fix login fails with openai-codex/gpt-6-sol'",
      ),
    ).toBe(true);
    expect(request?.interactive).toBe(true);
    expect(request?.template).toEqual({
      name: 'pi',
      inProcess: true,
      choice: 'default',
      prompt: 'Fix login fails with openai-codex/gpt-6-sol',
      systemPrompt: 'You own login fails.',
      // What the pi template reads, so a host can tell its keys from a misspelled one.
      reads: expect.arrayContaining(['preset', 'domains', 'model', 'thinking', 'systemPrompt', 'prompt']),
    });
    expect(request?.runConfig).toEqual({
      preset: 'dev',
      domains: ['development', 'qa'],
      model: 'openai-codex/gpt-6-sol',
      thinking: 'medium',
    });
  });

  it('uses the launch command and choice, with that command override over the base', async () => {
    const { service, requests } = capturingRunner();
    service.useCommandTemplates({ commands: COMMANDS, choices: CHOICES, command: 'claude', choice: 'deep' });
    await service.runStep(templatedStep, context(), options());
    // claude.sh has no system-prompt flag, so the system prompt leads the prompt.
    expect(
      requests[0]?.command?.endsWith(
        "./claude.sh --model 'opus' --effort 'high' 'You own login fails.\n\nFix login fails with opus'",
      ),
    ).toBe(true);
    expect(requests[0]?.template).toMatchObject({ name: 'claude', inProcess: false, choice: 'deep' });
  });

  it('lets a step pin its choice over the launch, and an entry pin over the step', async () => {
    const { service, requests } = capturingRunner();
    service.useCommandTemplates({ commands: COMMANDS, choices: CHOICES, choice: 'default' });
    await service.runStep({ ...templatedStep, choice: 'deep' }, context(), options());
    await service.runStep(
      { ...templatedStep, choice: 'deep', interactiveRun: [{ command: 'pi', choice: 'default' }] },
      context(),
      options(),
    );
    expect(requests.map((request) => request.runConfig?.model)).toEqual([
      'openai-codex/gpt-6-luna',
      'openai-codex/gpt-6-sol',
    ]);
  });

  it('keeps a runConfig setting the choice does not give', async () => {
    const { service, requests } = capturingRunner();
    service.useCommandTemplates({ commands: COMMANDS, choices: { quick: { model: 'fast' } }, choice: 'quick' });
    await service.runStep({ ...templatedStep, runConfig: { thinking: 'low' } }, context(), options());
    expect(requests[0]?.runConfig).toMatchObject({ model: 'fast', thinking: 'low' });
  });

  it('takes --runner as the command when the step offers one of that name', async () => {
    const { service, requests } = capturingRunner();
    await service.runStep(templatedStep, context(), options({ runner: 'claude' }));
    await service.runStep(templatedStep, context(), options({ runner: 'codex' }));
    expect(requests.map((request) => request.template?.name)).toEqual(['claude', 'pi']);
  });

  it('fails the step when the selected command is not offered or does not render', async () => {
    const { service, requests, lines } = capturingRunner();
    service.useCommandTemplates({ commands: COMMANDS, choices: {}, command: 'gemini' });
    await expect(service.runStep(templatedStep, context(), options())).resolves.toBe(false);
    service.useCommandTemplates({ commands: COMMANDS, choices: {} });
    // No choice gives a model, and the template needs one.
    await expect(service.runStep(templatedStep, context(), options())).resolves.toBe(false);
    expect(requests).toHaveLength(0);
    expect(lines.join('\n')).toContain('command "gemini" is not offered by this step');
    expect(lines.join('\n')).toContain('command "pi" did not render');
  });

  it('adds the job decision instructions to the system prompt', async () => {
    const { service, requests } = capturingRunner();
    await service.runStep(templatedStep, context({ WORKFLOW_DECISION_INSTRUCTIONS: 'Record a decision.' }), options());
    expect(requests[0]?.template?.systemPrompt).toBe('You own login fails.\n\nRecord a decision.');
  });

  it('hands a command with no run to the host only as an in-process template', async () => {
    const { service, requests } = capturingRunner();
    service.useCommandTemplates({ commands: { po: { inProcess: true } }, choices: CHOICES });
    await expect(service.runStep(inProcessOnlyStep, context(), options())).resolves.toBe(true);
    expect(requests[0]?.command).toBeUndefined();
    expect(requests[0]?.template).toEqual({
      name: 'po',
      inProcess: true,
      choice: 'default',
      prompt: 'Fix login fails with openai-codex/gpt-6-sol',
      systemPrompt: 'You own login fails.',
      reads: [],
    });
  });

  it('fails a command with no run on a host that cannot run it in-process', async () => {
    // The CLI has no executor; a host executor without in-process sessions declines.
    for (const executor of [undefined, { command: async () => undefined }]) {
      const { service, lines } = runnerWith(executor);
      service.useCommandTemplates({ commands: { po: { inProcess: true } }, choices: CHOICES });
      await expect(service.runStep(inProcessOnlyStep, context(), options())).resolves.toBe(false);
      expect(lines.join('\n')).toContain('command "po" has no run template, and this host cannot run it in-process');
    }
  });
});

describe('catalog commands and choices', () => {
  const workflow = (steps: Step[]): Workflow =>
    S.decodeUnknownSync(WorkflowSchema)({ commands: COMMANDS, choices: CHOICES, jobs: { a: { steps } } }) as Workflow;

  it('offers the commands every templated step has, in the first step order', () => {
    expect(
      compatibleCommands(
        workflow([templatedStep, { ...templatedStep, interactiveRun: [{ command: 'claude' }, { command: 'pi' }] }]),
      ),
    ).toEqual(['pi', 'claude']);
    expect(
      compatibleCommands(workflow([templatedStep, { ...templatedStep, interactiveRun: [{ command: 'pi' }] }])),
    ).toEqual(['pi']);
    expect(compatibleCommands(workflow([{ run: 'echo' }]))).toBeUndefined();
  });

  it('summarizes commands and choices for a launch form', async () => {
    const summary = await summarizeWorkflow('ignored.yml', () => workflow([templatedStep]));
    expect(summary.commands).toEqual(['pi', 'claude']);
    expect(summary.choices).toEqual(['default', 'deep']);
  });
});

function createRuntime() {
  return createTestWorkflowRuntime({
    cwd: workDir,
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { ...process.env },
  });
}
