import { Data } from 'effect';

import type { ProfileCoordinatorErrorReason } from '../services/ProfileCoordinator.js';

export class ProfileCoordinatorError extends Data.TaggedError('ProfileCoordinatorError')<{
  readonly reason: ProfileCoordinatorErrorReason;
  readonly message: string;
  readonly key?: string;
}> {}

/** Carries a rejected profile operation through the lock so the caller gets the original error back. */
export class ProfileOperationError extends Data.TaggedError('ProfileOperationError')<{ readonly cause: unknown }> {}
