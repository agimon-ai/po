import { Data } from 'effect';

import type { VideoEditorErrorCode } from '../types/videoEditor';

/** A refusal the caller can act on. `status` is the HTTP status the session API answers with. */
export class VideoEditorError extends Data.TaggedError('VideoEditorError')<{
  readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 500 | 503;
  readonly message: string;
  readonly code?: VideoEditorErrorCode | undefined;
  readonly suggestedName?: string | undefined;
  readonly cause?: unknown;
}> {}
