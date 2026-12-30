import { Data } from 'effect';

/** config.yaml selects Postgres but the host cannot build the adapter. Nothing was opened. */
export class HostDatabaseError extends Data.TaggedError('HostDatabaseError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
