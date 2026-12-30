import { Data } from 'effect';

/** Carries a Chrome for Testing install or lookup failure through Effect; unwrapped where the Promise API rethrows it. */
export class ChromeForTestingOperationError extends Data.TaggedError('ChromeForTestingOperationError')<{
  readonly cause: unknown;
}> {}
