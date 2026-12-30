import type { OutboxItem, OutboxStorageAdapter } from '@agimon-ai/po-web-dashboard';
import { Effect } from 'effect';

/**
 * IndexedDB storage for the offline outbox (plan 7.1). One record holds the whole bounded list, written
 * in a single transaction, so a reload restores exactly what was persisted before the composer cleared.
 */
const DATABASE = 'po-offline-outbox';
const STORE = 'outbox';
const KEY = 'items';

async function request<T>(target: IDBRequest<T>): Promise<T> {
  const outcome = await Effect.runPromise(
    Effect.callback<{ ok: true; value: T } | { ok: false; error: Error }>((resume) => {
      const cleanup = () => {
        target.onsuccess = null;
        target.onerror = null;
      };
      target.onsuccess = () => {
        cleanup();
        resume(Effect.succeed({ ok: true, value: target.result }));
      };
      target.onerror = () => {
        cleanup();
        resume(Effect.succeed({ ok: false, error: target.error ?? new Error('IndexedDB request failed') }));
      };
      return Effect.sync(cleanup);
    }),
  );
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  const opening = factory.open(DATABASE, 1);
  opening.onupgradeneeded = () => {
    if (!opening.result.objectStoreNames.contains(STORE)) opening.result.createObjectStore(STORE);
  };
  return request(opening).then((database) => {
    // A sign-out purge in another renderer must not block on this idle connection.
    database.onversionchange = () => database.close();
    return database;
  });
}

/** Returns undefined where IndexedDB is unavailable (private mode, old engines); the outbox then stays in memory. */
export function createIndexedDbOutboxStorage(
  factory: IDBFactory | undefined = globalThis.indexedDB,
): OutboxStorageAdapter | undefined {
  if (factory === undefined) return undefined;
  let database: Promise<IDBDatabase> | undefined;
  const db = () => (database ??= openDatabase(factory));
  return {
    async load() {
      const store = (await db()).transaction(STORE, 'readonly').objectStore(STORE);
      const stored = await request<unknown>(store.get(KEY));
      return Array.isArray(stored) ? (stored as OutboxItem[]) : [];
    },
    async save(items) {
      const transaction = (await db()).transaction(STORE, 'readwrite');
      transaction.objectStore(STORE).put([...items], KEY);
      const writeError = await Effect.runPromise(
        Effect.callback<Error | undefined>((resume) => {
          const cleanup = () => {
            transaction.oncomplete = null;
            transaction.onerror = null;
            transaction.onabort = null;
          };
          transaction.oncomplete = () => {
            cleanup();
            resume(Effect.undefined);
          };
          transaction.onerror = () => {
            cleanup();
            resume(Effect.succeed(transaction.error ?? new Error('IndexedDB write failed')));
          };
          transaction.onabort = () => {
            cleanup();
            resume(Effect.succeed(transaction.error ?? new Error('IndexedDB write aborted')));
          };
          return Effect.sync(cleanup);
        }),
      );
      if (writeError !== undefined) throw writeError;
    },
  };
}

/** Removes every persisted outbox item, for sign-out and host purges (plan 7.1 purge fencing). Throws on failure. */
export async function purgeIndexedDbOutbox(factory: IDBFactory | undefined = globalThis.indexedDB): Promise<void> {
  if (factory === undefined) return;
  await request(factory.deleteDatabase(DATABASE));
}
