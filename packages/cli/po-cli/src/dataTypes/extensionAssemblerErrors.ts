import { Data } from 'effect';

/** A fixed host package selected as a feature: a configuration error that tolerance never hides. */
export class FixedPackageSelectionError extends Data.TaggedError('FixedPackageSelectionError')<{
  readonly message: string;
}> {}
