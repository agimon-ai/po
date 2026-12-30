import { Data } from 'effect';

export class AuditStoreOperationError extends Data.TaggedError('AuditStoreOperationError')<{
  readonly cause: unknown;
}> {}
