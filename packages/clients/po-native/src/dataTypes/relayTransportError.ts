import { Data } from 'effect';

export class RelayTransportError extends Data.TaggedError('RelayTransportError')<{
  readonly message: string;
  readonly code?: string;
}> {}
