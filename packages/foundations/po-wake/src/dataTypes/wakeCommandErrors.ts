import { Data } from 'effect';

export class WakeStateReadError extends Data.TaggedError('WakeStateReadError')<{ readonly cause: unknown }> {}
