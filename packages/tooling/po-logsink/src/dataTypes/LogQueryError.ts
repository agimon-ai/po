import { Data } from 'effect';

export class LogQueryError extends Data.TaggedError('LogQueryError')<{
  readonly code: 'missing-database' | 'query-error';
  readonly message: string;
  readonly cause?: unknown;
}> {}
