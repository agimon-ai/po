import { Data } from 'effect';

/**
 * Structured error raised when a workflow, run, job, step, or artifact reference cannot be resolved.
 */
export class WorkflowReferenceError extends Data.TaggedError('WorkflowReferenceError')<{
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
      code: props.code ?? 'WORKFLOW_REFERENCE_ERROR',
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
