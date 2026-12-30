import { Data } from 'effect';

export class UiOperationError extends Data.TaggedError('UiOperationError')<{
  readonly cause: unknown;
}> {}
