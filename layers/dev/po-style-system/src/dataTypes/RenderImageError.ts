import { Data } from 'effect';

export class RenderImageError extends Data.TaggedError('RenderImageError')<{
  readonly message: string;
  readonly status: 400 | 404 | 413 | 503;
}> {}
