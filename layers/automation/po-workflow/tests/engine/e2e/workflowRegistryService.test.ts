import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
/// <reference types="node" />
/**
 * E2E tests for WorkflowRegistryService
 *
 * Tests workspace resolution, staged run directories, and resume behavior.
 */
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { Clock, Effect, Exit, FiberMap, Layer, Ref, Schedule, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkflowCapacityError } from '../../../src/dataTypes/WorkflowCapacityError';
import { WorkflowReferenceError } from '../../../src/dataTypes/WorkflowReferenceError';
import { WorkflowRunConflictError } from '../../../src/dataTypes/WorkflowRunConflictError';
import type { WorkflowRunHandle } from '../../../src/schemas/workflowEngine';
import { findResumableRuns } from '../../../src/services/runResume';
import { WorkflowContentService } from '../../../src/services/workflowContent';
import { WorkflowRegistry, WorkflowRuntimeEnv } from '../../../src/services/workflowLayers';
import {
  WorkflowRegistryCoordinatorLayer,
  WorkflowRegistryLayer,
  WorkflowRegistryService,
  createWorkflowRegistryCoordinator,
  makeWorkflowRegistryCoordinator,
} from '../../../src/services/WorkflowRegistryService';
import type { WorkflowRuntimeContext } from '../../../src/services/workflowRuntime/type';
import type { WorkflowStorePort } from '../../../src/services/workflowStore/type';
import { createTestWorkflowRuntime, createTestWorkflowStore, patchRunRecord } from '../../helpers/workflowRuntime';

const TEST_HOME = resolve(tmpdir(), `workflow-registry-tests-${process.pid}`);

describe('WorkflowRegistryService E2E', () => {
  let store: WorkflowStorePort;
  let runtime: WorkflowRuntimeContext;
  let registry: WorkflowRegistryService;

  const readRecord = (handle: Pick<WorkflowRunHandle, 'runId'>) => registry.readRunRecordById(handle.runId);
  const updateRunRecord = (handle: Pick<WorkflowRunHandle, 'runId'>, values: Record<string, unknown>) =>
    patchRunRecord(registry, handle.runId, values);

  // Every test starts from an empty database as well as an empty content root.
  beforeEach(() => {
    rmSync(TEST_HOME, { recursive: true, force: true });
    mkdirSync(TEST_HOME, { recursive: true });
    store = createTestWorkflowStore();
    runtime = createTestWorkflowRuntime({
      cwd: tmpdir(),
      homeDirectory: tmpdir(),
      temporaryDirectory: tmpdir(),
      baseEnvironment: {},
      workflowStore: store,
    });
    registry = new WorkflowRegistryService(runtime, TEST_HOME);
  });

  afterEach(() => {
    rmSync(TEST_HOME, { recursive: true, force: true });
  });

  it('should create a running workflow directory in the default workspace', async () => {
    const run = await registry.createRun({
      displayName: 'My Workflow',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
    });

    expect(run.workspace).toBe('default');
    expect(run.runKey).toBe('my-workflow');
    expect(run.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(existsSync(run.runDir)).toBe(true);
    expect((await readRecord(run)).stage).toBe('running');
  });

  it('should finalize a run into completed stage', async () => {
    const run = await registry.createRun({
      displayName: 'Completed Workflow',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
      workspace: 'agiflow',
    });

    const finalized = await registry.finalizeRun(run, {
      exitCode: 0,
      outcome: 'success',
      stage: 'completed',
    });

    expect(finalized.runDir).toBe(run.runDir);
    expect(existsSync(finalized.runDir)).toBe(true);
    expect(await readRecord(finalized)).toMatchObject({ outcome: 'success', stage: 'completed' });
  });

  it('sweeps the bytes of unreferenced versions when a run completes, keeping heads and pins', async () => {
    const run = await registry.createRun({ displayName: 'Swept', dryRun: false, workflowPath: '/tmp/test.yml' });
    const content = new WorkflowContentService(runtime);
    const target = { runId: run.runId, runDir: run.runDir };
    const seal = async (path: string, body: string) => {
      writeFileSync(resolve(run.runDir, path), body);
      return (await content.seal(target, [{ path, kind: 'file' }]))[0]!;
    };
    const replaced = await seal('report.md', 'first\n');
    const pinned = await seal('notes.md', 'reviewed\n');
    const head = await seal('report.md', 'second\n');
    await seal('notes.md', 'later\n');
    await store.pinArtifactVersions([{ versionId: pinned.versionId, kind: 'acceptance', owner: 'lead' }]);

    // An error run may still be recovered, so nothing is swept before the run completes.
    await registry.finalizeRun(run, { exitCode: 0, outcome: 'success', stage: 'completed' });

    const versions = await store.listArtifactVersions(run.runId);
    expect(versions.filter((version) => version.swept).map((version) => version.versionId)).toEqual([
      replaced.versionId,
    ]);
    expect(existsSync(resolve(run.runDir, replaced.objectKey!))).toBe(false);
    expect(new TextDecoder().decode(await content.read(run.runDir, pinned))).toBe('reviewed\n');
    expect(new TextDecoder().decode(await content.read(run.runDir, head))).toBe('second\n');
  });
  it.each(['released', 'host_shutdown'] as const)('keeps the cursor job and resume marker on %s', async (reason) => {
    const input = { displayName: 'Resumable', dryRun: false, workflowPath: '/tmp/test.yml' };
    const run = await registry.createRun(input);
    await registry.updateExecutionCursor(run, { job: 'build', phase: 'job' });
    await registry.markResumable(run, reason);
    const finalized = await registry.finalizeRun(run, {
      exitCode: 130,
      failedJob: 'earlier-job',
      outcome: 'interrupted',
      stage: 'error',
    });
    expect(await readRecord(finalized)).toMatchObject({
      failedJob: 'build',
      outcome: 'interrupted',
      resume: { reason, at: expect.any(String) },
    });
    const claim = await registry.claimRunRecovery(run.workspace, run.runKey);
    await registry.adoptRunRecoveryClaim(run.workspace, run.runKey, claim.claimId);
    const promoted = await registry.createRun({ ...input, recoveryClaimId: claim.claimId });
    expect((await readRecord(promoted)).resume).toBeUndefined();
  });

  it.each(
    (['released', 'host_shutdown'] as const).flatMap((reason) =>
      (['paused', 'stop requested'] as const).map((state) => ({ reason, state })),
    ),
  )('finalizes a $state run interrupted without resume on $reason', async ({ reason, state }) => {
    const run = await registry.createRun({ displayName: 'Paused', dryRun: false, workflowPath: '/tmp/test.yml' });
    if (state === 'paused') await registry.updateExecutionState(run, 'paused');
    else await registry.requestStop(run.workspace, run.runKey, 'person stopped', run.runId);
    await registry.markResumable(run, reason);
    const finalized = await registry.finalizeRun(run, { exitCode: 130, outcome: 'interrupted', stage: 'error' });
    const record = await readRecord(finalized);
    expect(record.outcome).toBe('interrupted');
    expect(record.resume).toBeUndefined();
  });

  it('applies a racing cursor update and resume marker without losing either', async () => {
    const run = await registry.createRun({ displayName: 'Racing', dryRun: false, workflowPath: '/tmp/test.yml' });
    await Promise.all([registry.updateExecutionCursor(run, { job: 'build' }), registry.markResumable(run, 'released')]);
    await registry.updateExecutionCursor(run, { stepName: 'compile' });
    expect(await readRecord(run)).toMatchObject({
      executionCursor: { job: 'build', stepName: 'compile' },
      resume: { reason: 'released' },
    });
  });

  it('refuses to mark a replacement generation resumable', async () => {
    const input = { displayName: 'Fenced', dryRun: false, workflowPath: '/tmp/test.yml' };
    const previous = await registry.createRun(input);
    await registry.finalizeRun(previous, { exitCode: 1, outcome: 'failed', stage: 'error' });
    const claim = await registry.claimRunRecovery(previous.workspace, previous.runKey);
    await registry.adoptRunRecoveryClaim(previous.workspace, previous.runKey, claim.claimId);
    const run = await registry.createRun({ ...input, recoveryClaimId: claim.claimId });
    await expect(registry.markResumable(previous, 'released')).rejects.toThrow('no longer controllable');
    expect((await readRecord(run)).resume).toBeUndefined();
  });

  it('should resume a completed run back into running while preserving context', async () => {
    const initialRun = await registry.createRun({
      displayName: 'Reusable Workflow',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
    });
    writeFileSync(initialRun.contextPath, 'saved context', 'utf-8');
    await registry.finalizeRun(initialRun, {
      exitCode: 0,
      outcome: 'success',
      stage: 'completed',
    });

    const resumedRun = await registry.createRun({
      displayName: 'Reusable Workflow',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
    });

    expect(resumedRun.runKey).toBe(initialRun.runKey);
    expect(resumedRun.runId).not.toBe(initialRun.runId);
    expect(readFileSync(resumedRun.contextPath, 'utf-8')).toBe('saved context');
    expect(resumedRun.runDir).toBe(initialRun.runDir);
  });

  it('should never promote an error run without a recovery claim', async () => {
    const run = await registry.createRun({
      displayName: 'Failed Workflow',
      dryRun: false,
      workflowPath: '/tmp/failed.yml',
      workspace: 'agiflow',
    });
    await registry.finalizeRun(run, { exitCode: 1, outcome: 'failed', stage: 'error' });

    await expect(
      registry.createRun({
        displayName: 'Failed Workflow',
        dryRun: false,
        workflowPath: '/tmp/failed.yml',
        workspace: 'agiflow',
      }),
    ).rejects.toThrow('claim is required');
  });

  it('should reject a second running workflow with the same display name in one workspace', async () => {
    await registry.createRun({
      displayName: 'Active Workflow',
      dryRun: false,
      workflowPath: '/tmp/test.yml',
      workspace: 'boomlink',
    });

    await expect(
      registry.createRun({
        displayName: 'Active Workflow',
        dryRun: false,
        workflowPath: '/tmp/test.yml',
        workspace: 'boomlink',
      }),
    ).rejects.toBeInstanceOf(WorkflowRunConflictError);
  });

  it('should reconcile a stale running workflow but require an explicit recovery claim to replay it', async () => {
    await registry.createRun({
      displayName: 'Recoverable Workflow',
      dryRun: false,
      pid: 999_999,
      workflowPath: '/tmp/recoverable.yml',
      workspace: 'boomlink',
    });

    await registry.reconcileStaleRuns('boomlink');
    const claim = await registry.claimRunRecovery('boomlink', 'recoverable-workflow');
    await registry.adoptRunRecoveryClaim('boomlink', 'recoverable-workflow', claim.claimId);
    const resumedRun = await registry.createRun({
      displayName: 'Recoverable Workflow',
      dryRun: false,
      recoveryClaimId: claim.claimId,
      workflowPath: '/tmp/recoverable.yml',
      workspace: 'boomlink',
    });
    const resumedRecord = await readRecord(resumedRun);

    expect(resumedRun.runDir).toContain('/workspaces/boomlink/runs/');
    expect(resumedRecord.stage).toBe('running');
    expect(resumedRecord.pid).toBe(process.pid);
  });

  it('should preserve the active cursor job when reconciling a stale workflow', async () => {
    const run = await registry.createRun({
      displayName: 'Interrupted Workflow',
      dryRun: false,
      pid: 999_999,
      workflowPath: '/tmp/interrupted.yml',
      workspace: 'agiflow',
    });
    await updateRunRecord(run, {
      executionCursor: {
        executionGeneration: 1,
        job: 'ui-fidelity',
        phase: 'job',
        resumeMode: 'replay-current',
        revision: 1,
      },
    });

    await registry.reconcileStaleRuns('agiflow');

    const record = await registry.readRunByKey('agiflow', 'error', run.runKey);
    expect(record.failedJob).toBe('ui-fidelity');
    expect(record.outcome).toBe('interrupted');
  });

  it('should write a stop request for a running workflow', async () => {
    const run = await registry.createRun({
      displayName: 'Stoppable Workflow',
      dryRun: false,
      workflowPath: '/tmp/stoppable.yml',
      workspace: 'agiflow',
    });

    const request = await registry.requestStop('agiflow', run.runKey, 'manual stop', run.runId);

    expect(request.reason).toBe('manual stop');
    expect(await registry.hasStopRequest(run)).toBe(true);
    expect((await store.readRun(run.runId))?.state).toMatchObject({ stop: { reason: 'manual stop' } });
  });

  it('should persist idempotent pause and resume control requests with revisions', async () => {
    const run = await registry.createRun({
      displayName: 'Pausable Workflow',
      dryRun: false,
      workflowPath: '/tmp/pausable.yml',
      workspace: 'agiflow',
    });

    const pause = await registry.requestPause('agiflow', run.runKey, 'inspect', run.runId);
    const duplicatePause = await registry.requestPause('agiflow', run.runKey, 'ignored', run.runId);
    expect(duplicatePause).toEqual(pause);
    expect(await readRecord(run)).toMatchObject({
      executionState: 'pause_requested',
      executionCursor: { requestId: pause.requestId, revision: 1 },
    });

    const pausedRecord = await readRecord(run);
    await registry.updateExecutionState(run, 'paused', {
      ...pausedRecord.executionCursor,
      executionGeneration: 1,
      phase: 'step',
      resumeMode: 'replay-current',
      revision: 2,
    });
    const resume = await registry.requestResume('agiflow', run.runKey, run.runId);
    const duplicateResume = await registry.requestResume('agiflow', run.runKey, run.runId);
    expect(duplicateResume).toEqual(resume);
    expect(resume.revision).toBe(2);
    expect(await readRecord(run)).toMatchObject({
      executionState: 'resume_requested',
      executionCursor: { requestId: resume.requestId, revision: 3 },
    });

    const resumedRecord = await readRecord(run);
    await registry.updateExecutionState(run, 'running', {
      ...resumedRecord.executionCursor,
      executionGeneration: 1,
      phase: 'step',
      resumeMode: 'replay-current',
      revision: 4,
    });
    expect(await registry.requestResume('agiflow', run.runKey, run.runId)).toEqual(resume);
  });

  it('should reject pause requests once finalization has started', async () => {
    const run = await registry.createRun({
      displayName: 'Finalizing Workflow',
      dryRun: false,
      workflowPath: '/tmp/finalizing.yml',
      workspace: 'agiflow',
    });

    await registry.markFinalizing(run);

    await expect(registry.requestPause('agiflow', run.runKey, undefined, run.runId)).rejects.toThrow(
      'Workflow is finalizing',
    );
    await expect(registry.requestStop('agiflow', run.runKey, undefined, run.runId)).resolves.toMatchObject({
      requestedAt: expect.any(String),
    });
  });

  it('should reject resume for a reused run key after the old run is terminal', async () => {
    const firstRun = await registry.createRun({
      displayName: 'Reused Workflow',
      dryRun: false,
      workflowPath: '/tmp/reused.yml',
      workspace: 'agiflow',
    });
    await registry.requestPause('agiflow', firstRun.runKey, undefined, firstRun.runId);
    await registry.finalizeRun(firstRun, { exitCode: 130, outcome: 'interrupted', stage: 'error' });
    const claim = await registry.claimRunRecovery('agiflow', firstRun.runKey);
    await registry.adoptRunRecoveryClaim('agiflow', firstRun.runKey, claim.claimId);
    const secondRun = await registry.createRun({
      displayName: 'Reused Workflow',
      dryRun: false,
      recoveryClaimId: claim.claimId,
      workflowPath: '/tmp/reused.yml',
      workspace: 'agiflow',
    });

    expect(secondRun.runId).not.toBe(firstRun.runId);
    await expect(registry.requestResume('agiflow', secondRun.runKey, secondRun.runId)).rejects.toThrow(
      'Workflow is not paused',
    );
  });

  it('should bind lifecycle controls to the authorized run generation', async () => {
    const run = await registry.createRun({
      displayName: 'Generation Bound Workflow',
      dryRun: false,
      workflowPath: '/tmp/generation-bound.yml',
      workspace: 'agiflow',
    });
    const previousRunId = '00000000-0000-4000-8000-000000000000';

    await expect(registry.requestPause('agiflow', run.runKey, undefined, previousRunId)).rejects.toThrow(
      'Workflow run ownership changed',
    );
    await expect(registry.requestResume('agiflow', run.runKey, previousRunId)).rejects.toThrow(
      'Workflow run ownership changed',
    );
    await expect(registry.requestStop('agiflow', run.runKey, undefined, previousRunId)).rejects.toThrow(
      'Workflow run ownership changed',
    );
    expect(await registry.hasStopRequest(run)).toBe(false);
    expect(await registry.readPauseRequest(run)).toBeNull();
  });

  it('should grant exactly one concurrent recovery claim', async () => {
    const run = await registry.createRun({
      displayName: 'Claimed Recovery',
      dryRun: false,
      workflowPath: '/tmp/claimed-recovery.yml',
      workspace: 'agiflow',
    });
    await registry.finalizeRun(run, { exitCode: 1, failedJob: 'build', outcome: 'failed', stage: 'error' });

    const claims = await Promise.allSettled([
      registry.claimRunRecovery('agiflow', run.runKey, 'replacement-1'),
      registry.claimRunRecovery('agiflow', run.runKey, 'replacement-2'),
    ]);

    expect(claims.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(claims.filter((result) => result.status === 'rejected')).toHaveLength(1);
  });

  it('should adopt a delegated recovery claim once and preserve its owner', async () => {
    const run = await registry.createRun({
      displayName: 'Delegated Recovery',
      dryRun: false,
      workflowPath: '/tmp/delegated-recovery.yml',
      workspace: 'agiflow',
    });
    await registry.finalizeRun(run, { exitCode: 1, failedJob: 'build', outcome: 'failed', stage: 'error' });
    const claim = await registry.claimRunRecovery('agiflow', run.runKey, 'replacement-session');

    await expect(registry.adoptRunRecoveryClaim('agiflow', run.runKey, 'forged-claim')).rejects.toThrow(
      'not authorized',
    );
    await expect(registry.adoptRunRecoveryClaim('agiflow', run.runKey, claim.claimId)).resolves.toMatchObject({
      claimId: claim.claimId,
      ownerSessionId: 'replacement-session',
    });
    await expect(registry.adoptRunRecoveryClaim('agiflow', run.runKey, claim.claimId)).rejects.toThrow(
      'already adopted',
    );
  });

  it('should require the exact adopted claim when promoting a claimed failure', async () => {
    const run = await registry.createRun({
      displayName: 'Exact Claim Recovery',
      dryRun: false,
      workflowPath: '/tmp/exact-claim-recovery.yml',
      workspace: 'agiflow',
    });
    await registry.finalizeRun(run, { exitCode: 1, failedJob: 'build', outcome: 'failed', stage: 'error' });
    const claim = await registry.claimRunRecovery('agiflow', run.runKey, 'replacement-session');

    await expect(
      registry.createRun({
        displayName: 'Exact Claim Recovery',
        dryRun: false,
        workflowPath: '/tmp/exact-claim-recovery.yml',
        workspace: 'agiflow',
      }),
    ).rejects.toThrow('claim is required');
    await expect(
      registry.createRun({
        displayName: 'Exact Claim Recovery',
        dryRun: false,
        recoveryClaimId: 'forged-claim',
        workflowPath: '/tmp/exact-claim-recovery.yml',
        workspace: 'agiflow',
      }),
    ).rejects.toThrow('not authorized');
    await expect(
      registry.createRun({
        displayName: 'Exact Claim Recovery',
        dryRun: false,
        recoveryClaimId: claim.claimId,
        workflowPath: '/tmp/exact-claim-recovery.yml',
        workspace: 'agiflow',
      }),
    ).rejects.toThrow('was not adopted');

    await registry.adoptRunRecoveryClaim('agiflow', run.runKey, claim.claimId);
    await expect(
      registry.createRun({
        displayName: 'Exact Claim Recovery',
        dryRun: false,
        recoveryClaimId: claim.claimId,
        workflowPath: '/tmp/exact-claim-recovery.yml',
        workspace: 'agiflow',
      }),
    ).resolves.toMatchObject({ runKey: run.runKey, workspace: 'agiflow' });
  });

  it('should reclaim an abandoned unadopted recovery claim', async () => {
    const reclaimingRegistry = new WorkflowRegistryService(runtime, TEST_HOME, 0);
    const run = await reclaimingRegistry.createRun({
      displayName: 'Abandoned Recovery',
      dryRun: false,
      workflowPath: '/tmp/abandoned-recovery.yml',
      workspace: 'agiflow',
    });
    await reclaimingRegistry.finalizeRun(run, {
      exitCode: 1,
      failedJob: 'build',
      outcome: 'failed',
      stage: 'error',
    });
    const abandoned = await reclaimingRegistry.claimRunRecovery('agiflow', run.runKey, 'dead-session');

    const replacement = await reclaimingRegistry.claimRunRecovery('agiflow', run.runKey, 'replacement-session');

    expect(replacement.claimId).not.toBe(abandoned.claimId);
    expect(replacement.ownerSessionId).toBe('replacement-session');
  });

  it('should reclaim a fresh claim when its adopter process is dead', async () => {
    const reclaimingRegistry = new WorkflowRegistryService(runtime, TEST_HOME);
    const run = await reclaimingRegistry.createRun({
      displayName: 'Dead Adopted Recovery',
      dryRun: false,
      workflowPath: '/tmp/dead-adopted-recovery.yml',
      workspace: 'agiflow',
    });
    await reclaimingRegistry.finalizeRun(run, {
      exitCode: 1,
      failedJob: 'build',
      outcome: 'failed',
      stage: 'error',
    });
    const abandoned = await reclaimingRegistry.claimRunRecovery('agiflow', run.runKey, 'dead-session');
    await reclaimingRegistry.adoptRunRecoveryClaim('agiflow', run.runKey, abandoned.claimId);
    const processProbe = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === process.pid) {
        const error = new Error('No such process') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      }
      return true;
    });

    try {
      const replacement = await reclaimingRegistry.claimRunRecovery('agiflow', run.runKey, 'replacement-session');

      expect(replacement.claimId).not.toBe(abandoned.claimId);
      expect(replacement.ownerSessionId).toBe('replacement-session');
    } finally {
      processProbe.mockRestore();
    }
  });

  it('should preserve a live adopted recovery claim even after its claim lease expires', async () => {
    const reclaimingRegistry = new WorkflowRegistryService(runtime, TEST_HOME, 0);
    const run = await reclaimingRegistry.createRun({
      displayName: 'Live Adopted Recovery',
      dryRun: false,
      workflowPath: '/tmp/live-adopted-recovery.yml',
      workspace: 'agiflow',
    });
    await reclaimingRegistry.finalizeRun(run, {
      exitCode: 1,
      failedJob: 'build',
      outcome: 'failed',
      stage: 'error',
    });
    const claim = await reclaimingRegistry.claimRunRecovery('agiflow', run.runKey, 'replacement-session');
    await reclaimingRegistry.adoptRunRecoveryClaim('agiflow', run.runKey, claim.claimId);

    await expect(reclaimingRegistry.claimRunRecovery('agiflow', run.runKey, 'competing-session')).rejects.toThrow(
      'already claimed',
    );
  });

  it('should release a failed claim and consume an adopted claim when replay promotes the run', async () => {
    const run = await registry.createRun({
      displayName: 'Released Recovery',
      dryRun: false,
      workflowPath: '/tmp/released-recovery.yml',
      workspace: 'agiflow',
    });
    await registry.finalizeRun(run, { exitCode: 1, failedJob: 'build', outcome: 'failed', stage: 'error' });
    const first = await registry.claimRunRecovery('agiflow', run.runKey, 'replacement-session');
    await registry.releaseRunRecoveryClaim('agiflow', run.runKey, first.claimId);
    const second = await registry.claimRunRecovery('agiflow', run.runKey, 'replacement-session');
    await registry.adoptRunRecoveryClaim('agiflow', run.runKey, second.claimId);

    const replay = await registry.createRun({
      displayName: 'Released Recovery',
      dryRun: false,
      recoveryClaimId: second.claimId,
      workflowPath: '/tmp/released-recovery.yml',
      workspace: 'agiflow',
    });
    expect(replay.runId).not.toBe(run.runId);
    await registry.finalizeRun(replay, { exitCode: 1, failedJob: 'build', outcome: 'failed', stage: 'error' });
    const third = await registry.claimRunRecovery('agiflow', run.runKey);
    expect(third.claimId).not.toBe(second.claimId);
  });

  it('carries spent recoveries to each recovered generation and never lowers them', async () => {
    const input = { displayName: 'Counted', dryRun: false, workflowPath: '/tmp/counted.yml', workspace: 'agiflow' };
    const recoverWith = async (recoveries?: number) => {
      const claim = await registry.claimRunRecovery('agiflow', 'counted');
      await registry.adoptRunRecoveryClaim('agiflow', 'counted', claim.claimId);
      const run = await registry.createRun({ ...input, recoveryClaimId: claim.claimId, recoveries });
      await registry.finalizeRun(run, { exitCode: 1, failedJob: 'build', outcome: 'failed', stage: 'error' });
      return (await readRecord(run)).recoveries;
    };
    const first = await registry.createRun(input);
    await registry.finalizeRun(first, { exitCode: 1, failedJob: 'build', outcome: 'failed', stage: 'error' });
    expect(await recoverWith(1)).toBe(1);
    // A replay that passes no count, such as a restart, keeps what the run already spent.
    expect(await recoverWith(undefined)).toBe(1);
    expect(await recoverWith(0)).toBe(1);
    expect(await recoverWith(2)).toBe(2);
    // A fresh launch of a completed run key starts its own count.
    const claim = await registry.claimRunRecovery('agiflow', 'counted');
    await registry.adoptRunRecoveryClaim('agiflow', 'counted', claim.claimId);
    const done = await registry.createRun({ ...input, recoveryClaimId: claim.claimId });
    await registry.finalizeRun(done, { exitCode: 0, outcome: 'success', stage: 'completed' });
    expect((await readRecord(await registry.createRun(input))).recoveries).toBeUndefined();
  });

  it('shares a revision poll across registries and retires it with the last listener', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const runExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          let revision = 1;
          const read = vi.fn(async (_runId: string) => revision);
          const counted = new Proxy(store, {
            get(target, key) {
              return key === 'readRunRevision' ? read : Reflect.get(target, key);
            },
          });
          const watched: WorkflowRuntimeContext = {
            ...runtime,
            workflowStore: () => counted,
            invocation: {
              runExit: (program, options) => runExit(Effect.provideService(program, Clock.Clock, clock), options),
            },
          };
          const coordinator = createWorkflowRegistryCoordinator();
          const first = new WorkflowRegistryService(watched, TEST_HOME, undefined, { coordinator });
          const second = new WorkflowRegistryService(watched, TEST_HOME, undefined, { coordinator });
          const listener = vi.fn();
          const leave = first.watchRun('a', listener);
          const release = second.watchRun('a', listener);
          const other = vi.fn();
          const leaveOther = first.watchRun('b', other);
          try {
            yield* clock.adjust(249);
            expect(read.mock.calls).toEqual([['a'], ['b']]);
            revision++;
            yield* clock.adjust(1);
            expect(read).toHaveBeenCalledTimes(4);
            expect(listener).toHaveBeenCalledTimes(2);
            expect(other).toHaveBeenCalledOnce();
            leave();
            leaveOther();
            revision++;
            yield* clock.adjust(250);
            expect(read).toHaveBeenCalledTimes(5);
            expect(listener).toHaveBeenCalledTimes(3);
            release();
            const restart = first.watchRun('a', listener);
            leave();
            release();
            yield* clock.adjust(250);
            restart();
            expect(read).toHaveBeenCalledTimes(7);
            yield* clock.adjust(1000);
            expect(read).toHaveBeenCalledTimes(7);
          } finally {
            leave();
            release();
            leaveOther();
          }
        }),
      ),
    );
  });

  it('hands shared polling to a replacement generation without losing a remote write', async () => {
    const retirement = new AbortController();
    let revision = 1;
    const read = vi.fn(async () => revision);
    const shared = new Proxy(store, {
      get: (target, key) => (key === 'readRunRevision' ? read : Reflect.get(target, key)),
    });
    const coordinator = createWorkflowRegistryCoordinator();
    const replacement = new WorkflowRegistryService({ ...runtime, workflowStore: () => shared }, TEST_HOME, undefined, {
      coordinator,
    });
    const old = new WorkflowRegistryService(
      {
        ...runtime,
        workflowStore: () => shared,
        invocation: {
          runExit: (program, options) =>
            Effect.runPromiseExit(program, { signal: AbortSignal.any([retirement.signal, options!.signal!]) }),
        },
      },
      TEST_HOME,
      undefined,
      { coordinator },
    );
    const previous = vi.fn();
    const current = vi.fn();
    const leave = old.watchRun('reload', previous);
    const release = replacement.watchRun('reload', current);
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      revision++;
      retirement.abort();
      await vi.waitFor(() => expect(current).toHaveBeenCalledOnce());
      expect(previous).not.toHaveBeenCalled();
    } finally {
      leave();
      release();
    }
  });

  it('detects a write through a separate store handle without broadcasting a local write', async () => {
    const run = await registry.createRun({ displayName: 'Remote', dryRun: false, workflowPath: '/tmp/remote.yml' });
    const remote = new Proxy(store, {});
    const reader = new WorkflowRegistryService({ ...runtime, workflowStore: () => remote }, TEST_HOME);
    const local = vi.fn();
    const changed = vi.fn();
    const unsubscribe = reader.watchRuns(local);
    const leave = reader.watchRun(run.runId, changed);
    try {
      await registry.requestStop(undefined, run.runKey, 'stop', run.runId);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      expect(local).not.toHaveBeenCalled();
    } finally {
      leave();
      unsubscribe();
    }
  });

  it('writes a throwing listener to stderr without failing the committed write', async () => {
    const writeStderr = vi.fn();
    const logged = new WorkflowRegistryService(
      { ...runtime, workflowHost: { ...runtime.workflowHost, writeStderr } },
      TEST_HOME,
    );
    const run = await logged.createRun({ displayName: 'Watched', dryRun: false, workflowPath: '/tmp/watched.yml' });
    const after = vi.fn();
    const stopFirst = logged.watchRun(run.runId, () => {
      throw new Error('listener broke');
    });
    const stopSecond = logged.watchRun(run.runId, after);
    try {
      await logged.requestStop(undefined, run.runKey, 'stop', run.runId);
      expect(writeStderr).toHaveBeenCalledWith(expect.stringContaining('listener failed: listener broke'));
      expect(after).toHaveBeenCalled();
      expect(await logged.hasStopRequest(run)).toBe(true);
    } finally {
      stopFirst();
      stopSecond();
    }
  });
  it('should reject stop requests for missing running workflows with a typed WorkflowReferenceError', async () => {
    await expect(
      registry.requestStop('agiflow', 'missing-workflow', undefined, '00000000-0000-4000-8000-000000000000'),
    ).rejects.toBeInstanceOf(WorkflowReferenceError);
  });

  it('tracks revision handoff across overlapping scoped coordinator polls under TestClock', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const scoped = yield* makeWorkflowRegistryCoordinator;
          let revision = 1;
          const delivered: number[] = [];
          const makePoll = (revRef: {
            readonly get: Effect.Effect<number | undefined>;
            readonly set: (next: number | undefined) => Effect.Effect<void>;
          }) =>
            Effect.gen(function* () {
              const current = revision;
              const previous = yield* revRef.get;
              if (previous !== undefined && current !== previous) delivered.push(current);
              yield* revRef.set(current);
            }).pipe(Effect.repeat(Schedule.spaced(250)));

          yield* Effect.provideService(scoped.startScopedPoll(store, 'handoff', makePoll), Clock.Clock, clock);
          yield* clock.adjust(0);
          expect(yield* scoped.readRevision(store, 'handoff')).toBe(1);
          expect(delivered).toEqual([]);

          // Write happens between retiring generation 1 and starting generation 2.
          revision = 2;
          yield* Effect.provideService(scoped.startScopedPoll(store, 'handoff', makePoll), Clock.Clock, clock);
          yield* clock.adjust(0);
          expect(yield* scoped.readRevision(store, 'handoff')).toBe(2);
          expect(delivered).toEqual([2]);

          revision = 3;
          yield* clock.adjust(249);
          expect(delivered).toEqual([2]);
          yield* clock.adjust(1);
          expect(delivered).toEqual([2, 3]);

          yield* scoped.stopScopedPoll(store, 'handoff');
          revision = 4;
          yield* clock.adjust(1000);
          expect(delivered).toEqual([2, 3]);
        }),
      ),
    );
  });

  it('wires real startPoll to scoped FiberMap, revisions Ref, and WorkflowRegistryLayer without leaking', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const runExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          const scoped = yield* makeWorkflowRegistryCoordinator;
          let revision = 1;
          const read = vi.fn(async () => revision);
          const watchedStore = new Proxy(store, {
            get: (target, key) => (key === 'readRunRevision' ? read : Reflect.get(target, key)),
          });
          const watchedRuntime: WorkflowRuntimeContext = {
            ...runtime,
            workflowStore: () => watchedStore,
            invocation: {
              runExit: (program, options) => runExit(Effect.provideService(program, Clock.Clock, clock), options),
            },
          };
          const service = new WorkflowRegistryService(watchedRuntime, TEST_HOME, undefined, {
            coordinator: scoped.coordinator,
          });
          const listener = vi.fn();
          const leave = service.watchRun('scoped-a', listener);
          try {
            yield* clock.adjust(0);
            expect(read).toHaveBeenCalledTimes(1);
            expect(yield* scoped.readRevision(watchedStore, 'scoped-a')).toBe(1);
            expect(yield* FiberMap.size(scoped.fibers)).toBe(1);

            revision = 2;
            yield* clock.adjust(249);
            expect(listener).not.toHaveBeenCalled();
            yield* clock.adjust(1);
            expect(listener).toHaveBeenCalledTimes(1);
            expect(yield* scoped.readRevision(watchedStore, 'scoped-a')).toBe(2);
          } finally {
            leave();
          }
          yield* clock.adjust(0);
          expect(yield* scoped.readRevision(watchedStore, 'scoped-a')).toBeUndefined();
          expect(scoped.coordinator.byStore.has(watchedStore)).toBe(false);
          expect(yield* FiberMap.size(scoped.fibers)).toBe(0);
        }),
      ),
    );

    const layerService = await Effect.runPromise(
      Effect.scoped(
        WorkflowRegistry.pipe(
          Effect.provide(
            WorkflowRegistryLayer.pipe(
              Layer.provide(WorkflowRegistryCoordinatorLayer),
              Layer.provide(Layer.succeed(WorkflowRuntimeEnv, runtime)),
            ),
          ),
        ),
      ),
    );
    expect(layerService).toBeInstanceOf(WorkflowRegistryService);
  });

  it('isolates scoped coordinator fibers and revisions across distinct stores', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const runExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          const scoped = yield* makeWorkflowRegistryCoordinator;
          let revA = 1;
          let revB = 10;
          const storeA = new Proxy(store, {
            get: (target, key) => (key === 'readRunRevision' ? async () => revA : Reflect.get(target, key)),
          });
          const storeB = new Proxy(store, {
            get: (target, key) => (key === 'readRunRevision' ? async () => revB : Reflect.get(target, key)),
          });
          const makeService = (s: WorkflowStorePort) =>
            new WorkflowRegistryService(
              {
                ...runtime,
                workflowStore: () => s,
                invocation: {
                  runExit: (program, options) => runExit(Effect.provideService(program, Clock.Clock, clock), options),
                },
              },
              TEST_HOME,
              undefined,
              { coordinator: scoped.coordinator },
            );
          const listenerA = vi.fn();
          const listenerB = vi.fn();
          const leaveA = makeService(storeA).watchRun('same-run', listenerA);
          const leaveB = makeService(storeB).watchRun('same-run', listenerB);
          try {
            yield* clock.adjust(0);
            expect(yield* FiberMap.size(scoped.fibers)).toBe(2);
            expect(yield* scoped.readRevision(storeA, 'same-run')).toBe(1);
            expect(yield* scoped.readRevision(storeB, 'same-run')).toBe(10);

            revA = 2;
            yield* clock.adjust(250);
            expect(listenerA).toHaveBeenCalledTimes(1);
            expect(listenerB).not.toHaveBeenCalled();

            leaveA();
            yield* clock.adjust(0);
            expect(yield* scoped.readRevision(storeA, 'same-run')).toBeUndefined();
            expect(yield* scoped.readRevision(storeB, 'same-run')).toBe(10);
            expect(yield* FiberMap.size(scoped.fibers)).toBe(1);

            revB = 11;
            yield* clock.adjust(250);
            expect(listenerB).toHaveBeenCalledTimes(1);
          } finally {
            leaveA();
            leaveB();
          }
        }),
      ),
    );
  });

  it('hands off scoped polling to a replacement generation without losing a remote write', async () => {
    const hostScope = await Effect.runPromise(Scope.make());
    const scoped = await Effect.runPromise(makeWorkflowRegistryCoordinator.pipe(Scope.provide(hostScope)));
    const retirement = new AbortController();
    let revision = 1;
    const read = vi.fn(async () => revision);
    const shared = new Proxy(store, {
      get: (target, key) => (key === 'readRunRevision' ? read : Reflect.get(target, key)),
    });
    const replacement = new WorkflowRegistryService({ ...runtime, workflowStore: () => shared }, TEST_HOME, undefined, {
      coordinator: scoped.coordinator,
    });
    const old = new WorkflowRegistryService(
      {
        ...runtime,
        workflowStore: () => shared,
        invocation: {
          runExit: (program, options) =>
            Effect.runPromiseExit(program, { signal: AbortSignal.any([retirement.signal, options!.signal!]) }),
        },
      },
      TEST_HOME,
      undefined,
      { coordinator: scoped.coordinator },
    );
    const previous = vi.fn();
    const current = vi.fn();
    const leave = old.watchRun('scoped-reload', previous);
    const release = replacement.watchRun('scoped-reload', current);
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      revision++;
      retirement.abort();
      await vi.waitFor(() => expect(current).toHaveBeenCalledOnce());
      expect(previous).not.toHaveBeenCalled();
      expect(await Effect.runPromise(scoped.readRevision(shared, 'scoped-reload'))).toBe(2);
    } finally {
      leave();
      release();
      await Effect.runPromise(Scope.close(hostScope, Exit.void));
    }
  });

  it('stops all polls and clears revisions when the scoped coordinator host scope closes', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const runExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          const hostScope = yield* Scope.make();
          const scoped = yield* makeWorkflowRegistryCoordinator.pipe(Scope.provide(hostScope));
          let revision = 1;
          const read = vi.fn(async () => revision);
          const watchedStore = new Proxy(store, {
            get: (target, key) => (key === 'readRunRevision' ? read : Reflect.get(target, key)),
          });
          const service = new WorkflowRegistryService(
            {
              ...runtime,
              workflowStore: () => watchedStore,
              invocation: {
                runExit: (program, options) => runExit(Effect.provideService(program, Clock.Clock, clock), options),
              },
            },
            TEST_HOME,
            undefined,
            { coordinator: scoped.coordinator },
          );
          const listener = vi.fn();
          service.watchRun('closing', listener);
          yield* clock.adjust(0);
          expect(read).toHaveBeenCalledTimes(1);
          expect((yield* Ref.get(scoped.revisions)).size).toBe(1);

          yield* Scope.close(hostScope, Exit.void);
          expect((yield* Ref.get(scoped.revisions)).size).toBe(0);
          expect(yield* FiberMap.size(scoped.fibers)).toBe(0);

          revision = 2;
          yield* clock.adjust(1000);
          expect(read).toHaveBeenCalledTimes(1);
          expect(listener).not.toHaveBeenCalled();

          // Subscribing after close is a safe no-op.
          const postClose = service.watchRun('after-close', listener);
          postClose();
          yield* clock.adjust(1000);
          expect(read).toHaveBeenCalledTimes(1);
        }),
      ),
    );
  });

  it('should list runs across workspaces by latest activity first', async () => {
    const runningRun = await registry.createRun({
      displayName: 'Running Workflow',
      dryRun: false,
      workflowPath: '/tmp/running.yml',
      workspace: 'agiflow',
    });

    const completedRun = await registry.createRun({
      displayName: 'Completed Workflow',
      dryRun: false,
      workflowPath: '/tmp/completed.yml',
      workspace: 'boomlink',
    });
    const finalizedCompletedRun = await registry.finalizeRun(completedRun, {
      exitCode: 0,
      outcome: 'success',
      stage: 'completed',
    });
    await updateRunRecord(finalizedCompletedRun, { finishedAt: '2026-03-14T10:02:00.000Z' });

    const errorRun = await registry.createRun({
      displayName: 'Errored Workflow',
      dryRun: false,
      workflowPath: '/tmp/error.yml',
      workspace: 'boomlink',
    });
    const finalizedErrorRun = await registry.finalizeRun(errorRun, {
      exitCode: 1,
      outcome: 'failed',
      stage: 'error',
    });
    await updateRunRecord(finalizedErrorRun, { finishedAt: '2026-03-14T10:03:00.000Z' });
    await updateRunRecord(runningRun, { startedAt: '2026-03-14T10:01:00.000Z' });

    const runs = await registry.listRuns();

    expect(runs).toHaveLength(3);
    expect(runs.map((run) => `${run.workspace}:${run.runKey}`)).toEqual([
      'boomlink:errored-workflow',
      'boomlink:completed-workflow',
      'agiflow:running-workflow',
    ]);
    expect(runs[2].runKey).toBe(runningRun.runKey);
    expect(runs[2].stage).toBe('running');
  });

  it('should return paginated run items with metadata', async () => {
    const firstRun = await registry.createRun({
      displayName: 'First Workflow',
      dryRun: false,
      workflowPath: '/tmp/first.yml',
      workspace: 'agiflow',
    });
    const finalizedFirstRun = await registry.finalizeRun(firstRun, {
      exitCode: 0,
      outcome: 'success',
      stage: 'completed',
    });
    await updateRunRecord(finalizedFirstRun, { finishedAt: '2026-03-14T10:01:00.000Z' });

    const secondRun = await registry.createRun({
      displayName: 'Second Workflow',
      dryRun: false,
      workflowPath: '/tmp/second.yml',
      workspace: 'agiflow',
    });
    const finalizedSecondRun = await registry.finalizeRun(secondRun, {
      exitCode: 0,
      outcome: 'success',
      stage: 'completed',
    });
    await updateRunRecord(finalizedSecondRun, { finishedAt: '2026-03-14T10:02:00.000Z' });

    const thirdRun = await registry.createRun({
      displayName: 'Third Workflow',
      dryRun: false,
      workflowPath: '/tmp/third.yml',
      workspace: 'agiflow',
    });
    const finalizedThirdRun = await registry.finalizeRun(thirdRun, {
      exitCode: 0,
      outcome: 'success',
      stage: 'completed',
    });
    await updateRunRecord(finalizedThirdRun, { finishedAt: '2026-03-14T10:03:00.000Z' });

    const page = await registry.listRunsPage({ page: 2, pageSize: 2, workspace: 'agiflow' });

    expect(page).toMatchObject({
      hasNextPage: false,
      hasPreviousPage: true,
      page: 2,
      pageSize: 2,
      total: 3,
      totalPages: 2,
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].runKey).toBe(firstRun.runKey);
  });

  // The Pi extension scopes a session to its own runs through this hook. It has
  // to bite before pagination, or the counts describe the whole shared registry
  // while the items describe one session's slice of it.
  it('should apply a record filter before paginating', async () => {
    for (const [index, sessionId] of ['session-a', 'session-b', 'session-a'].entries()) {
      const run = await registry.createRun({
        displayName: `Workflow ${index}`,
        dryRun: false,
        env: { PO_SESSION_ID: sessionId },
        workflowPath: `/tmp/run-${index}.yml`,
        workspace: 'agiflow',
      });
      const finalized = await registry.finalizeRun(run, { exitCode: 0, outcome: 'success', stage: 'completed' });
      await updateRunRecord(finalized, { finishedAt: `2026-03-14T10:0${index + 1}:00.000Z` });
    }

    const page = await registry.listRunsPage({
      pageSize: 1,
      workspace: 'agiflow',
      filter: (record) => record.env?.PO_SESSION_ID === 'session-a',
    });

    expect(page).toMatchObject({ hasNextPage: true, page: 1, total: 2, totalPages: 2 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].env?.PO_SESSION_ID).toBe('session-a');
  });

  it('should list every run when no filter is given', async () => {
    for (const index of [0, 1]) {
      const run = await registry.createRun({
        displayName: `Workflow ${index}`,
        dryRun: false,
        env: { PO_SESSION_ID: `session-${index}` },
        workflowPath: `/tmp/run-${index}.yml`,
        workspace: 'agiflow',
      });
      await registry.finalizeRun(run, { exitCode: 0, outcome: 'success', stage: 'completed' });
    }

    expect((await registry.listRunsPage({ workspace: 'agiflow' })).total).toBe(2);
  });

  it('should filter listed runs to a single workspace', async () => {
    const agiflowRun = await registry.createRun({
      displayName: 'Agiflow Workflow',
      dryRun: false,
      workflowPath: '/tmp/agiflow.yml',
      workspace: 'agiflow',
    });
    await registry.finalizeRun(agiflowRun, {
      exitCode: 0,
      outcome: 'success',
      stage: 'completed',
    });

    await registry.createRun({
      displayName: 'Boomlink Workflow',
      dryRun: false,
      workflowPath: '/tmp/boomlink.yml',
      workspace: 'boomlink',
    });

    const runs = await registry.listRuns('agiflow');

    expect(runs).toHaveLength(1);
    expect(runs[0].workspace).toBe('agiflow');
    expect(runs[0].runKey).toBe('agiflow-workflow');
  });
  describe('countRunningWorkflows', () => {
    it('should return 0 for empty workspace', async () => {
      const count = await registry.countRunningWorkflows('empty-workspace');

      expect(count).toBe(0);
    });

    it('should count running workflows with alive PIDs', async () => {
      await registry.createRun({
        displayName: 'Workflow A',
        dryRun: false,
        workflowPath: '/tmp/a.yml',
        workspace: 'counting',
      });
      await registry.createRun({
        displayName: 'Workflow B',
        dryRun: false,
        workflowPath: '/tmp/b.yml',
        workspace: 'counting',
      });

      const count = await registry.countRunningWorkflows('counting');

      expect(count).toBe(2);
    });

    it('should exclude stale running records with dead PIDs', async () => {
      await registry.createRun({
        displayName: 'Dead Workflow',
        dryRun: false,
        pid: 999_999,
        workflowPath: '/tmp/dead.yml',
        workspace: 'stale-check',
      });

      const count = await registry.countRunningWorkflows('stale-check');

      expect(count).toBe(0);
    });

    it('should count only alive PIDs in mixed set', async () => {
      await registry.createRun({
        displayName: 'Alive Workflow',
        dryRun: false,
        workflowPath: '/tmp/alive.yml',
        workspace: 'mixed',
      });
      await registry.createRun({
        displayName: 'Dead Workflow',
        dryRun: false,
        pid: 999_998,
        workflowPath: '/tmp/dead.yml',
        workspace: 'mixed',
      });

      const count = await registry.countRunningWorkflows('mixed');

      expect(count).toBe(1);
    });
  });

  describe('WorkflowCapacityError', () => {
    it('should include workspace, counts, and resolution hint in message', () => {
      const error = new WorkflowCapacityError({ workspace: 'agiflow', running: 3, max: 3 });

      expect(error.message).toContain('agiflow');
      expect(error.message).toContain('3/3');
      expect(error.message).toContain('list-workflow-statuses');
      expect(error.code).toBe('WORKFLOW_CAPACITY_EXCEEDED');
      expect(error.name).toBe('WorkflowCapacityError');
    });
  });

  it('should surface stale running workflows as interrupted when listing runs', async () => {
    const run = await registry.createRun({
      displayName: 'Interrupted Workflow',
      dryRun: false,
      pid: 999_999,
      workflowPath: '/tmp/interrupted.yml',
      workspace: 'agiflow',
    });

    const runs = await registry.listRuns('agiflow');

    expect(runs).toHaveLength(1);
    expect(runs[0].runKey).toBe(run.runKey);
    expect(runs[0].stage).toBe('running');
    expect(runs[0].outcome).toBeUndefined();
    expect(runs[0].exitCode).toBeUndefined();
    expect(runs[0].errorMessage).toBeUndefined();
    expect(runs[0].stale).toBe(true);
    expect(runs[0].staleReason).toContain('pid 999999');
    expect(runs[0].effectiveStage).toBe('error');
    expect(runs[0].effectiveOutcome).toBe('interrupted');

    const persisted = await readRecord(run);
    expect(persisted.stage).toBe('running');
    expect(persisted.exitCode).toBeUndefined();
    expect(persisted.errorMessage).toBeUndefined();
  });

  it('keeps a dead shutdown resumable on reads, but makes an explicit Stop terminal', async () => {
    const run = await registry.createRun({
      displayName: 'Stop Dead Run',
      dryRun: false,
      env: { PO_SESSION_ID: 'owner' },
      pid: 999_999,
      workflowPath: '/tmp/stale.yml',
    });
    await registry.markResumable(run, 'host_shutdown');
    const before = await readRecord(run);
    expect((await registry.listRuns())[0]).toMatchObject({ stale: true, effectiveStage: 'error' });
    expect(await readRecord(run)).toEqual(before);
    expect(await findResumableRuns(registry, 'owner')).toHaveLength(1);
    const request = await registry.requestStaleStop(run.workspace, run.runKey, 'person stopped', run.runId, 'owner');
    const record = await registry.readRunByKey(run.workspace, 'error', run.runKey);
    expect(record).toMatchObject({ runId: run.runId, stage: 'error', outcome: 'interrupted', exitCode: 130 });
    expect(record?.resume).toBeUndefined();
    expect((await store.readRun(run.runId))?.state).toMatchObject({ stop: request });
    expect(await findResumableRuns(registry, 'owner')).toEqual([]);
  });

  it.each(['live', 'unknown', 'foreign owner'] as const)('refuses stale Stop for a %s process', async (kind) => {
    const run = await registry.createRun({
      displayName: 'Not Dead',
      dryRun: false,
      env: { PO_SESSION_ID: kind === 'foreign owner' ? 'other' : 'owner' },
      pid: kind === 'foreign owner' ? 999_999 : process.pid,
      workflowPath: '/tmp/stale.yml',
    });
    if (kind === 'unknown') await updateRunRecord(run, { pid: undefined });
    const before = await readRecord(run);
    await expect(registry.requestStaleStop(run.workspace, run.runKey, undefined, run.runId, 'owner')).rejects.toThrow(
      kind === 'foreign owner' ? 'ownership changed' : 'not known to be dead',
    );
    expect(await readRecord(run)).toEqual(before);
    expect(await registry.hasStopRequest(run)).toBe(false);
  });

  it('refuses to stop a dead run for a replaced generation', async () => {
    const run = await registry.createRun({
      displayName: 'Replaced Dead Run',
      dryRun: false,
      env: { PO_SESSION_ID: 'owner' },
      pid: 999_999,
      workflowPath: '/tmp/stale.yml',
    });
    const previousRunId = '00000000-0000-4000-8000-000000000000';
    await expect(
      registry.requestStaleStop(run.workspace, run.runKey, undefined, previousRunId, 'owner'),
    ).rejects.toThrow('ownership changed');
    expect(await readRecord(run)).toMatchObject({ runId: run.runId, stage: 'running' });
    expect(await registry.hasStopRequest(run)).toBe(false);
  });

  it('should explicitly reconcile stale workflows into interrupted error records', async () => {
    const run = await registry.createRun({
      displayName: 'Stale Reconcile',
      dryRun: false,
      pid: 999_999,
      workflowPath: '/tmp/stale.yml',
      workspace: 'agiflow',
    });

    const reconciled = await registry.reconcileStaleRuns('agiflow');

    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({
      runId: run.runId,
      runKey: run.runKey,
      stage: 'error',
      outcome: 'interrupted',
      exitCode: 130,
    });
  });
});
