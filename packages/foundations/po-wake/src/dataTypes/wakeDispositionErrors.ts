import { Data } from 'effect';

export class WakeDispositionStoreUnavailableError extends Data.TaggedError('WakeDispositionStoreUnavailableError')<{}> {
  override get message(): string {
    return 'Wake opportunity store is unavailable.';
  }
}
