import { Data } from 'effect';

export class NetworkOperationError extends Data.TaggedError('NetworkOperationError')<{
  readonly cause: unknown;
}> {}
