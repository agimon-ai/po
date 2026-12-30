import { Data } from 'effect';

export class ReadHelpError extends Data.TaggedError('ReadHelpError')<{ readonly cause: unknown }> {}
