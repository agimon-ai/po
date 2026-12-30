import { Data } from 'effect';

/** A worker could not start or exchange IPC messages; the original failure stays in cause. */
export class WorkerIpcError extends Data.TaggedError('WorkerIpcError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
