import { Data } from 'effect';

export class ReviewFailure extends Data.TaggedError('ReviewFailure')<{ cause?: unknown; message: string }> {}
