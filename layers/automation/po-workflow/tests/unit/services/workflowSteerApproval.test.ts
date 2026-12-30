import { expect, it, vi } from 'vitest';

import { workflowRunApproval, workflowToolsApproval } from '../../../src/services/serverRuntime/api';
import { workflowApprovalPolicies } from '../../../src/services/workflowNamespace';
import type { WorkflowOperations } from '../../../src/services/workflowOperations/type';

it('routes only steer through the same approval and pinned input as the namespace', async () => {
  let help = false;
  const input = { runKey: 'build', expectedRunId: '1', message: 'check', reason: 'skips the tests' };
  const pinned = { ...input, workspace: 'default', expectedStepSessionId: 's' };
  const steerTarget = vi.fn(async () => ({ pinned, label: 'compile' }));
  const { steer } = workflowApprovalPolicies(() => help, { steerTarget } as unknown as WorkflowOperations);
  const direct = workflowRunApproval(steer);
  const action = { ...input, action: 'steer' };
  expect(direct.applies({ action: 'stop' })).toBe(false);
  expect(direct.applies(action)).toBe(true);
  expect(await direct.resolve([action])).toEqual([{ ...pinned, action: 'steer' }]);
  expect(steerTarget).toHaveBeenCalledWith(input);
  expect(await direct.describe({ ...pinned, action: 'steer' })).toEqual(await steer.describe(pinned));
  expect((await steer.describe(pinned)).details).toContainEqual({ label: 'Why', value: 'skips the tests' });
  help = true;
  expect(direct.applies(action)).toBe(false);
  expect(direct.applies(action, { arguments: [action], delegated: true })).toBe(true);
});

it('forwards member metadata and rejects incompatible static approval requirements', () => {
  const policies = workflowApprovalPolicies(() => false, {} as WorkflowOperations);
  const key = vi.fn(() => 'key');
  Object.assign(policies.recover, { conflictKey: key, conflictCode: 'BUSY', correlationId: 'id' });
  const direct = workflowToolsApproval(policies);
  const action = { action: 'recover', runKey: 'r' };
  expect(direct.conflictCode).toBe('BUSY');
  expect(direct.conflictKey(action, [action])).toBe('key');
  expect(key).toHaveBeenCalledWith({ runKey: 'r' }, [{ runKey: 'r' }]);
  expect(direct.correlationId(action, [action])).toBe('id');
  for (const flag of ['ownerOnly', 'verifyDevice']) {
    const changed = { ...policies, abandon: { ...policies.abandon, [flag]: true } };
    expect(() => workflowToolsApproval(changed)).toThrow('Incompatible');
  }
});
