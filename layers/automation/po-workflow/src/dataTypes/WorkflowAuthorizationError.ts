import { Data } from 'effect';

/**
 * Structured error raised when a workflow operation is denied by policy or authorization checks.
 */
export class WorkflowAuthorizationError extends Data.TaggedError('WorkflowAuthorizationError')<{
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
      code: props.code ?? 'WORKFLOW_AUTHORIZATION_ERROR',
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
