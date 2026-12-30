import type { DbExecutor } from '@agimon-ai/po-contract/db';
import type { PoDb } from '@agimon-ai/po-db';
import { executorQuery } from '@agimon-ai/po-db/drizzle';
import type { SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';

import type { RegistryModel } from './model';

const ownerPackage = '@agimon-ai/po-registry';
type Tables = RegistryModel['sqlite'];
export type Row<K extends keyof Tables> = Tables[K]['$inferSelect'];
type Where = SQL | undefined;
interface Repository<K extends keyof Tables> {
  select(where: Where): Promise<Row<K>[]>;
  insert(row: Row<K>): Promise<boolean>;
  update(row: Row<K>, where: Where): Promise<boolean>;
  remove(where: Where): Promise<boolean>;
}
export type Storage = { tables: Tables } & {
  [K in keyof Tables]: Repository<K>;
};

function repositories(tx: DbExecutor, lock: boolean): Storage {
  const q = executorQuery<RegistryModel>(tx, ownerPackage, 'registry');
  const { db, tables } = q;
  function repository<T extends SQLiteTable>(t: T, key: keyof Tables) {
    return {
      select: async (where: Where) => {
        const read = async () => (await db.select().from(t).where(where)) as T['$inferSelect'][];
        if (!lock) return read();
        return q.variant({
          default: read,
          postgres: async ({ db, tables }) => {
            const table: PgTable = tables[key];
            return (await db.select().from(table).where(where).for('update')) as T['$inferSelect'][];
          },
        });
      },
      insert: async (row: T['$inferInsert']) =>
        (await db.insert(t).values(row).onConflictDoNothing().returning()).length === 1,
      update: async (row: T['$inferInsert'], where: Where) =>
        (await db.update(t).set(row).where(where).returning()).length === 1,
      remove: async (where: Where) => (await db.delete(t).where(where).returning()).length === 1,
    };
  }
  return {
    tables,
    ports: repository(tables.ports, 'ports'),
    processes: repository(tables.processes, 'processes'),
    runtimeLocks: repository(tables.runtimeLocks, 'runtimeLocks'),
    fences: repository(tables.fences, 'fences'),
    openSessions: repository(tables.openSessions, 'openSessions'),
    transfers: repository(tables.transfers, 'transfers'),
  };
}
export function storage({ connection }: PoDb) {
  return {
    read: repositories(connection, false),
    transaction: <T>(fn: (tx: Storage) => Promise<T>) => connection.transaction((tx) => fn(transactionStorage(tx))),
  };
}
export function transactionStorage(tx: DbExecutor) {
  return repositories(tx, true);
}
