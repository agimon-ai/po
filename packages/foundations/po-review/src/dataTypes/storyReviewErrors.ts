import { Data } from 'effect';

export class StoryAttemptFallbackError extends Data.TaggedError('StoryAttemptFallbackError')<{
  readonly message: string;
}> {}
