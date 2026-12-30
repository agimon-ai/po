import { Data } from 'effect';

/**
 * Structured error raised by workflow CLI commands.
 */
export class WorkflowCommandError extends Data.TaggedError('WorkflowCommandError')<{
  readonly message: string;
  readonly code: string;
  readonly context: Record<string, unknown>;
  readonly cause?: unknown;
}> {
  constructor(props: {
    readonly message: string;
    readonly code: string;
    readonly context?: Record<string, unknown>;
    readonly cause?: unknown;
  }) {
    super({
      message: props.message,
      code: props.code,
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
