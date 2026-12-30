import { Data } from 'effect';

/** A provider could not answer a call. Never crosses a wire: the host turns it into one terminal `error` event. */
export class ProviderError extends Data.TaggedError('ProviderError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
