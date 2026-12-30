import { Data } from 'effect';

export class DesktopLifecycleFailure extends Data.TaggedError('DesktopLifecycleFailure')<{
  readonly original: unknown;
}> {}
