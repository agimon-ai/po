import { Data } from 'effect';

/** Carries the hook's original failure through the span; unwrapped before it reaches the caller. */
export class CacheObserveFailure extends Data.TaggedError('CacheObserveFailure')<{ readonly cause: unknown }> {}

export class OptimizerStorageError extends Data.TaggedError('OptimizerStorageError')<{ readonly cause: unknown }> {}
