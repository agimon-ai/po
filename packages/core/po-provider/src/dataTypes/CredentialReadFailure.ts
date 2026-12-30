import { Data } from 'effect';

export class CredentialReadFailure extends Data.TaggedError('CredentialReadFailure')<{ readonly cause: unknown }> {}
