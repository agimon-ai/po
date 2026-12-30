import { Data } from 'effect';

export class ReviewFileError extends Data.TaggedError('ReviewFileError')<{ message: string }> {}
