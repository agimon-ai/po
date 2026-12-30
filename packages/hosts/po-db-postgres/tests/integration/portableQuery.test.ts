import { type DbConnection, type DbDialectModel, sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { createPoDb, type PoDbHandle, type ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { defineSqliteModel, type SqliteModelTools } from '@agimon-ai/po-db-sqlite/schema';
import { executorQuery } from '@agimon-ai/po-db/drizzle';
import type { DbModelOf } from '@agimon-ai/po-db/model';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { eq, sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import * as lite from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';

import { definePostgresModel, type PostgresModelTools } from '../../src/exports/schema';
import { openPgliteConnection } from '../../src/exports/testing';

const ownerPackage = '@test/portable';
const prefix = sanitizePluginDbPrefix(ownerPackage);
const factories = {
  sqlite: vi.fn(({ table }: SqliteModelTools) => ({
    notes: table('notes', { id: lite.text('id').primaryKey(), revision: lite.integer('revision').notNull() }),
  })),
  postgres: vi.fn(({ table }: PostgresModelTools) => ({
    notes: table('notes', {
      id: pg.text('id').primaryKey(),
      revision: pg.bigint('revision', { mode: 'number' }).notNull(),
    }),
  })),
};
const sqlite = defineSqliteModel(factories.sqlite);
const postgres = definePostgresModel(factories.postgres);
const models = { sqlite: { notes: sqlite }, postgres: { notes: postgres } };
type NotesModel = DbModelOf<'notes', typeof sqlite, typeof postgres>;

/** Written once. Nothing here names a dialect. */
function notes(tx: ScopedPoDbTransaction) {
  const { db, tables, rows, write } = tx.query<NotesModel>('notes');
  const { notes: table } = tables;
  return {
    save: (id: string, revision: number) =>
      db.insert(table).values({ id, revision }).onConflictDoUpdate({ target: table.id, set: { revision } }).returning(),
    find: (id: string) => db.select().from(table).where(eq(table.id, id)),
    bump: (id: string) =>
      db
        .update(table)
        .set({ revision: sql`${table.revision} + 1` })
        .where(eq(table.id, id))
        .returning({ revision: table.revision }),
    remove: (id: string) => db.delete(table).where(eq(table.id, id)).returning({ id: table.id }),
    ids: () => rows<{ id: string }>(sql`SELECT id FROM ${table} ORDER BY id`),
    clear: () => write(sql`DELETE FROM ${table}`),
  };
}

describe.each([
  { dialect: 'sqlite' as const, other: 'postgres' as const, open: (): Promise<PoDbHandle> => createTestPoDb() },
  {
    dialect: 'postgres' as const,
    other: 'sqlite' as const,
    open: async (): Promise<PoDbHandle> => createPoDb({ connection: await openPgliteConnection() }),
  },
])('one service on $dialect', ({ dialect, other, open }) => {
  it('runs the same queries, rolls back, and never builds the other dialect', async () => {
    factories[other].mockClear();
    const db = await open();
    try {
      const raw = db.namespace(prefix, { ownerPackage });
      await raw.connection.exec(`CREATE TABLE ${prefix}_notes (id TEXT PRIMARY KEY, revision BIGINT NOT NULL)`);
      const ns = scopedNamespace(raw, db, models[dialect]);
      expect(ns.dialect).toBe(dialect);
      const store = notes(ns);
      expect(await store.save('a', 1)).toEqual([{ id: 'a', revision: 1 }]);
      expect(await store.save('a', 5)).toEqual([{ id: 'a', revision: 5 }]);
      await store.save('b', 1);
      expect(await store.bump('a')).toEqual([{ revision: 6 }]);
      expect(await store.find('a')).toEqual([{ id: 'a', revision: 6 }]);
      expect(await store.ids()).toEqual([{ id: 'a' }, { id: 'b' }]);
      await expect(
        ns.transaction(async (tx) => {
          await notes(tx).clear();
          expect(await notes(tx).ids()).toEqual([]);
          throw new Error('undo');
        }),
      ).rejects.toThrow('undo');
      expect(await store.remove('b')).toEqual([{ id: 'b' }]);
      expect(await store.remove('missing')).toEqual([]);
      expect(await store.ids()).toEqual([{ id: 'a' }]);
      expect(factories[other]).not.toHaveBeenCalled();
    } finally {
      await db.close();
    }
  });

  it('runs one variant branch on the same transaction, by model name', async () => {
    const db = await open();
    try {
      const raw = db.namespace(prefix, { ownerPackage });
      await raw.connection.exec(`CREATE TABLE ${prefix}_notes (id TEXT PRIMARY KEY, revision BIGINT NOT NULL)`);
      factories[other].mockClear();
      const ns = scopedNamespace(raw, db, models[dialect]);
      const inactive = vi.fn();
      await expect(
        ns.transaction(async (tx) => {
          const q = tx.query<NotesModel>('notes');
          const { notes: table } = q.tables;
          await q.db.insert(table).values({ id: "o'x", revision: 1 });
          await q.db.insert(table).values({ id: "o'x", revision: 9 }).onConflictDoNothing();
          const position = q.variant({
            sqlite: ({ tables }) => sql<number>`instr(${tables.notes.id}, ${"'"})`,
            postgres: ({ tables }) => sql<number>`strpos(${tables.notes.id}, ${"'"})`,
          });
          expect(position).not.toBeInstanceOf(Promise);
          expect(await q.rows(sql`SELECT id, revision FROM ${table} WHERE ${position} = ${2}`)).toEqual([
            { id: "o'x", revision: 1 },
          ]);
          const locked = q.variant({
            default: ({ db, tables }) => db.select({ id: tables.notes.id }).from(tables.notes),
            postgres: ({ db, tables }) => db.select({ id: tables.notes.id }).from(tables.notes).for('update'),
          });
          expect(await locked).toEqual([{ id: "o'x" }]);
          expect(q.variant({ [dialect]: () => dialect, [other]: inactive } as never)).toBe(dialect);
          expect(inactive).not.toHaveBeenCalled();
          expect(() => q.variant({ [other]: inactive } as never)).toThrow('no ' + dialect);
          expect(() => q.variant({ default: inactive, mysql: inactive } as never)).toThrow('Unknown query variant');
          throw new Error('undo');
        }),
      ).rejects.toThrow('undo');
      expect(await notes(ns).ids()).toEqual([]);
      expect(factories[other]).not.toHaveBeenCalled();
      expect(() => ns.query<NotesModel & { name: 'gone' }>('gone' as never)).toThrow('No database model "gone"');
    } finally {
      await db.close();
    }
  });

  it('keeps executor queries inside the supplied transaction and savepoint', async () => {
    const db = await open();
    try {
      db.admitModels(ownerPackage, models[dialect]);
      const { connection } = db.namespace(prefix, { ownerPackage });
      await connection.exec(`CREATE TABLE ${prefix}_notes (id TEXT PRIMARY KEY, revision BIGINT NOT NULL)`);
      await connection.transaction(async (tx) => {
        const { db: query, tables } = executorQuery<NotesModel>(tx, ownerPackage, 'notes');
        await query.insert(tables.notes).values({ id: 'kept', revision: 1 });
        await tx.exec('SAVEPOINT nested');
        await query.insert(tables.notes).values({ id: 'dropped', revision: 1 });
        await tx.exec('ROLLBACK TO SAVEPOINT nested');
      });
      await expect(
        connection.transaction(async (tx) => {
          const { db: query, tables } = executorQuery<NotesModel>(tx, ownerPackage, 'notes');
          await query.delete(tables.notes);
          throw new Error('undo');
        }),
      ).rejects.toThrow('undo');
      const { db: query, tables } = executorQuery<NotesModel>(connection, ownerPackage, 'notes');
      expect(await query.select().from(tables.notes)).toEqual([{ id: 'kept', revision: 1 }]);
    } finally {
      await db.close();
    }
  });

  it('refuses tables outside the namespace and a runtime for another dialect', async () => {
    const db = await open();
    try {
      const raw = db.namespace(prefix, { ownerPackage });
      const outside = {
        dialect,
        tables: () =>
          dialect === 'sqlite'
            ? { notes: lite.sqliteTable('elsewhere_notes', { id: lite.text('id') }) }
            : { notes: pg.pgTable('elsewhere_notes', { id: pg.text('id') }) },
      };
      const query = (connection: DbConnection, notes: DbDialectModel) => () =>
        scopedNamespace({ ...raw, connection }, db, { notes }).query<NotesModel>('notes');
      expect(query(raw.connection, outside)).toThrow('outside admitted database namespace');
      expect(query(raw.connection, models[other].notes)).toThrow(`holds ${other} tables`);
      expect(query({ ...raw.connection, dialect: 'mysql' }, models[dialect].notes)).toThrow(
        `paired a ${dialect} query runtime with a mysql database`,
      );
    } finally {
      await db.close();
    }
  });
});
