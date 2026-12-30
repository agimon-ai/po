import { Data } from 'effect';

export class CanvasPreviewError extends Data.TaggedError('CanvasPreviewError')<{
  readonly cause: unknown;
}> {}
