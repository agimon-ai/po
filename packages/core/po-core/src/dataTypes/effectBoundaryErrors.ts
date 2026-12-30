import { Data } from 'effect';

/**
 * Carries a caller- or plugin-supplied rejection through po-core Effects. po-core unwraps it with
 * `poBoundaryCause` wherever the error leaves Effect, so callers still receive the original value.
 */
export class PoBoundaryFailure extends Data.TaggedError('PoBoundaryFailure')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** A po-core refusal with a caller-visible message, such as a full resource queue or a disposed host. */
export class PoRefusal extends Data.TaggedError('PoRefusal')<{ readonly message: string }> {}
