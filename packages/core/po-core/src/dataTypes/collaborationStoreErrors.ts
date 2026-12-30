import { Data } from 'effect';

export class CollaborationStoreError extends Data.TaggedError('CollaborationStoreError')<{
  readonly code: 'access_revoked' | 'forbidden' | 'conflict' | 'not_found' | 'expired' | 'unavailable';
}> {}
