import { Data } from 'effect';

/**
 * Structured error raised when workflow configuration, syntax, or inputs are invalid.
 */
export class WorkflowConfigurationError extends Data.TaggedError('WorkflowConfigurationError')<{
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
      code: props.code ?? 'WORKFLOW_CONFIGURATION_ERROR',
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
