import { describe, expect, it } from 'vitest';

import type { WorkflowRunRecord } from '../../../src/schemas/workflowEngine';
import { createWorkflowOutcomeReader } from '../../../src/services/workflowOutcome';
import type { WorkflowOutcomeRegistry } from '../../../src/services/workflowOutcome/type';

const record = (runId: string, patch: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord =>
  ({
    runId,
    runKey: 'key',
    workspace: 'ws',
    stage: 'error',
    env: { PO_SESSION_ID: 'owner', PO_WORKFLOW_LAUNCHER_SESSION_ID: 'caller' },
    ...patch,
  }) as WorkflowRunRecord;
const receipt = (runId: string) => ({ runId, ownerSessionId: 'owner', runKey: 'key', registryWorkspace: 'ws' });
const link = (runId: string) => ({ ownerSessionId: 'owner', runKey: 'key', registryWorkspace: 'ws', runId });
const successor = (runId: string, previous: string, patch: Partial<WorkflowRunRecord> = {}) =>
  record(runId, {
    admission: {
      attemptId: 'a',
      admissionId: 'b',
      ownerSessionId: 'owner',
      launcherSessionId: 'caller',
      reason: 'recover',
      previousRun: link(previous),
    },
    ...patch,
  });

function reader(runs: WorkflowRunRecord[], stopped: string[] = []) {
  const registry: WorkflowOutcomeRegistry = {
    readRunEvidence: async (id) => runs.find((run) => run.runId === id),
    readLineageEvidence: async () => runs,
    hasStopRequest: async ({ runId }) => stopped.includes(runId),
    runRef: (item) => ({ ...link(item.runId!), runKey: item.runKey, registryWorkspace: item.workspace }),
  };
  return createWorkflowOutcomeReader({ registries: async () => [registry] });
}
const PENDING = { pending: true };

describe('workflow outcome evidence', () => {
  it('reports a completed run', async () => {
    const runs = [record('a', { stage: 'completed', outcome: 'success' })];
    expect(await reader(runs).read(receipt('a'))).toEqual({ outcome: 'succeeded' });
  });

  it('waits through approval and a pending automatic resume', async () => {
    const parked = record('a', { outcome: 'interrupted', wait: { epoch: 'e' } as never });
    const resuming = record('a', { outcome: 'interrupted', resume: { reason: 'released', at: 'x' } });
    expect(await reader([parked]).read(receipt('a'))).toEqual(PENDING);
    expect(await reader([resuming]).read(receipt('a'))).toEqual(PENDING);
    expect(await reader([record('a', { stage: 'running' })]).read(receipt('a'))).toEqual(PENDING);
  });

  it('follows the recorded recovery link to the final outcome', async () => {
    const runs = [
      record('a', { outcome: 'interrupted', resume: { reason: 'released', at: 'x' } }),
      successor('b', 'a', { stage: 'completed', outcome: 'success' }),
    ];
    expect(await reader(runs).read(receipt('a'))).toEqual({ outcome: 'succeeded' });
  });

  it('ignores a later generation that reuses the run key without a link', async () => {
    const runs = [
      record('a', { outcome: 'interrupted', resume: { reason: 'released', at: 'x' } }),
      record('c', { stage: 'completed', outcome: 'failed' }),
    ];
    expect(await reader(runs).read(receipt('a'))).toEqual(PENDING);
  });

  it('requires a successor to share the owner, workspace and run key', async () => {
    const runs = [
      record('a', { outcome: 'failed' }),
      successor('b', 'a', { stage: 'completed', outcome: 'success', workspace: 'other' }),
    ];
    expect(await reader(runs).read(receipt('a'))).toEqual({ outcome: 'failed' });
  });

  it('refuses ambiguous successors', async () => {
    const runs = [record('a', { outcome: 'failed' }), successor('b', 'a'), successor('c', 'a')];
    expect(await reader(runs).read(receipt('a'))).toEqual(PENDING);
  });

  it('reports a genuine stop as interrupted', async () => {
    const runs = [record('a', { outcome: 'interrupted', wait: { epoch: 'e' } as never })];
    expect(await reader(runs, ['a']).read(receipt('a'))).toEqual({ outcome: 'interrupted' });
    expect(await reader([record('a', { outcome: 'interrupted' })]).read(receipt('a'))).toEqual({
      outcome: 'interrupted',
    });
  });

  it('reports a failed terminal run', async () => {
    expect(await reader([record('a', { outcome: 'failed' })]).read(receipt('a'))).toEqual({ outcome: 'failed' });
  });

  it('is pending for a receipt that does not match ', async () => {
    const runs = [record('a', { stage: 'completed', outcome: 'success' })];
    expect(await reader(runs).read({ ...receipt('a'), runKey: 'other' })).toEqual(PENDING);
    expect(await reader(runs).read(receipt('missing'))).toEqual(PENDING);
  });
});
