import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';

import { SqliteStorage, type SqliteStorageOptions } from '.';
import { createSqliteSchema } from './schema';

const READ_ONLY = 'Read-only durable storage';

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * Open v3 storage over a read-only connection. The schema guard's idempotent bootstrap statements are accepted
 * as no-ops and every other write throws, so opening can neither migrate nor write. Portable: no Node driver.
 * Pass the same `prefix` the writer used (Durable Object slots use `pc<slot>_`).
 */
export function openReadOnlySqliteStorage(
  database: SqliteDatabase,
  options: Pick<SqliteStorageOptions, 'prefix'> = {},
): Promise<SqliteStorage> {
  const versionTable = createSqliteSchema(options.prefix).tables.durableSchema;
  const bootstrapTable = new RegExp(`^CREATE TABLE IF NOT EXISTS ${escapeRegExp(versionTable)}\\s`, 'u');
  const bootstrapRow = `INSERT OR IGNORE INTO ${versionTable} (singleton, version) VALUES (1, 0)`;
  return SqliteStorage.open(
    {
      exec: (sql) => database.exec(sql),
      run: (sql, ...params) => database.run(sql, ...params),
      runCounted: (sql, ...params) => database.runCounted(sql, ...params),
      get: (sql, ...params) => database.get(sql, ...params),
      all: (sql, ...params) => database.all(sql, ...params),
      close: () => database.close(),
      transaction: (callback) =>
        callback({
          exec: async (sql) => {
            if (!bootstrapTable.test(sql)) throw new Error(READ_ONLY);
          },
          run: async (sql) => {
            if (sql !== bootstrapRow) throw new Error(READ_ONLY);
          },
          runCounted: async () => {
            throw new Error(READ_ONLY);
          },
          get: (sql, ...params) => database.get(sql, ...params),
          all: (sql, ...params) => database.all(sql, ...params),
        }),
    },
    { ...options, readOnly: true },
  );
}
