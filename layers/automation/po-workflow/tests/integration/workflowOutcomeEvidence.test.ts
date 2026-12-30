import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkflowOutcomeReader } from '../../src/services/workflowOutcome';
import { WorkflowRegistryService } from '../../src/services/WorkflowRegistryService';
import { closeTestWorkflowStore, createTestWorkflowRuntime, createTestWorkflowStore } from '../helpers/workflowRuntime';

/** Persisted state only: a file database and registries, with no session, owner mount or wake. */
describe('workflow outcome evidence from persisted state', () => {
  let root: string | undefined;
  const open = (file: string, content: string) => {
    const store = createTestWorkflowStore(file);
    const runtime = createTestWorkflowRuntime({
      cwd: tmpdir(),
      homeDirectory: tmpdir(),
      temporaryDirectory: tmpdir(),
      baseEnvironment: {},
      workflowStore: store,
    });
    const registry = new WorkflowRegistryService(runtime, content);
    const reader = createWorkflowOutcomeReader({
      registries: async (runId) => {
        const stored = await store.readRun(runId);
        return stored ? [new WorkflowRegistryService(runtime, stored.authorityId)] : [];
      },
    });
    return { store, registry, reader };
  };

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('waits through an interrupted run and its linked recovery, then reports the final outcome after a reopen', async () => {
    root = mkdtempSync(join(tmpdir(), 'workflow-outcome-'));
    const content = join(root, 'content');
    mkdirSync(content);
    const file = join(root, 'po.db');
    const first = open(file, content);
    const input = {
      displayName: 'Nightly',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
      env: { PO_SESSION_ID: 'owner-session' },
    };
    const run = await first.registry.createRun(input);
    const receipt = first.registry.runRef((await first.registry.readRunEvidence(run.runId))!)!;
    expect(await first.reader.read(receipt)).toEqual({ pending: true });

    await first.registry.markResumable(run, 'released');
    await first.registry.finalizeRun(run, { exitCode: 130, outcome: 'interrupted', stage: 'error' });
    // Interrupted with a resume marker is a wait, never a failure.
    expect(await first.reader.read(receipt)).toEqual({ pending: true });

    const claim = await first.registry.claimRunRecovery(run.workspace, run.runKey);
    await first.registry.adoptRunRecoveryClaim(run.workspace, run.runKey, claim.claimId);
    const recovered = await first.registry.createRun({ ...input, recoveryClaimId: claim.claimId });
    expect(await first.reader.read(receipt)).toEqual({ pending: true });
    expect((await first.registry.readRunEvidence(recovered.runId))?.recoveredFrom).toEqual(receipt);

    await first.registry.finalizeRun(recovered, { exitCode: 0, outcome: 'success', stage: 'completed' });
    expect(await first.reader.read(receipt)).toEqual({ outcome: 'succeeded' });
    await closeTestWorkflowStore(first.store);

    const reopened = open(file, content);
    expect(await reopened.reader.read(receipt)).toEqual({ outcome: 'succeeded' });
    // A receipt naming another owner or key proves nothing.
    expect(await reopened.reader.read({ ...receipt, ownerSessionId: 'someone-else' })).toEqual({ pending: true });
    expect(await reopened.reader.read({ ...receipt, runKey: 'other' })).toEqual({ pending: true });
    await closeTestWorkflowStore(reopened.store);
  });

  it('keeps the result of the receipt’s exact run when a later launch reuses the key', async () => {
    root = mkdtempSync(join(tmpdir(), 'workflow-outcome-'));
    const content = join(root, 'content');
    mkdirSync(content);
    const { store, registry, reader } = open(join(root, 'po.db'), content);
    const input = {
      displayName: 'Reused',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
      env: { PO_SESSION_ID: 'owner-session' },
    };
    const run = await registry.createRun(input);
    const receipt = registry.runRef((await registry.readRunEvidence(run.runId))!)!;
    await registry.finalizeRun(run, { exitCode: 0, outcome: 'success', stage: 'completed' });
    const later = await registry.createRun(input);
    await registry.finalizeRun(later, { exitCode: 1, outcome: 'failed', stage: 'error' });
    expect(await reader.read(receipt)).toEqual({ outcome: 'succeeded' });
    await closeTestWorkflowStore(store);
  });
});
