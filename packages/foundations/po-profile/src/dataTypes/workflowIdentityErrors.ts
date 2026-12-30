import { Data } from 'effect';

/** Typed refusal raised when a registered integration provider readiness check returns ready: false. */
export class ProfileProviderCheckError extends Data.TaggedError('ProfileProviderCheckError')<{
  readonly provider: string;
  readonly code: string;
  readonly reason: string;
  readonly transient: boolean;
}> {
  override get message(): string {
    return `Profile provider "${this.provider}" readiness check failed (${this.code}): ${this.reason}`;
  }
}
