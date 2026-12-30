import { Data } from 'effect';

/** Carries an idle sweep rejection to the warning log. */
export class IdleCleanupSweepError extends Data.TaggedError('IdleCleanupSweepError')<{ readonly cause: unknown }> {}
