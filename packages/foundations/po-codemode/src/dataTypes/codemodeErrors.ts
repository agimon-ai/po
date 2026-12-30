import { Data } from 'effect';

export interface ExecCause {
  origin: 'script' | 'expected' | 'internal' | 'unresolved';
  operation?: string;
  code?: string;
}

export class ExecDeadlineError extends Data.TaggedError('ExecDeadlineError')<{ message: string }> {}
export class ExecCapacity extends Data.TaggedError('ExecCapacity')<{ message: string }> {}
export class ExecHostFailure extends Data.TaggedError('ExecHostFailure')<{ message: string }> {}
// The Effect failure channel is visible to the host tracer. Keep the full tool result
// on the run's private promise, never on an Error, Cause, or span attribute.
export class ExecFailed extends Data.TaggedError('ExecFailed')<ExecCause & { kind: string }> {}
export class ExecInvalidInput extends Data.TaggedError('ExecInvalidInput')<{ message: string }> {}
export class OperationRejectedError extends Data.TaggedError('OperationRejectedError')<{
  message: string;
  operation: string;
  callId: string;
  ran: boolean;
  code?: string;
}> {}
