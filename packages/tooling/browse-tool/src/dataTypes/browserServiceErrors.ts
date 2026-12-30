import { Data } from 'effect';

export class RecordingStorageError extends Data.TaggedError('RecordingStorageError')<{
  readonly cause: unknown;
}> {}

export class RecordingAdmissionError extends Data.TaggedError('RecordingAdmissionError')<{
  readonly statusCode: 409 | 413 | 429;
  readonly code: string;
  readonly message: string;
}> {}

/**
 * Thrown when a per-profile browser launch cannot acquire its launch slot within
 * the configured timeout because another launch for the same profile is in progress.
 */
export class BrowserLaunchBusyError extends Data.TaggedError('BrowserLaunchBusyError')<{
  readonly profileName: string;
  readonly timeoutMs: number;
}> {
  override get message(): string {
    return `Browser launch for profile "${this.profileName}" is busy: another launch held the profile for more than ${this.timeoutMs}ms. Retry shortly, or use a different profile to run in parallel.`;
  }
}
