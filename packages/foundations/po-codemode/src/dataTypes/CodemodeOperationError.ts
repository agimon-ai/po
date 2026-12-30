import { Data } from 'effect';

export class CodemodeOperationError extends Data.TaggedError('CodemodeOperationError')<{
  readonly cause: unknown;
}> {}
