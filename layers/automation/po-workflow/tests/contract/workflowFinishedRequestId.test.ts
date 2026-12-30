import { describe, expect, it } from 'vitest';

import { workflowFinishedRequestId } from '../../src/services/serverRuntime';

describe('workflowFinishedRequestId', () => {
  it('derives a boot-independent id from run identities', () => {
    expect(workflowFinishedRequestId(['run-a'])).toBe('workflow-finished:run-a');
    expect(workflowFinishedRequestId(['run-a', 'run-b'])).toBe('workflow-finished:run-a,run-b');
    expect(workflowFinishedRequestId(['run-a'])).toBe(workflowFinishedRequestId(['run-a']));
  });
});
