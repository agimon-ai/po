import { Data } from 'effect';

export class LogSinkConfigError extends Data.TaggedError('LogSinkConfigError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
