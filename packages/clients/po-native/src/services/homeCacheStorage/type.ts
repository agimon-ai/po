import type { CachedHomeEntry } from '@agimon-ai/po-web-dashboard/core';
import type { Effect } from 'effect';

import type { HomeCacheStorageError } from '../../dataTypes/clientStorageErrors';

export interface HomeDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: string[]): Promise<unknown>;
  getFirstAsync<T>(sql: string, ...params: string[]): Promise<T | null>;
}

export interface HomeCacheStorageService {
  readonly read: (key: string) => Effect.Effect<CachedHomeEntry | undefined, HomeCacheStorageError>;
  readonly write: (key: string, entry: CachedHomeEntry) => Effect.Effect<void, HomeCacheStorageError>;
  readonly purgeHost: (hostId: string) => Effect.Effect<void, HomeCacheStorageError>;
  readonly purgeAll: () => Effect.Effect<void, HomeCacheStorageError>;
}
