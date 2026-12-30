import { Data } from 'effect';

/**
 * Error thrown when transport connection fails.
 */
export class TransportConnectionError extends Data.TaggedError('TransportConnectionError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  readonly code = 'TRANSPORT_CONNECTION_ERROR';
  readonly recovery = 'Check that stdio streams are available and try again.';
}
