import { Data } from 'effect';

const ENVIRONMENT_CHANGED_MESSAGE = 'Environment changed. Start this action again.';

/** Raised when the active environment binding no longer matches the admitted selection. */
export class EnvironmentChangedError extends Data.TaggedError('EnvironmentChangedError')<{}> {
  override get message(): string {
    return ENVIRONMENT_CHANGED_MESSAGE;
  }
}
