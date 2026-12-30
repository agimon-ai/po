/**
 * RecoverWorkflowService Types
 *
 * Type definitions for the RecoverWorkflowService service.
 */

import type { WorkflowAdmissionMetadata, WorkflowRunRecord } from '../../schemas/workflowEngine';
import type { RunWorkflowInput, RunWorkflowResult, WorkflowRunRegistration } from '../RunWorkflowService';

/**
 * Input for recovering a failed workflow run.
 */
export interface RecoverWorkflowInput {
  dryRun?: boolean;
  /** Registry-issued capability adopted by a delegated recovery process. */
  recoveryClaimId?: string;
  runKey: string;
  runner?: string;
  workspace?: string;
}

/**
 * Result returned by RecoverWorkflowService operations.
 */
export type RecoverWorkflowResult = RunWorkflowResult;

/**
 * Host hooks for the replayed run, given the replay's own input: an embedding
 * host registers a recovered run exactly as it registers a fresh launch.
 */
export interface RecoverWorkflowHooks {
  admission?: WorkflowAdmissionMetadata;
  reason?: 'recover' | 'startup';
  expectedRunId?: string;
  /** Host-only checkpoint authorization, evaluated against the exact adopted predecessor. */
  authorizePinnedCheckpoint?: (record: Readonly<WorkflowRunRecord>) => boolean;
  /**
   * Live Help mode check of the session that asked for the recovery. Host-only: it never comes
   * from tool or CLI input. Absent means strict, so an edited definition is refused.
   */
  helpActive?: () => boolean;
  /**
   * The run's owner agent or the person chose this recovery, as opposed to a restart, an approval wake or a
   * coordinator's replay. It is counted on the run, and a run with no role assignments that runs in the checkout
   * it was launched from adopts an edited definition file. Host-only: it never comes from tool or CLI input.
   */
  byOwner?: boolean;
  /** Help-mode-only explicit job rewind target; host-only so CLI/MCP callers cannot bypass Help mode. */
  restartFrom?: string;
  onRegistered?: (registration: WorkflowRunRegistration, input: RunWorkflowInput) => void;
  onConfigChanged?: (registration: WorkflowRunRegistration, input: RunWorkflowInput) => void;
}
