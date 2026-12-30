import { Data } from 'effect';

export type WorkflowStoreErrorCode =
  | 'WORKFLOW_STORE_STALE_FENCE'
  | 'WORKFLOW_STORE_REVISION_CONFLICT'
  | 'WORKFLOW_STORE_NOT_FOUND'
  | 'WORKFLOW_STORE_INVALID_STATE'
  | 'WORKFLOW_STORE_CLAIM_LOST'
  | 'WORKFLOW_STORE_INVALID_ROW';

/**
 * Structured error raised when a workflow store mutation is refused. Nothing was written.
 */
export class WorkflowStoreError extends Data.TaggedError('WorkflowStoreError')<{
  readonly code: WorkflowStoreErrorCode;
  readonly message: string;
  readonly context: Record<string, unknown>;
}> {
  constructor(props: {
    readonly code: WorkflowStoreErrorCode;
    readonly message: string;
    readonly context?: Record<string, unknown>;
  }) {
    super({ code: props.code, message: props.message, context: props.context ?? {} });
  }
}
