import { Data } from 'effect';

/** The set, or what its change affects, is no longer what an approval or a prepared remove described. */
export class ScaffoldSetChangedError extends Data.TaggedError('ScaffoldSetChangedError')<{
  readonly message: string;
}> {}
