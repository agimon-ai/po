import { Data } from 'effect';

export class ExecutableCacheError extends Data.TaggedError('ExecutableCacheError')<{
  readonly message: string;
  readonly key?: string;
  readonly cause?: unknown;
}> {}
