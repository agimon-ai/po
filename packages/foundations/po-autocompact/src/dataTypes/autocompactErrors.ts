import { Data } from 'effect';

/** Carries the span callback's original failure through the span; unwrapped before it reaches the caller. */
export class AutocompactSpanFailure extends Data.TaggedError('AutocompactSpanFailure')<{ readonly cause: unknown }> {}

/** Carries a callback's original failure through the Effect channel; unwrapped before it reaches callers. */
export class AutocompactCallbackFailure extends Data.TaggedError('AutocompactCallbackFailure')<{
  readonly cause: unknown;
}> {}
