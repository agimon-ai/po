import { SqliteStorage, type SqliteStorageOptions } from '@agimon-ai/po-persist/sqlite';

import { type NodeSqliteDatabaseOptions, openNodeSqliteDatabase } from './driver';

/** Open v3 durable storage over a Node SQLite file; closing the storage closes the file. */
export async function openNodeSqliteStorage(
  path: string,
  options: SqliteStorageOptions & { readonly database?: NodeSqliteDatabaseOptions } = {},
): Promise<SqliteStorage> {
  const { database, ...storage } = options;
  return SqliteStorage.open(await openNodeSqliteDatabase(path, database), storage);
}

// The Node driver, for the lock-owned session files of sqliteSessionStorage.
export {
  NodeSqliteDatabase,
  type NodeSqliteDatabaseOptions,
  type NodeSqliteMode,
  openNodeSqliteDatabase,
} from './driver';
