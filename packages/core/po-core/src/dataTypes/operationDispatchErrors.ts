import { Data } from 'effect';

export class OperationExecutionFailure extends Data.TaggedError('OperationExecutionFailure')<{
  readonly cause: unknown;
}> {}
