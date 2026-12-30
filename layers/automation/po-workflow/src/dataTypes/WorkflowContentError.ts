import { Data } from 'effect';

export type WorkflowContentErrorCode = 'WORKFLOW_CONTENT_TOO_LARGE' | 'WORKFLOW_CONTENT_UNAVAILABLE';

/**
 * Raised when an artifact's bytes cannot be sealed or read. A refused seal wrote nothing.
 */
export class WorkflowContentError extends Data.TaggedError('WorkflowContentError')<{
  readonly code: WorkflowContentErrorCode;
  readonly message: string;
  readonly context: Record<string, unknown>;
}> {
  constructor(props: {
    readonly code: WorkflowContentErrorCode;
    readonly message: string;
    readonly context?: Record<string, unknown>;
  }) {
    super({ code: props.code, message: props.message, context: props.context ?? {} });
  }
}
