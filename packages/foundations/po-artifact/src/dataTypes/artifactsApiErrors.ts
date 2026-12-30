import { Data } from 'effect';

/** Carries a read's original rejection until it is split into access failures and defects. */
export class ArtifactReadFailure extends Data.TaggedError('ArtifactReadFailure')<{ readonly cause: unknown }> {}
