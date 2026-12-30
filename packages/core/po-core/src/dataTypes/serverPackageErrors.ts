import { Data } from 'effect';

export class MigrationAdmissionFailure extends Data.TaggedError('MigrationAdmissionFailure')<{
  readonly cause: unknown;
  readonly message: string;
}> {}
