import type { DbConnection, DbDialectRuntime } from '@agimon-ai/po-contract/db';
import type { SQL } from 'drizzle-orm';

import { PoPgDatabase, PoPgDialect, PoPgDrizzleSession } from '../drizzleSession';
import { bindPostgresTables, type PostgresModel } from '../model';
import { schemaObjects } from './schemaObjects';

/** A Drizzle Postgres database over a Po connection, for tests and tools that already hold one. */
export function postgresDrizzle<T extends Record<string, unknown> = Record<string, never>>(connection: DbConnection) {
  const dialect = new PoPgDialect();
  const session = new PoPgDrizzleSession(connection, connection, dialect, undefined);
  return new PoPgDatabase<T>(dialect, session as never, undefined);
}

/** Runs models on PostgreSQL. Holds no pool and imports no driver. */
export const postgresDbRuntime: DbDialectRuntime = Object.freeze({
  abiVersion: 1,
  dialect: 'postgres',
  bindModel: (factory, prefix) => bindPostgresTables(factory as PostgresModel['tables'], prefix),
  openQuery(executor) {
    // Only builders and raw statements leave this session, so no connection-level method an executor lacks is reached.
    const db = postgresDrizzle(executor as DbConnection);
    return {
      db,
      rows: async <T extends object>(statement: object) =>
        (await db.execute<T & Record<string, unknown>>(statement as SQL)) as T[],
      write: async (statement) => {
        await db.execute(statement as SQL);
      },
    };
  },
  schemaObjects,
} satisfies DbDialectRuntime);
