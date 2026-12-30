import type { PoWorkflowOutcomeService, PoWorkflowRunRef } from '@agimon-ai/po-core/workflow';

import type { WorkflowRunRecord } from '../../schemas/workflowEngine';

/** The registry reads the outcome needs. Every read is exact-ID and scoped to the registry's authority. */
export interface WorkflowOutcomeRegistry {
  readRunEvidence(runId: string): Promise<WorkflowRunRecord | undefined>;
  readLineageEvidence(runId: string): Promise<WorkflowRunRecord[]>;
  hasStopRequest(handle: { runId: string }): Promise<boolean>;
  runRef(record: WorkflowRunRecord): PoWorkflowRunRef | undefined;
}

export interface WorkflowOutcomeOptions {
  readonly registries: (runId: string) => Promise<readonly WorkflowOutcomeRegistry[]>;
}

export type WorkflowOutcomeReader = PoWorkflowOutcomeService;
