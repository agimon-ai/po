import { Data } from 'effect';

export class StopCascadeAbortFailed extends Data.TaggedError('StopCascadeAbortFailed')<{ readonly cause: unknown }> {}
