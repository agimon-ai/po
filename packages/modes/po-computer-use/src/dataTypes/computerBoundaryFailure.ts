import { Data } from 'effect';

/**
 * Carries a host or worker rejection through computer-use Effects. The cause is always an Error, as computerIo
 * has always reported. Unwrap it with {@link computerBoundaryCause} where an Effect returns to a Promise.
 */
export class ComputerBoundaryFailure extends Data.TaggedError('ComputerBoundaryFailure')<{ readonly cause: Error }> {
  override get message(): string {
    return this.cause.message;
  }
}

/** A computer-use refusal with a caller-visible message, such as an unsafe path or a closed session. */
export class ComputerRefusal extends Data.TaggedError('ComputerRefusal')<{ readonly message: string }> {}
