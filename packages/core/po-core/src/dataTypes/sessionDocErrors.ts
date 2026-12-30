import { Data } from 'effect';

/** Two plugins claimed one session document kind. */
export class SessionDocKindCollisionError extends Data.TaggedError('SessionDocKindCollisionError')<{
  readonly message: string;
  readonly kind: string;
  readonly ownerPackage: string;
  readonly claimedBy: string;
}> {}
