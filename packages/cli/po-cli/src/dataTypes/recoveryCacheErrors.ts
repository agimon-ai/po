import { Data } from 'effect';

/** Carries a loader's original rejection through the cache; unwrapped before it reaches the caller. */
export class RecoveryLoadFailure extends Data.TaggedError('RecoveryLoadFailure')<{ readonly cause: unknown }> {}
