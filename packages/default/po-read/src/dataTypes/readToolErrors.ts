import { Data } from 'effect';

export class ReadFailed extends Data.TaggedError('ReadFailed')<{ readonly cause: unknown }> {}
