import { Data } from 'effect';

export class TransportConnectionError extends Data.TaggedError('TransportConnectionError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  readonly code = 'TRANSPORT_CONNECTION_ERROR';
  readonly recovery = 'Check that the HTTP host and port are available and try again.';
}
