import type { OutboxItem, OutboxStorageAdapter } from '@agimon-ai/po-web-dashboard/core';
import { Context, Effect, Layer, Ref, Semaphore } from 'effect';

import { OfflineOutboxStorageError } from '../../dataTypes/clientStorageErrors';
import type { OfflineOutboxStorageService, OutboxDatabase } from './type';

export type { OfflineOutboxStorageService, OutboxDatabase } from './type';

/**
 * Expo SQLite storage for the offline outbox (plan 7.2). The bounded list is one row written in a single
 * transaction, so a relaunch restores exactly the prompts persisted before the composer cleared.
 */
const TABLE = 'po_offline_outbox';
const ROW = 'items';
const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)`;

/** DI contract for opening the offline outbox SQLite database. */
export class OutboxDatabaseOpener extends Context.Service<
  OutboxDatabaseOpener,
  { readonly open: () => Effect.Effect<OutboxDatabase, OfflineOutboxStorageError> }
>()('po-native/OutboxDatabaseOpener') {}

/** Native Effect service for persisted offline outbox storage. */
export class OfflineOutboxStorageTag extends Context.Service<OfflineOutboxStorageTag, OfflineOutboxStorageService>()(
  'po-native/OfflineOutboxStorage',
) {}

/** Builds an Effect-native SQLite offline outbox store with serialized lazy open and retry on open failure. */
export const makeOfflineOutboxStorage = (
  open: () => Effect.Effect<OutboxDatabase, OfflineOutboxStorageError>,
): Effect.Effect<OfflineOutboxStorageService> =>
  Effect.gen(function* () {
    const dbRef = yield* Ref.make<OutboxDatabase | undefined>(undefined);
    const gate = yield* Semaphore.make(1);

    const db = gate.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* Ref.get(dbRef);
        if (existing) return existing;
        const opened = yield* open();
        yield* Effect.tryPromise({
          try: () => opened.execAsync(CREATE_TABLE_SQL),
          catch: (cause) => new OfflineOutboxStorageError({ operation: 'open', cause }),
        });
        yield* Ref.set(dbRef, opened);
        return opened;
      }),
    );

    return {
      load: () =>
        Effect.gen(function* () {
          const opened = yield* db;
          const row = yield* Effect.tryPromise({
            try: () => opened.getFirstAsync<{ value: string }>(`SELECT value FROM ${TABLE} WHERE key = ?`, ROW),
            catch: (cause) => new OfflineOutboxStorageError({ operation: 'load', cause }),
          });
          if (row === null) return [];
          try {
            const parsed: unknown = JSON.parse(row.value);
            return Array.isArray(parsed) ? (parsed as OutboxItem[]) : [];
          } catch {
            // A corrupt row restores an empty outbox; the next save replaces it.
            return [];
          }
        }),
      save: (items) =>
        Effect.gen(function* () {
          const opened = yield* db;
          yield* Effect.tryPromise({
            try: () =>
              opened.withExclusiveTransactionAsync(async (tx) => {
                await tx.runAsync(
                  `INSERT INTO ${TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
                  ROW,
                  JSON.stringify(items),
                );
              }),
            catch: (cause) => new OfflineOutboxStorageError({ operation: 'save', cause }),
          });
        }),
      /** Removes every persisted item, for forgetCloud and host removal (plan 7.2 purge fencing). */
      purge: () =>
        Effect.gen(function* () {
          const opened = yield* db;
          yield* Effect.tryPromise({
            try: () => opened.runAsync(`DELETE FROM ${TABLE}`),
            catch: (cause) => new OfflineOutboxStorageError({ operation: 'purge', cause }),
          });
        }),
    };
  });

export const OfflineOutboxStorageLive = Layer.effect(
  OfflineOutboxStorageTag,
  Effect.gen(function* () {
    const opener = yield* OutboxDatabaseOpener;
    return yield* makeOfflineOutboxStorage(opener.open);
  }),
);

export const NativeOutboxDatabaseOpenerLive = Layer.succeed(OutboxDatabaseOpener, {
  open: () =>
    Effect.tryPromise({
      try: async () => {
        const { openDatabaseAsync } = await import('expo-sqlite');
        return (await openDatabaseAsync('po-offline-outbox-v1.db')) as unknown as OutboxDatabase;
      },
      catch: (cause) => new OfflineOutboxStorageError({ operation: 'open', cause }),
    }),
});

export function createSqliteOutboxStorage(open: () => Promise<OutboxDatabase>): OutboxStorageAdapter & {
  purge(): Promise<void>;
} {
  let database: Promise<OutboxDatabase> | undefined;
  const db = () =>
    (database ??= open().then(async (opened) => {
      await opened.execAsync(CREATE_TABLE_SQL);
      return opened;
    }));
  return {
    async load() {
      const row = await (await db()).getFirstAsync<{ value: string }>(`SELECT value FROM ${TABLE} WHERE key = ?`, ROW);
      if (row === null) return [];
      try {
        const parsed: unknown = JSON.parse(row.value);
        return Array.isArray(parsed) ? (parsed as OutboxItem[]) : [];
      } catch {
        // A corrupt row restores an empty outbox; the next save replaces it.
        return [];
      }
    },
    async save(items) {
      const opened = await db();
      await opened.withExclusiveTransactionAsync(async (tx) => {
        await tx.runAsync(
          `INSERT INTO ${TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          ROW,
          JSON.stringify(items),
        );
      });
    },
    /** Removes every persisted item, for forgetCloud and host removal (plan 7.2 purge fencing). */
    async purge() {
      await (await db()).runAsync(`DELETE FROM ${TABLE}`);
    },
  };
}

/** The app's outbox store on a fixed app-private database file. */
export const nativeOfflineOutboxStorage = createSqliteOutboxStorage(async () => {
  const { openDatabaseAsync } = await import('expo-sqlite');
  return (await openDatabaseAsync('po-offline-outbox-v1.db')) as unknown as OutboxDatabase;
});
