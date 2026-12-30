import { Data } from 'effect';

/** Carries a loader's original rejection as a typed value until it is rethrown. */
export class SessionBundleLoadFailure extends Data.TaggedError('SessionBundleLoadFailure')<{
  readonly cause: unknown;
}> {}
