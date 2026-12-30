import { Data } from 'effect';

/**
 * Thrown by test.skip() inside a test body to signal the test should be skipped.
 */
export class SkipTestError extends Data.TaggedError('SkipTestError')<{
  readonly reason?: string;
}> {
  readonly isSkip = true;

  override get message(): string {
    return this.reason ?? 'Skipped';
  }
}
