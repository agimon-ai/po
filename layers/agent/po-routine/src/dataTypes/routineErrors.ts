import { Data } from 'effect';

export class RoutineEvidenceError extends Data.TaggedError('RoutineEvidenceError')<{
  readonly cause: unknown;
}> {}
