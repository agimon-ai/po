import { Data } from 'effect';

export class HarnessWriteFailure extends Data.TaggedError('HarnessWriteFailure')<{ readonly cause: unknown }> {}
export class HarnessToolFailure extends Data.TaggedError('HarnessToolFailure')<{ readonly cause: unknown }> {}
