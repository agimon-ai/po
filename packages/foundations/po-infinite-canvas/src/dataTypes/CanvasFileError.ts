import { Data } from 'effect';

import type { CanvasFileStatus } from '../services/canvasFiles/type';

/** A refused canvas file operation, carrying the HTTP status a route answers with. */
export class CanvasFileError extends Data.TaggedError('CanvasFileError')<{
  readonly message: string;
  readonly status: CanvasFileStatus;
}> {}
