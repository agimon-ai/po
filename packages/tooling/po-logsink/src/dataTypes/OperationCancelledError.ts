import { Data } from 'effect';

/** Only the operation owning an aborted signal may classify its rejection as cancellation. */
export class OperationCancelledError extends Data.TaggedError('OperationCancelledError')<{
  readonly cause?: unknown;
}> {
  override get message(): string {
    return 'The operation was cancelled';
  }
}
