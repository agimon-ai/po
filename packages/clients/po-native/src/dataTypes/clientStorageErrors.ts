import { Data } from 'effect';

export class HomeCacheStorageError extends Data.TaggedError('HomeCacheStorageError')<{
  readonly operation: 'open' | 'read' | 'write' | 'purgeHost' | 'purgeAll';
  readonly cause?: unknown;
}> {
  readonly code = 'home_cache_storage_error' as const;

  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : `Home cache ${this.operation} failed.`;
  }
}

export class OfflineOutboxStorageError extends Data.TaggedError('OfflineOutboxStorageError')<{
  readonly operation: 'open' | 'load' | 'save' | 'purge';
  readonly cause?: unknown;
}> {
  readonly code = 'offline_outbox_storage_error' as const;

  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : `Offline outbox ${this.operation} failed.`;
  }
}

export class HostChoicePreferenceError extends Data.TaggedError('HostChoicePreferenceError')<{
  readonly operation: 'select' | 'restore';
  readonly cause?: unknown;
}> {
  readonly code = 'host_choice_preference_error' as const;

  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : `Host choice preference ${this.operation} failed.`;
  }
}
