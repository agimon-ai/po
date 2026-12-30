import type { WorkflowRunRecord, WorkflowStage } from '../../schemas/workflowEngine';

/** Package-local narration sink; the Pi adapter binds it to the injected scope service. */
export interface WorkflowNarrationSink {
  narrate(text: string): void;
}

const RUNNING_STAGE: WorkflowStage = 'running';
const COMPLETED_STAGE: WorkflowStage = 'completed';
const ERROR_STAGE: WorkflowStage = 'error';

/** `waiting` marks a run parked on the person's approval: it has not failed. */
type NarratedWorkflow = Pick<WorkflowRunRecord, 'displayName' | 'stage'> & { readonly waiting?: true };

/**
 * Translate an observed workflow lifecycle transition into generic speech.
 * Voice owns delivery and ignores requests while its mode is inactive.
 */
export function narrateWorkflowTransition(
  requester: WorkflowNarrationSink,
  record: NarratedWorkflow,
  previousStage: WorkflowStage | undefined,
  startedDuringSession: boolean,
): void {
  const newlyLaunched = previousStage === undefined && startedDuringSession;
  if (newlyLaunched) requester.narrate(`Workflow launched: ${record.displayName}.`);

  if (previousStage !== RUNNING_STAGE && !newlyLaunched) return;
  if (record.stage === COMPLETED_STAGE) requester.narrate(`Workflow succeeded: ${record.displayName}.`);
  if (record.stage === ERROR_STAGE)
    requester.narrate(
      record.waiting
        ? `Workflow waiting for your approval: ${record.displayName}.`
        : `Workflow failed: ${record.displayName}.`,
    );
}
