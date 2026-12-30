import { Data } from 'effect';

/** A failed grep step. Keeps the original error as `cause` and its message, so callers see the same text. */
export class GrepFailure extends Data.TaggedError('GrepFailure')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
