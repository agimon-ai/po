import { Data } from 'effect';

/** A session could not be persisted or restored. Never crosses a wire. */
export class PersistError extends Data.TaggedError('PersistError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** A snapshot could not be exported or imported; nothing was written. */
export class StorageSnapshotError extends Data.TaggedError('StorageSnapshotError')<{
  readonly reason: 'not-empty' | 'invalid-snapshot' | 'source-changed';
  readonly message: string;
}> {}

/** The replay target refused a batch; batches before it are stored. */
export class SessionCopyError extends Data.TaggedError('SessionCopyError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Another owner holds a live lease on the session. */
export class SessionLeaseHeldError extends Data.TaggedError('SessionLeaseHeldError')<{
  readonly message: string;
  readonly sessionId: string;
}> {}

/** This owner's lease was taken over (or removed): its writes are refused. */
export class StaleSessionOwnerError extends Data.TaggedError('StaleSessionOwnerError')<{
  readonly message: string;
  readonly sessionId: string;
}> {}

export class BatchCopyFailure extends Data.TaggedError('BatchCopyFailure')<{ readonly cause: unknown }> {}

export class BatchRefusal extends Data.TaggedError('BatchRefusal')<{ readonly cause: Error }> {}

export type CollaborationStoreErrorCode =
  | 'access_revoked'
  | 'forbidden'
  | 'conflict'
  | 'not_found'
  | 'expired'
  | 'unavailable';

export class CollaborationStoreError extends Data.TaggedError('CollaborationStoreError')<{
  readonly code: CollaborationStoreErrorCode;
}> {}
