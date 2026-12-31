import { resolve } from 'node:path';

import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';

import { WorkflowSchema } from '../../../src/schemas/workflowEngine';
import { validateWorkflowLaunchWithWarnings } from '../../../src/services/workflowLaunchCommand';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import {
  applyWorkflowInputDefaults,
  collectReachableExecution,
  resolveEffectiveRunConfig,
  resolveStepCommand,
  resolveWorkflowChoice,
} from '../../../src/services/workflowSelection';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

describe('workflow selection', () => {
  const choices = { default: {}, entry: {}, step: {}, launch: {} };
  it.each([
    [{ entryChoice: 'entry', stepChoice: 'step', launchChoice: 'launch' }, 'entry'],
    [{ stepChoice: 'step', launchChoice: 'launch' }, 'step'],
    [{ launchChoice: 'launch' }, 'launch'],
    [{}, 'default'],
  ] as const)('resolves %j by precedence', (request, expected) => {
    expect(resolveWorkflowChoice({ ...request, choices })).toMatchObject({ choiceName: expected, warnings: [] });
  });
  it.each(['sensitive input', 'constructor', '__proto__'])('does not echo unknown choices: %s', (entryChoice) => {
    const request = { entryChoice, stepChoice: 'step' };
    expect(resolveWorkflowChoice({ ...request, choices })).toEqual({
      choiceName: 'default',
      choice: {},
      warnings: [{ code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'default' }],
    });
    expect(resolveWorkflowChoice({ ...request, choices: { step: {} } })).toEqual({
      choiceName: undefined,
      choice: undefined,
      warnings: [{ code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'inherited' }],
    });
  });
  it.each(['false', '0', ''])('defaults missing inputs but preserves supplied %j', (value) => {
    expect(applyWorkflowInputDefaults({ a: { default: value }, b: { default: 'other' } }, { b: value })).toEqual({
      a: value,
      b: value,
    });
    const requirements = { triggers: [], inputs: [{ name: 'a', required: true, default: value, options: [value] }] };
    expect(validateWorkflowLaunchWithWarnings(requirements, { inputs: {} }).problems).toEqual([]);
    expect(
      validateWorkflowLaunchWithWarnings(
        { ...requirements, inputs: [{ ...requirements.inputs[0], options: ['other'] }] },
        { inputs: {} },
      ).problems,
    ).toHaveLength(1);
  });
  it('allows local defaults but refuses forced commands and runners across disjoint steps', () => {
    const requirements = { triggers: [], inputs: [], commands: [], runners: [] };
    expect(validateWorkflowLaunchWithWarnings(requirements, { inputs: {}, choice: 'private' })).toEqual({
      problems: [],
      warnings: [{ code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'inherited', location: 'launch.choice' }],
    });
    expect(
      validateWorkflowLaunchWithWarnings(requirements, { inputs: {}, command: 'x', runner: 'y' }).problems,
    ).toHaveLength(2);
  });
  it('uses imported fixture commands and only prefers in-process for omitted selections', async () => {
    const cwd = resolve(import.meta.dirname, '../../../../../../automations/workflows');
    const parser = new WorkflowParserService(
      createTestWorkflowRuntime({ cwd, homeDirectory: cwd, temporaryDirectory: cwd, baseEnvironment: {} }),
    );
    const workflow = await parser.parseWorkflowFile('runner-choice.workflow.yml');
    const refs = workflow.jobs.report.steps[0].interactiveRun;
    if (!Array.isArray(refs)) throw new Error('Expected command references');
    const selection = { offered: [...refs].reverse(), commands: workflow.commands };
    expect(resolveWorkflowChoice({ choices: workflow.choices, launchChoice: 'high' }).choice).toMatchObject({
      thinking: 'high',
    });
    expect(resolveStepCommand(selection)).toMatchObject({ entry: { command: 'terminal' } });
    expect(resolveStepCommand({ ...selection, preferInProcess: true })).toMatchObject({ entry: { command: 'po' } });
    expect(resolveStepCommand({ ...selection, preferInProcess: true, requestedCommand: 'terminal' })).toMatchObject({
      entry: { command: 'terminal' },
    });
    expect(resolveStepCommand({ ...selection, requestedRunner: 'po' })).toMatchObject({ entry: { command: 'po' } });
    for (const overrides of [{ commands: {} }, { requestedCommand: 'unknown' }, { requestedRunner: 'unknown' }])
      expect(resolveStepCommand({ ...selection, ...overrides })).toHaveProperty('error');
  });
  it('merges config without overriding explicit preset or profile', () => {
    const settings = {
      stepRunConfig: { model: 'step', profile: 'specific' },
      entryRunConfig: { model: 'entry', thinking: 'low' },
      choiceRunConfig: { model: 'choice' },
      profile: 'launch',
      implicitStepPreset: 'trusted',
    };
    expect(resolveEffectiveRunConfig(settings)).toEqual({
      runConfig: { profile: 'specific', model: 'choice', thinking: 'low', preset: 'trusted' },
      warnings: [{ code: 'WORKFLOW_IMPLICIT_PRESET', resolution: 'implicit-preset' }],
    });
    expect(resolveEffectiveRunConfig({ ...settings, entryRunConfig: { preset: 'named' } })).toMatchObject({
      runConfig: { preset: 'named' },
      warnings: [],
    });
  });
  it('retains hooks and transitive dependencies, narrowing only known jobs', () => {
    const block = { steps: [{ run: 'true' }] };
    const workflow = S.decodeUnknownSync(WorkflowSchema)({
      pre: block,
      post: block,
      jobs: { a: block, b: { ...block, needs: 'a' }, c: { ...block, needs: ['b'] }, unused: block },
      repair: block,
      'child-jobs': { child: block },
    });
    const result = collectReachableExecution(workflow, { job: 'c' });
    expect(Object.keys(result.jobs)).toEqual(['a', 'b', 'c']);
    expect(result).toMatchObject({ pre: block, post: block, repair: undefined, 'child-jobs': undefined });
    expect(collectReachableExecution(workflow, { job: 'unknown' }).jobs).toEqual(workflow.jobs);
  });
});
