import { Data } from 'effect';

/**
 * Structured error raised when recovering or repairing a workflow run fails.
 */
export class WorkflowRecoveryError extends Data.TaggedError('WorkflowRecoveryError')<{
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
      code: props.code ?? 'WORKFLOW_RECOVERY_ERROR',
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
