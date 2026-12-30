import { Data } from 'effect';

export class SpaceIoError extends Data.TaggedError('SpaceIoError')<{ readonly cause: unknown }> {}
