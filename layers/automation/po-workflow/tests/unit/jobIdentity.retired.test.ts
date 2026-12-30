import { describe, expect, it } from 'vitest';

import { assertWorkflowAllocationExecution } from '../../src/services/jobIdentity';

type Workflow = Parameters<typeof assertWorkflowAllocationExecution>[0];
const REFUSAL = 'Workflow allocations cannot activate Help or admin capabilities.';

describe('allocated workflow Help gate', () => {
  it.each(['modes', 'minorModes'])('refuses Help through %s, as a list or a string', (key) => {
    for (const value of [['help'], 'plan, help']) {
      const workflow = { name: 'w', runConfig: { [key]: value }, jobs: {} } as unknown as Workflow;
      expect(() => assertWorkflowAllocationExecution(workflow)).toThrow(REFUSAL);
    }
  });

  it('allows modes that are not Help', () => {
    const workflow = { name: 'w', runConfig: { modes: ['plan'] }, jobs: {} } as unknown as Workflow;
    expect(() => assertWorkflowAllocationExecution(workflow)).not.toThrow();
  });
});
