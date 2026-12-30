import { Data } from 'effect';

/**
 * Structured error raised by workflow MCP tool handlers.
 */
export class WorkflowToolError extends Data.TaggedError('WorkflowToolError')<{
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
