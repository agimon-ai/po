import { Data } from 'effect';

/** A refused board: 400 for an invalid document, 413 for one over a size limit. */
export class CanvasDocumentError extends Data.TaggedError('CanvasDocumentError')<{
  readonly message: string;
  readonly status: 400 | 413;
}> {}
