import { Data } from 'effect';

/** Thrown by a gated code-mode member while it waits for approval. Match on `name`: `instanceof` does not cross script sandboxes. */
export class ApprovalPendingError extends Data.TaggedError('ApprovalPendingError')<{
  readonly approvalId: string;
  readonly message: string;
  /** The request ends the agent's turn; Po resumes it once the person decides. */
  readonly waitForDecision?: boolean;
}> {}
