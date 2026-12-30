import { Data } from 'effect';

export class SpanCallbackFailure extends Data.TaggedError('SpanCallbackFailure')<{ original: unknown }> {}
