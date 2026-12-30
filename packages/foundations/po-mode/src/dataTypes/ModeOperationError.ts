import { Data } from 'effect';

export class ModeOperationError extends Data.TaggedError('ModeOperationError')<{
  readonly cause: unknown;
}> {}
