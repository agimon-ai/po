import { Data } from 'effect';

/**
 * Structured error raised when a persisted workflow run record is malformed.
 */
export class InvalidWorkflowRunRecordError extends Data.TaggedError('InvalidWorkflowRunRecordError')<{
  readonly recordPath: string;
  readonly reason: string;
  readonly cause?: unknown;
}> {
  readonly code = 'INVALID_WORKFLOW_RUN_RECORD' as const;

  override get message(): string {
    return `Invalid workflow run record at "${this.recordPath}": ${this.reason}`;
  }
}
