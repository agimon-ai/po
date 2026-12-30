import { Data } from 'effect';

/**
 * Structured error raised when executing a workflow, job, trigger, or step fails.
 */
export class WorkflowExecutionError extends Data.TaggedError('WorkflowExecutionError')<{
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
      code: props.code ?? 'WORKFLOW_EXECUTION_ERROR',
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
