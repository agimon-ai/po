import { Data } from 'effect';

/**
 * Custom error for browser session conflicts
 */
export class BrowserSessionConflictError extends Data.TaggedError('BrowserSessionConflictError')<{
  readonly message: string;
  readonly pid: number | undefined;
  readonly userDataDir: string;
}> {}
