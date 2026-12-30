import { Data } from 'effect';

/**
 * Structured error raised when workflow registry state or coordination operations fail.
 */
export class WorkflowRegistryError extends Data.TaggedError('WorkflowRegistryError')<{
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
      code: props.code ?? 'WORKFLOW_REGISTRY_ERROR',
      context: props.context ?? {},
      cause: props.cause,
    });
  }
}
