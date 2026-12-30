import { Data } from 'effect';

/**
 * Structured error raised when a workspace has reached its maximum concurrent workflow limit.
 */
export class WorkflowCapacityError extends Data.TaggedError('WorkflowCapacityError')<{
  readonly workspace: string;
  readonly running: number;
  readonly max: number;
}> {
  readonly code = 'WORKFLOW_CAPACITY_EXCEEDED' as const;

  override get message(): string {
    return (
      `Workspace "${this.workspace}" is at capacity: ${this.running}/${this.max} workflows running.\n` +
      `  → Check running workflows: list-workflow-statuses --workspace ${this.workspace}\n` +
      `  → Wait for a running workflow to complete, or cancel one before dispatching again.`
    );
  }
}
