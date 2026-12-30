import { Data } from 'effect';

/**
 * Carries a host, worker or browser rejection through Voice Effects with the original value as `cause`.
 * Unwrap it with {@link voiceBoundaryCause} wherever an Effect returns to a Promise, a callback or a log.
 */
export class VoiceBoundaryFailure extends Data.TaggedError('VoiceBoundaryFailure')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** A Voice refusal with a caller-visible message, such as a closed client or an expired negotiation. */
export class VoiceRefusal extends Data.TaggedError('VoiceRefusal')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Wraps a rejection and keeps the raw value as the cause. */
export function voiceBoundaryFailure(cause: unknown): VoiceBoundaryFailure {
  return cause instanceof VoiceBoundaryFailure ? cause : new VoiceBoundaryFailure({ cause });
}

/**
 * Wraps a rejection whose callers have always seen an Error. Non-Error values become `new Error(String(value))`
 * unless the site passes its own fallback.
 */
export function voiceErrorFailure(
  cause: unknown,
  fallback: (cause: unknown) => Error = (value) => new Error(String(value)),
): VoiceBoundaryFailure {
  if (cause instanceof VoiceBoundaryFailure) return cause;
  return new VoiceBoundaryFailure({ cause: cause instanceof Error ? cause : fallback(cause) });
}

/** The original value behind a {@link VoiceBoundaryFailure}; any other value is returned unchanged. */
export function voiceBoundaryCause(error: unknown): unknown {
  return error instanceof VoiceBoundaryFailure ? error.cause : error;
}

/** The original Error behind a failure that was produced by {@link voiceErrorFailure} or a refusal. */
export function voiceFailureError(error: Error): Error {
  return error instanceof VoiceBoundaryFailure && error.cause instanceof Error ? error.cause : error;
}

/** Promise rejection handler that restores the original rejection value. */
export function rethrowVoiceCause(error: unknown): never {
  throw voiceBoundaryCause(error);
}
