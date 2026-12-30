import { Data } from 'effect';

/** Thrown when a package reload is deferred because sessions or runners are still busy. */
export class PackageReloadDeferredError extends Data.TaggedError('PackageReloadDeferredError')<{
  readonly message: string;
}> {}
