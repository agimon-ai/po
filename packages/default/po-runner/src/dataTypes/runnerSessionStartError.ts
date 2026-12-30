import { Data } from 'effect';

/** Session runner setup failed before the root could publish its contracts. */
export class RunnerSessionStartError extends Data.TaggedError('RunnerSessionStartError')<{ readonly cause: unknown }> {}
