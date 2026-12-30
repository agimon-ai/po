import { Data } from 'effect';

/**
 * Carries a Promise rejection through runner Effects. Unwrap it with {@link runnerBoundaryCause} or
 * {@link rethrowRunnerCause} where the Effect returns to a Promise, so callers keep the original rejection.
 */
export class RunnerBoundaryFailure extends Data.TaggedError('RunnerBoundaryFailure')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** A runner refusal with a caller-visible message, such as a closed registry or an untrusted command. */
export class RunnerRefusal extends Data.TaggedError('RunnerRefusal')<{ readonly message: string }> {}
