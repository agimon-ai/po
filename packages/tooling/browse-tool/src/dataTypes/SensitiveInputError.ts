import { Data } from 'effect';

/** An error whose message is safe to return: it never quotes a value, template or selector. */
export class SensitiveInputError extends Data.TaggedError('SensitiveInputError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
