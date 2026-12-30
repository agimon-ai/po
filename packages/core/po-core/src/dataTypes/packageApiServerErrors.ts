import { Data } from 'effect';

export class PackageApiRequestFailure extends Data.TaggedError('PackageApiRequestFailure')<{
  readonly cause: unknown;
}> {}
