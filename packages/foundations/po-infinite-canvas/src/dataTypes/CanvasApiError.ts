import { Data } from 'effect';

/** A refused call: `status` is the HTTP status (`409` for a board changed elsewhere, `404` for a missing file). */
export class CanvasApiError extends Data.TaggedError('CanvasApiError')<{
  readonly message: string;
  readonly status: number;
}> {}
