import { Data } from 'effect';

/** Inflating a workbook part went past the size its header declares. */
export class InflateLimitExceeded extends Data.TaggedError('InflateLimitExceeded')<{ readonly cause?: unknown }> {}

/** Inflating a workbook part failed for another reason, such as damaged data. */
export class InflateFailure extends Data.TaggedError('InflateFailure')<{ readonly cause: unknown }> {}
