import { Data } from 'effect';

/**
 * Structured error raised when a workflow display name is already active in a workspace.
 */
export class WorkflowRunConflictError extends Data.TaggedError('WorkflowRunConflictError')<{
  readonly workspace: string;
  readonly runKey: string;
}> {
  readonly code = 'WORKFLOW_RUN_CONFLICT' as const;

  override get message(): string {
    return `Workflow "${this.runKey}" is already running in workspace "${this.workspace}"`;
  }
}
