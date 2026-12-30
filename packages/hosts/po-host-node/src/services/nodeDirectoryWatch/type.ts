import type { PoLogLevel } from '@agimon-ai/po-contract/observability';

export interface DirectoryChange {
  /** The changed path relative to the watched directory; null when the platform does not name it. */
  readonly filename: string | null;
}

export interface DirectoryWatchOptions {
  readonly recursive?: boolean;
  /** Ends the watch. The iteration then rejects with an `AbortError`. */
  readonly signal: AbortSignal;
  /** Minimum log level passed into the watch worker thread. Defaults to 'info'. */
  readonly minimumLogLevel?: PoLogLevel;
}

/** Changes in a directory until `signal` aborts or the watch fails. It never keeps the process alive. */
export type DirectoryWatch = (directory: string, options: DirectoryWatchOptions) => AsyncIterable<DirectoryChange>;
