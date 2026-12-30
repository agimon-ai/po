import { Data } from 'effect';

export class SessionStartupFailure extends Data.TaggedError('SessionStartupFailure')<{ readonly cause: unknown }> {}
