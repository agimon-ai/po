import { Data } from 'effect';

export class FileToolOperationError extends Data.TaggedError('FileToolOperationError')<{
  readonly cause: unknown;
}> {}
