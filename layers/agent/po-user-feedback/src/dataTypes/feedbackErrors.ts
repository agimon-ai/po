import { Data } from 'effect';

/** Refused input. Stores report it without treating it as a storage failure. */
export class FeedbackInputError extends Data.TaggedError('FeedbackInputError')<{ readonly message: string }> {}

export class FeedbackReplyFailed extends Data.TaggedError('FeedbackReplyFailed')<{ readonly cause: unknown }> {}

export class FeedbackOperationFailed extends Data.TaggedError('FeedbackOperationFailed')<{ readonly cause: unknown }> {}
