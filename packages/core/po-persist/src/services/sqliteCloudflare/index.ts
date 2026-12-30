import { SqliteStorage, type SqliteStorageOptions } from '../sqliteStorage';
import { DurableObjectSqliteDatabase, type DurableObjectSqliteStorage } from './driver';

/** Open v3 durable storage over a Durable Object's SQLite storage (`ctx.storage`). */
export function openDurableObjectSqliteStorage(
  storage: DurableObjectSqliteStorage,
  options: SqliteStorageOptions = {},
): Promise<SqliteStorage> {
  return SqliteStorage.open(new DurableObjectSqliteDatabase(storage), options);
}

export { DurableObjectSqliteDatabase, type DurableObjectSqliteStorage } from './driver';
