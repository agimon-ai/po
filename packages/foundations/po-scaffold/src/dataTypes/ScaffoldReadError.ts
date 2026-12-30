import { Data } from 'effect';

export class ScaffoldReadError extends Data.TaggedError('ScaffoldReadError')<{ readonly cause: unknown }> {}
