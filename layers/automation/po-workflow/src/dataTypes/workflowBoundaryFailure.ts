import { Data } from 'effect';

/**
 * Carries a host, database or callback rejection through workflow Effects. po-workflow unwraps it with
 * {@link workflowBoundaryCause} wherever an error is inspected or leaves Effect, so domain errors keep their identity.
 */
export class WorkflowBoundaryFailure extends Data.TaggedError('WorkflowBoundaryFailure')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** A workflow refusal with a caller-visible message, such as a changed generation or an unrecoverable run. */
export class WorkflowRefusal extends Data.TaggedError('WorkflowRefusal')<{ readonly message: string }> {}

export function workflowBoundaryFailure(cause: unknown): WorkflowBoundaryFailure {
  return cause instanceof WorkflowBoundaryFailure ? cause : new WorkflowBoundaryFailure({ cause });
}

/** The original value behind a {@link WorkflowBoundaryFailure}; any other value is returned unchanged. */
export function workflowBoundaryCause(error: unknown): unknown {
  return error instanceof WorkflowBoundaryFailure ? error.cause : error;
}
