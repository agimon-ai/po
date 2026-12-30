import type { CachedHomeEntry, HomeCacheStorage } from '@agimon-ai/po-web-dashboard/core';
import { Context, Effect, Layer, Ref, Semaphore } from 'effect';

import { HomeCacheStorageError } from '../../dataTypes/clientStorageErrors';
import type { HomeCacheStorageService, HomeDatabase } from './type';

export type { HomeCacheStorageService, HomeDatabase } from './type';

const CREATE_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS home_cache (key TEXT PRIMARY KEY NOT NULL, host TEXT NOT NULL, value TEXT NOT NULL)';

/** DI contract for opening the Home SQLite database. */
export class HomeDatabaseOpener extends Context.Service<
  HomeDatabaseOpener,
  { readonly open: () => Effect.Effect<HomeDatabase, HomeCacheStorageError> }
>()('po-native/HomeDatabaseOpener') {}

/** Native Effect service for persisted Home cache storage. */
export class HomeCacheStorageTag extends Context.Service<HomeCacheStorageTag, HomeCacheStorageService>()(
  'po-native/HomeCacheStorage',
) {}

/** Builds an Effect-native SQLite Home cache with serialized lazy open and retry on open failure. */
export const makeHomeCacheStorage = (
  open: () => Effect.Effect<HomeDatabase, HomeCacheStorageError>,
): Effect.Effect<HomeCacheStorageService> =>
  Effect.gen(function* () {
    const dbRef = yield* Ref.make<HomeDatabase | undefined>(undefined);
    const gate = yield* Semaphore.make(1);

    const db = gate.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* Ref.get(dbRef);
        if (existing) return existing;
        const opened = yield* open();
        yield* Effect.tryPromise({
          try: () => opened.execAsync(CREATE_TABLE_SQL),
          catch: (cause) => new HomeCacheStorageError({ operation: 'open', cause }),
        });
        yield* Ref.set(dbRef, opened);
        return opened;
      }),
    );

    return {
      read: (key) =>
        Effect.gen(function* () {
          const opened = yield* db;
          const row = yield* Effect.tryPromise({
            try: () => opened.getFirstAsync<{ value: string }>('SELECT value FROM home_cache WHERE key = ?', key),
            catch: (cause) => new HomeCacheStorageError({ operation: 'read', cause }),
          });
          if (!row) return undefined;
          try {
            return JSON.parse(row.value) as CachedHomeEntry;
          } catch {
            return undefined;
          }
        }),
      write: (key, entry) =>
        Effect.gen(function* () {
          const [, host] = JSON.parse(key) as string[];
          const opened = yield* db;
          yield* Effect.tryPromise({
            try: () =>
              opened.runAsync(
                'INSERT OR REPLACE INTO home_cache (key, host, value) VALUES (?, ?, ?)',
                key,
                host,
                JSON.stringify(entry),
              ),
            catch: (cause) => new HomeCacheStorageError({ operation: 'write', cause }),
          });
        }),
      purgeHost: (hostId) =>
        Effect.gen(function* () {
          const opened = yield* db;
          yield* Effect.tryPromise({
            try: () => opened.runAsync('DELETE FROM home_cache WHERE host = ?', hostId),
            catch: (cause) => new HomeCacheStorageError({ operation: 'purgeHost', cause }),
          });
        }),
      purgeAll: () =>
        Effect.gen(function* () {
          const opened = yield* db;
          yield* Effect.tryPromise({
            try: () => opened.runAsync('DELETE FROM home_cache'),
            catch: (cause) => new HomeCacheStorageError({ operation: 'purgeAll', cause }),
          });
        }),
    };
  });

export const HomeCacheStorageLive = Layer.effect(
  HomeCacheStorageTag,
  Effect.gen(function* () {
    const opener = yield* HomeDatabaseOpener;
    return yield* makeHomeCacheStorage(opener.open);
  }),
);

export const NativeHomeDatabaseOpenerLive = Layer.succeed(HomeDatabaseOpener, {
  open: () =>
    Effect.tryPromise({
      try: async () => {
        const { openDatabaseAsync } = await import('expo-sqlite');
        return openDatabaseAsync('po-home-cache-v1.db');
      },
      catch: (cause) => new HomeCacheStorageError({ operation: 'open', cause }),
    }),
});

export function createSqliteHomeCache(open: () => Promise<HomeDatabase>): HomeCacheStorage {
  let database: Promise<HomeDatabase> | undefined;
  const db = () =>
    (database ??= open()
      .then(async (opened) => {
        await opened.execAsync(CREATE_TABLE_SQL);
        return opened;
      })
      .catch((error: unknown) => {
        database = undefined;
        throw error;
      }));
  return {
    async read(key) {
      const row = await (
        await db()
      ).getFirstAsync<{ value: string }>('SELECT value FROM home_cache WHERE key = ?', key);
      if (!row) return undefined;
      try {
        return JSON.parse(row.value) as CachedHomeEntry;
      } catch {
        return undefined;
      }
    },
    async write(key, entry) {
      const [, host] = JSON.parse(key) as string[];
      await (
        await db()
      ).runAsync(
        'INSERT OR REPLACE INTO home_cache (key, host, value) VALUES (?, ?, ?)',
        key,
        host,
        JSON.stringify(entry),
      );
    },
    async purgeHost(hostId) {
      await (await db()).runAsync('DELETE FROM home_cache WHERE host = ?', hostId);
    },
    async purgeAll() {
      await (await db()).runAsync('DELETE FROM home_cache');
    },
  };
}

export const nativeHomeCache = createSqliteHomeCache(async () => {
  const { openDatabaseAsync } = await import('expo-sqlite');
  return openDatabaseAsync('po-home-cache-v1.db');
});
