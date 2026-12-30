import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  PO_WORKFLOW_CONTEXT_CONTRACT,
  PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT,
  PO_WORKFLOW_LAUNCH_CONTRACT,
  PO_WORKFLOW_RUNS_CONTRACT,
  PoWorkflowDefinitionRefSchema,
  PoWorkflowRunRefSchema,
  type PoWorkflowContextService,
} from '../../src/schemas/workflow';
import { PoServerScope } from '../../src/server/serverScope';

describe('workflow contracts', () => {
  it.each(['.github/workflows/build.yml', 'a', '.workflow.yml', 'flows/a..yml'])(
    'accepts a source-relative key: %s',
    (key) => {
      expect(Check(PoWorkflowDefinitionRefSchema, { source: 'repo', key })).toBe(true);
    },
  );

  it.each([
    '',
    '.',
    '..',
    '../other.yml',
    'flows/../other.yml',
    'flows/./a.yml',
    '/tmp/a.yml',
    'C:/a.yml',
    'a\\b.yml',
    'a//b.yml',
    'a/',
    'a\0.yml',
    'flows/\n../other.yml',
    'flows/a\r.yml',
  ])('rejects an unsafe key: %s', (key) => {
    expect(Check(PoWorkflowDefinitionRefSchema, { source: 'repo', key })).toBe(false);
  });

  it('requires exact registration identity, not a reusable run key alone', () => {
    const receipt = { runId: 'uuid', ownerSessionId: 'owner', runKey: 'build', registryWorkspace: 'repo' };
    expect(Check(PoWorkflowRunRefSchema, receipt)).toBe(true);
    expect(Check(PoWorkflowRunRefSchema, { runKey: 'build', registryWorkspace: 'repo' })).toBe(false);
    expect(Check(PoWorkflowRunRefSchema, { ...receipt, runId: '' })).toBe(false);
    expect(Check(PoWorkflowRunRefSchema, { ...receipt, env: { SECRET: 'not a receipt' } })).toBe(false);
    expect(Check(PoWorkflowDefinitionRefSchema, { source: '', key: 'a.yml' })).toBe(false);
  });

  it('leaves workflow context optional and scoped to the step root', async () => {
    const owner = await PoServerScope.open('session');
    const step = await PoServerScope.open('session');
    const context: PoWorkflowContextService = {
      run: { runId: 'uuid', ownerSessionId: 'owner', runKey: 'build', registryWorkspace: 'repo' },
      job: 'build',
      step: 'compile',
      attempt: 1,
      config: { definition: { source: 'repo', key: 'build.yml' }, revision: 'revision', workflow: { jobs: {} } },
      jobEnvironment: { JOB: 'build' },
      stepEnvironment: { JOB: 'build', STEP: 'compile' },
      state: { readConfig: async () => undefined, readState: async () => undefined, subscribe: () => () => undefined },
    };
    const release = await step.bind(PO_WORKFLOW_CONTEXT_CONTRACT, context);
    expect(step.resolve(PO_WORKFLOW_CONTEXT_CONTRACT)).toBe(context);
    expect(owner.resolve(PO_WORKFLOW_CONTEXT_CONTRACT)).toBeUndefined();
    expect(owner.resolve(PO_WORKFLOW_LAUNCH_CONTRACT)).toBeUndefined();
    expect(owner.resolve(PO_WORKFLOW_RUNS_CONTRACT)).toBeUndefined();
    expect(owner.resolve(PO_WORKFLOW_DEFINITION_SOURCES_CONTRACT)).toBeUndefined();
    await release();
    expect(step.resolve(PO_WORKFLOW_CONTEXT_CONTRACT)).toBeUndefined();
    await step.dispose();
    await owner.dispose();
  });
});
