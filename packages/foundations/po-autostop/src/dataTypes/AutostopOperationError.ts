import { Data } from 'effect';

export class AutostopOperationError extends Data.TaggedError('AutostopOperationError')<{
  readonly cause: unknown;
}> {}
