import { Data } from 'effect';

export class NativeReleaseError extends Data.TaggedError('NativeReleaseError')<{
  readonly message: string;
}> {}
