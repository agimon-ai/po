import { createHash } from 'node:crypto';

import type { WorkflowRunRecord } from '../../src/schemas/workflowEngine';
import { PROGRESS_EVENT_KIND } from '../../src/services/WorkflowProgressService';
import { WorkflowRegistryService } from '../../src/services/WorkflowRegistryService';
import type { WorkflowRuntimeContext } from '../../src/services/workflowRuntime/type';
import type { WorkflowJsonObject } from '../../src/services/workflowStore/type';
import type { WorkflowStage } from '../../src/types/webWorkflows';
import { patchRunRecord, seedRunRecord } from '../helpers/workflowRuntime';

export interface WorkflowRunFixture {
  workspace: string;
  stage: WorkflowStage;
  runKey: string;
  /** Merged over the minimal valid record; pass errorMessage, env, etc. here. */
  record?: Record<string, unknown>;
  /** Recorded progress events, in order; omitted means none yet. */
  progress?: Record<string, unknown>[];
}

/** A stable UUID per run, so a later move finds the run a fixture wrote. */
function fixtureRunId(fixture: Pick<WorkflowRunFixture, 'workspace' | 'runKey'>): string {
  const hex = createHash('sha256').update(`${fixture.workspace}/${fixture.runKey}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Stores one run the way the engine does: its record and its progress in the database. */
export async function writeWorkflowRun(
  runtime: WorkflowRuntimeContext,
  homeDir: string,
  fixture: WorkflowRunFixture,
): Promise<void> {
  const registry = new WorkflowRegistryService(runtime, homeDir);
  const record = {
    displayName: fixture.runKey,
    dryRun: false,
    runId: fixtureRunId(fixture),
    runKey: fixture.runKey,
    stage: fixture.stage,
    startedAt: new Date().toISOString(),
    workflowPath: `/workspace/automations/${fixture.runKey}.workflow.yml`,
    workflowName: fixture.runKey,
    workspace: fixture.workspace,
    ...fixture.record,
  } as WorkflowRunRecord;
  await seedRunRecord(registry, record);
  for (const event of fixture.progress ?? [])
    await runtime.workflowStore!()!.appendEvent(record.runId!, {
      kind: PROGRESS_EVENT_KIND,
      payload: event as WorkflowJsonObject,
    });
}

/** Changes a run's recorded stage, the way the registry's lifecycle does. */
export async function moveWorkflowRun(
  runtime: WorkflowRuntimeContext,
  homeDir: string,
  fixture: Pick<WorkflowRunFixture, 'workspace' | 'runKey'>,
  to: WorkflowStage,
  recordPatch: Record<string, unknown> = {},
): Promise<void> {
  await patchRunRecord(new WorkflowRegistryService(runtime, homeDir), fixtureRunId(fixture), {
    stage: to,
    ...recordPatch,
  });
}
