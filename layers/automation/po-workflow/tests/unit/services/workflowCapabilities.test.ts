import { describe, expect, it } from 'vitest';

import type { Workflow } from '../../../src/schemas/workflowEngine';
import { cloudWorkflowLaunchRefusal } from '../../../src/services/stepExecutor';
import { assertShellCapability, shellDependencies } from '../../../src/services/workflowCapabilities';

const native = {
  commands: { agent: { run: 'agent {{ prompt }}', inProcess: true }, cli: 'cli {{ prompt }}' },
  jobs: {
    write: {
      steps: [
        { name: 'Draft', interactiveRun: [{ command: 'agent' }], prompt: 'Write it.' },
        { name: 'Review', customRun: { prompt: 'Review it.' } },
      ],
    },
  },
} as unknown as Workflow;

const shellBound = {
  commands: { cli: 'cli {{ prompt }}' },
  tools: './tools',
  pre: { services: [{ name: 'api', run: 'serve' }] },
  on: { agent_decision: { steps: [] } },
  jobs: {
    build: {
      if: 'test -f ready',
      tools: './job-tools',
      steps: [
        { name: 'Compile', run: 'make' },
        { name: 'Ask', interactiveRun: 'claude' },
        { name: 'Pick', interactiveRun: [{ command: 'cli' }], prompt: 'Go.' },
        { name: 'Maybe', customRun: { prompt: 'Check.' }, if: 'exit 0' },
      ],
    },
  },
  'child-jobs': { lint: { steps: [{ name: 'Lint', run: 'eslint .' }] } },
} as unknown as Workflow;

describe('shellDependencies', () => {
  it('needs nothing for in-process templates and customRun steps', () => {
    expect(shellDependencies(native)).toEqual([]);
  });

  it('checks the selected graph and prefers native commands unless explicitly overridden', () => {
    const workflow = {
      ...native,
      jobs: { ...shellBound.jobs, pick: { steps: [{ interactiveRun: [{ command: 'cli' }, { command: 'agent' }] }] } },
      'child-jobs': shellBound['child-jobs'],
      repair: shellBound.jobs.build,
    } as Workflow;
    expect(shellDependencies(workflow, { job: 'pick' })).toEqual([]);
    expect(cloudWorkflowLaunchRefusal(workflow, { job: 'pick' })).toBeUndefined();
    expect(cloudWorkflowLaunchRefusal(workflow, { job: 'pick', command: 'cli' })).toContain('interactive CLI');
    expect(() => assertShellCapability(workflow, {}, { job: 'pick', command: 'cli' })).toThrow(
      'shell command template',
    );
  });
  it('names every shell-dependent feature where a reader finds it', () => {
    expect(shellDependencies(shellBound)).toEqual([
      { location: 'jobs.build › Compile', feature: 'shell step' },
      { location: 'jobs.build › Ask', feature: 'interactive shell step' },
      { location: 'jobs.build › Pick', feature: 'shell command template' },
      { location: 'jobs.build › Maybe', feature: 'shell condition' },
      { location: 'jobs.build', feature: 'shell condition' },
      { location: 'jobs.build', feature: 'jobTools' },
      { location: 'workflow', feature: 'jobTools' },
      { location: 'pre › api', feature: 'background service' },
      { location: 'on.agent_decision', feature: 'interactive trigger' },
    ]);
  });
});

describe('assertShellCapability', () => {
  it('refuses a shell-dependent workflow on a host without a shell, with a typed error', () => {
    expect(() => assertShellCapability(shellBound, {})).toThrow(
      expect.objectContaining({ name: 'WorkflowCapabilityError', code: 'WORKFLOW_SHELL_UNAVAILABLE' }),
    );
  });

  it('admits a native workflow without a shell, and anything with one', () => {
    expect(() => assertShellCapability(native, {})).not.toThrow();
    expect(() => assertShellCapability(shellBound, { shell: {} as never })).not.toThrow();
  });
});
