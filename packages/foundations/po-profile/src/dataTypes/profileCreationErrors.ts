import { Data } from 'effect';

/** A refusal with the HTTP status that describes it. Messages never echo request values. */
export class ProfileCreationError extends Data.TaggedError('ProfileCreationError')<{
  readonly status: 409 | 422 | 500;
  readonly message: string;
}> {}
