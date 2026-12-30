import type { OutboxItem } from '@agimon-ai/po-web-dashboard/core';
import type { Effect } from 'effect';

import type { OfflineOutboxStorageError } from '../../dataTypes/clientStorageErrors';

export interface OutboxDatabase {
  execAsync(sql: string): Promise<void>;
  getFirstAsync<T>(sql: string, ...params: unknown[]): Promise<T | null>;
  runAsync(sql: string, ...params: unknown[]): Promise<unknown>;
  withExclusiveTransactionAsync(work: (tx: Pick<OutboxDatabase, 'runAsync'>) => Promise<void>): Promise<void>;
}

export interface OfflineOutboxStorageService {
  readonly load: () => Effect.Effect<OutboxItem[], OfflineOutboxStorageError>;
  readonly save: (items: OutboxItem[]) => Effect.Effect<void, OfflineOutboxStorageError>;
  readonly purge: () => Effect.Effect<void, OfflineOutboxStorageError>;
}
