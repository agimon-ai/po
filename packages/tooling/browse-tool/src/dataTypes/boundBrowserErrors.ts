import { Data } from 'effect';

import type { BoundBrowserFailure } from '../services/BoundBrowserRuntime.js';

/** Carries a browser close or release rejection through Effect so callers can read the original error. */
export class BrowserRuntimeOperationError extends Data.TaggedError('BrowserRuntimeOperationError')<{
  readonly cause: unknown;
}> {}

/** A failure whose `reason` is safe to log and forward. The message never carries engine text. */
export class BoundBrowserError extends Data.TaggedError('BoundBrowserError')<{
  readonly reason: BoundBrowserFailure;
  readonly message: string;
}> {}
