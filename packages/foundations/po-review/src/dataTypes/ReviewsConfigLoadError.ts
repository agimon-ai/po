import { Data } from 'effect';

export class ReviewsConfigLoadError extends Data.TaggedError('ReviewsConfigLoadError')<{
  readonly cause: unknown;
}> {}
