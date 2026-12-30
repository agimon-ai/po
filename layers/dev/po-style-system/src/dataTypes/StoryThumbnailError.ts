import { Data } from 'effect';

export class StoryThumbnailError extends Data.TaggedError('StoryThumbnailError')<{
  readonly message: string;
  readonly status: 400 | 404 | 503;
}> {}
