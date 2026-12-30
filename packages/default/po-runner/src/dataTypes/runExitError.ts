import { Data } from 'effect';

/** A supervision error reported only after the process is known to be gone. */
export class RunExitError extends Data.TaggedError('RunExitError')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}
