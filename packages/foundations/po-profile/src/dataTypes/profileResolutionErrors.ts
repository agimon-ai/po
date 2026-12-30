import { Data } from 'effect';

const PROFILE_RESTORE_REASONS = {
  timeout: 'profile_timeout',
  missing: 'profile_missing',
  'source-failed': 'profile_source_failed',
  'profile-changed': 'profile_changed',
  'invalid-default': 'open_failed',
} as const;

/** A profile capability, input or catalog is unavailable. Keeps the original failure as `cause`. */
export class ProfileUnavailableError extends Data.TaggedError('ProfileUnavailableError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ProfileRestoreError extends Data.TaggedError('ProfileRestoreError')<{
  readonly code: keyof typeof PROFILE_RESTORE_REASONS;
}> {
  override get message(): string {
    return `The saved profile could not be restored (${this.code}).`;
  }

  get lifecycleReason(): (typeof PROFILE_RESTORE_REASONS)[keyof typeof PROFILE_RESTORE_REASONS] {
    return PROFILE_RESTORE_REASONS[this.code];
  }

  get retryable(): boolean {
    return this.code === 'timeout' || this.code === 'source-failed' || this.code === 'profile-changed';
  }
}

export class ProfileResolutionInterrupted extends Data.TaggedError('ProfileResolutionInterrupted')<{
  readonly message: string;
}> {}
