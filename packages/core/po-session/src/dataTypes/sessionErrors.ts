import { Data } from 'effect';

/** Admission could not be awaited: the session was disposed or cannot notify readiness. */
export class SessionAdmissionError extends Data.TaggedError('SessionAdmissionError')<{ readonly message: string }> {}

export class TouchpointLedgerError extends Data.TaggedError('TouchpointLedgerError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class AgentRunFailure extends Data.TaggedError('AgentRunFailure')<{ cause: unknown }> {}

export class CoordinatorOpenError extends Data.TaggedError('CoordinatorOpenError')<{ cause: unknown }> {}
