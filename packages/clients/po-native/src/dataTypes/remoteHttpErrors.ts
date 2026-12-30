import { Data } from 'effect';

export class SealedChannelRetiredError extends Data.TaggedError('SealedChannelRetiredError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  readonly code = 'sealed_channel_retired' as const;
}

export class UnterminatedExchangeAbortError extends Data.TaggedError('UnterminatedExchangeAbortError')<{
  readonly cause?: unknown;
}> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : 'Sealed HTTP exchange ignored abort.';
  }
}
