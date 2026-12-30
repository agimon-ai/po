import { Data } from 'effect';

export class PiExtensionHostError extends Data.TaggedError('PiExtensionHostError')<{
  readonly cause: unknown;
}> {}
