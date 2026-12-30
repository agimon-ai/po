import { Data } from 'effect';

export class DrainBorrowError extends Data.TaggedError('DrainBorrowError')<{ readonly cause: unknown }> {}
