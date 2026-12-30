import { Data } from 'effect';

/**
 * Structured error raised when a workflow host, scope, or runtime lifecycle invariant is violated.
 */
export class WorkflowLifecycleError extends Data.TaggedError('WorkflowLifecycleError')<{
  readonly message: string;
  readonly code: string;
  readonly context: Record<string, unknown>;
  readonly cause?: unknown;
}> {
  constructor(props: {
    readonly message: string;
    readonly code?: string;
    readonly context?: Record<string, unknown>;
    readonly cause?: unknown;
  }) {
    super({
      message: props.message,
      code: props.code ?? 'WORKFLOW_LIFECYCLE_ERROR',
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
