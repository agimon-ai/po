import { Data } from 'effect';

/**
 * Carries a caller-supplied rejection (mount, cleanup, discovery, publish, abort) through DI Effects.
 * po-di unwraps it with {@link diBoundaryCause} wherever an error leaves the package, so callers still
 * receive the original value.
 */
export class DiBoundaryFailure extends Data.TaggedError('DiBoundaryFailure')<{ readonly cause: unknown }> {}

/** A DI refusal with a caller-visible message, such as a quarantined build or a reentrant transaction. */
export class DiRefusal extends Data.TaggedError('DiRefusal')<{ readonly message: string }> {}
