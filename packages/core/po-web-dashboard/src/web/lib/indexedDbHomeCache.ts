import { Effect } from 'effect';

import { dashboardLogger } from './dashboardLogger';
import type { CachedHomeEntry, HomeCacheStorage } from './homeReadState';
import { accountRelayPartition, onAccountRelayChange } from './hostIdentity';

const STORE = 'home';

export function createIndexedDbHomeCache(factory: IDBFactory): HomeCacheStorage {
  let database: Promise<IDBDatabase> | undefined;
  function open() {
    return (database ??= Effect.runPromise(
      Effect.callback<IDBDatabase, unknown>((resume) => {
        const request = factory.open('po-home-cache', 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE).createIndex('host', 'hostId');
        request.onerror = () => {
          database = undefined;
          resume(Effect.fail(request.error));
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            database = undefined;
          };
          resume(Effect.succeed(db));
        };
      }),
    ));
  }
  async function transaction(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) {
    const tx = (await open()).transaction(STORE, mode);
    await Effect.runPromise(
      Effect.callback<void, unknown>((resume) => {
        tx.oncomplete = () => resume(Effect.void);
        tx.onabort = () => resume(Effect.fail(tx.error));
        run(tx.objectStore(STORE));
      }),
    );
  }
  return {
    async read(key) {
      const [, hostId] = JSON.parse(key) as string[];
      const partition = accountRelayPartition(hostId);
      if (partition === null) return undefined;
      let entry: CachedHomeEntry | undefined;
      await transaction('readonly', (store) => {
        const request = store.get([partition ?? 'direct', key]);
        request.onsuccess = () => {
          entry = request.result?.entry;
        };
      });
      return partition === accountRelayPartition(hostId) ? entry : undefined;
    },
    write(key, entry) {
      const [, hostId] = JSON.parse(key) as string[];
      const partition = accountRelayPartition(hostId);
      if (partition === null) return Promise.resolve();
      return transaction('readwrite', (store) => {
        if (accountRelayPartition(hostId) === partition) store.put({ hostId, entry }, [partition ?? 'direct', key]);
      });
    },
    purgeHost(hostId) {
      return transaction('readwrite', (store) => {
        const keys = store.index('host').getAllKeys(hostId);
        keys.onsuccess = () => {
          for (const key of keys.result) store.delete(key);
        };
      });
    },
    purgeAll: () =>
      transaction('readwrite', (store) => {
        store.clear();
      }),
  };
}

let cache: HomeCacheStorage | undefined;
onAccountRelayChange((hostId) => {
  void cache?.purgeHost(hostId).catch((error: unknown) =>
    dashboardLogger.warn('Failed to purge home cache after account relay change:', {
      errorName: error instanceof Error ? error.name : typeof error,
    }),
  );
});
export function browserHomeCache() {
  try {
    return globalThis.indexedDB ? (cache ??= createIndexedDbHomeCache(globalThis.indexedDB)) : undefined;
  } catch {
    // Private browsing can deny access to the factory itself.
    return undefined;
  }
}
