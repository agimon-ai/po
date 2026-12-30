import type { Effect } from 'effect';

import type { HomeCacheStorageError, OfflineOutboxStorageError } from '../../dataTypes/clientStorageErrors';
import type { HomeDatabase } from '../homeCacheStorage/type';
import type { HostChoiceSecureStorage } from '../hostChoicePreference/type';
import type { OutboxDatabase } from '../offlineOutboxStorage/type';

export interface ClientStorageDependencies {
  readonly openHomeDatabase: () => Effect.Effect<HomeDatabase, HomeCacheStorageError>;
  readonly openOutboxDatabase: () => Effect.Effect<OutboxDatabase, OfflineOutboxStorageError>;
  readonly secureStorage: HostChoiceSecureStorage;
}
