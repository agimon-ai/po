import { Data } from 'effect';

/** A refused or failed call: the same status and message the management HTTP API answers. */
export class ProfileAdminError extends Data.TaggedError('ProfileAdminError')<{
  readonly status: number;
  readonly message: string;
}> {}
