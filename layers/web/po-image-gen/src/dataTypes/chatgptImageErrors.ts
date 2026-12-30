import { Data } from 'effect';

/** A ChatGPT image request or response failed. Keeps the original failure as `cause`. */
export class ChatgptImageError extends Data.TaggedError('ChatgptImageError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
