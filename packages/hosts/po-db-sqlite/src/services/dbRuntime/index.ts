import {
  type DbCapabilities,
  type DbConnection,
  type DbDialectRuntime,
  fromSqliteDatabase,
  fromSqliteService,
  type PoDbAdapterService,
} from '@agimon-ai/po-contract/db';
import type { SqliteDatabase } from '@agimon-ai/po-contract/sqlite';
import type { SQL } from 'drizzle-orm';
import { SQLiteAsyncDialect } from 'drizzle-orm/sqlite-core';

import { PoSqliteDatabase, PoSqliteDrizzleSession } from '../drizzleSession';
import { bindSqliteTables, type SqliteModel } from '../model';

interface SchemaObject {
  readonly type: string;
  readonly name: string;
  readonly target: string;
  readonly sql: string | null;
}

/** A Drizzle SQLite database over a Po connection, for tests and tools that already hold one. */
export function sqliteDrizzle<T extends Record<string, unknown> = Record<string, never>>(connection: DbConnection) {
  const dialect = new SQLiteAsyncDialect();
  const session = new PoSqliteDrizzleSession(connection, connection, dialect, undefined);
  return new PoSqliteDatabase<T>('async', dialect, session as never, undefined);
}

/** Runs models on SQLite. Portable: Node, Durable Objects and SQLite WASM hosts inject this same object. */
export const sqliteDbRuntime: DbDialectRuntime = Object.freeze({
  abiVersion: 1,
  dialect: 'sqlite',
  bindModel: (factory, prefix) => bindSqliteTables(factory as SqliteModel['tables'], prefix),
  openQuery(executor) {
    // Only builders and raw statements leave this session, so no connection-level method an executor lacks is reached.
    const db = sqliteDrizzle(executor as DbConnection);
    return {
      db,
      rows: <T extends object>(statement: object) => db.all<T>(statement as SQL),
      write: async (statement) => {
        await db.run(statement as SQL);
      },
    };
  },
  async schemaObjects(executor) {
    const rows = await executor.all<SchemaObject>('SELECT type, name, tbl_name AS target, sql FROM sqlite_master');
    return new Map(rows.map((row) => [`${row.type}\0${row.name}\0${row.target}`, row.sql ?? '']));
  },
} satisfies DbDialectRuntime);

/** The adapter a host builds from its own SQLite opener, able to run models. */
export const sqliteDbAdapter = (
  service: Parameters<typeof fromSqliteService>[0],
  capabilities?: DbCapabilities,
): PoDbAdapterService => fromSqliteService(service, capabilities, sqliteDbRuntime);

/** A connection over one already-open SQLite database, able to run models. Closing it closes the database. */
export const sqliteDbConnection = (database: SqliteDatabase, capabilities?: DbCapabilities): DbConnection =>
  fromSqliteDatabase(database, capabilities, sqliteDbRuntime);
