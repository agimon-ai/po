import {
  sanitizePluginDbPrefix,
  type DbConnection,
  UnsupportedCapabilityError,
  UnsupportedDialectError,
} from '@agimon-ai/po-contract/db';
import { sqliteDrizzle } from '@agimon-ai/po-db-sqlite';
import { poSqliteTable } from '@agimon-ai/po-db-sqlite/schema';
import { eq, sql } from 'drizzle-orm';
import { integer, text } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { executorQuery } from '../../src/exports/drizzle';
import type { DbModelDescriptor } from '../../src/exports/model';
import { createTestPoDb, scopedNamespace } from '../../src/exports/testing';
import type { PoDbHandle } from '../../src/services/poDb/type';
import { bundle } from '../support/migrations';
const prefix = sanitizePluginDbPrefix('@test/notes');
const table = poSqliteTable(prefix);
const authors = table('authors', { id: integer('id').primaryKey(), name: text('name').notNull() });
const items = table('items', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  authorId: integer('author_id').notNull(),
});

type NotesModel = DbModelDescriptor<'notes', { authors: typeof authors }>;
const notes = { dialect: 'sqlite', tables: () => ({ authors }) } as const;

const NOTES_MIGRATIONS = bundle([
  'CREATE TABLE ' + prefix + '_authors (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
  'CREATE TABLE ' + prefix + '_items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, author_id INTEGER NOT NULL)',
]);
describe('sqliteDrizzle over a Po connection', () => {
  let db: PoDbHandle;

  beforeEach(async () => {
    db = await createTestPoDb();
    await db.migrate(prefix, NOTES_MIGRATIONS, { ownerPackage: '@test/notes' });
  });

  afterEach(async () => {
    await db.close();
  });

  it('hydrates one positional row without loading the whole result', async () => {
    const orm = sqliteDrizzle({
      ...db.connection,
      getRow: async () => [1, 'Ada'],
      allRows: async () => {
        throw new Error('unexpected allRows');
      },
    });
    expect(await orm.select().from(authors).get()).toEqual({ id: 1, name: 'Ada' });
  });
  it('prefixes tables and inserts, selects, updates and counts', async () => {
    const orm = sqliteDrizzle(db.namespace(prefix, { ownerPackage: '@test/notes' }).connection);
    await orm.insert(authors).values({ id: 1, name: 'Ada' });
    expect(await orm.select().from(authors)).toEqual([{ id: 1, name: 'Ada' }]);
    expect(await orm.select().from(authors).where(eq(authors.id, 1)).get()).toEqual({ id: 1, name: 'Ada' });
    expect(await orm.select().from(authors).where(eq(authors.id, 2)).get()).toBeUndefined();
    expect(await orm.update(authors).set({ name: 'Grace' }).where(eq(authors.id, 1)).run()).toEqual({ changes: 1 });
    expect(await orm.$count(authors)).toBe(1);
    expect(await orm.all(sql`SELECT name FROM ${authors}`)).toEqual([{ name: 'Grace' }]);
    expect(await orm.get(sql`SELECT name FROM ${authors}`)).toEqual({ name: 'Grace' });
    expect(await orm.values(sql`SELECT id, name FROM ${authors}`)).toEqual([[1, 'Grace']]);
  });

  it('refuses a connection whose host injected no runtime, or the wrong one', () => {
    const admittedModels = new Map([['@test/notes', { notes }]]);
    const query = (changes: Partial<DbConnection>) => () =>
      executorQuery<NotesModel>({ ...db.connection, admittedModels, ...changes }, '@test/notes', 'notes');
    expect(query({})).not.toThrow();
    expect(query({ dialectRuntime: undefined })).toThrow('without a query runtime');
    expect(query({ dialect: 'postgres' })).toThrow('paired a sqlite query runtime with a postgres');
    expect(query({ dialect: 'mysql' })).toThrow(UnsupportedDialectError);
    expect(query({ admittedModels: new Map() })).toThrow('No database model "notes" is admitted for @test/notes');
    const postgres = { ...notes, dialect: 'postgres' as const };
    expect(query({ admittedModels: new Map([['@test/notes', { notes: postgres }]]) })).toThrow('holds postgres tables');
  });

  it('hydrates joins whose columns share names from positional rows', async () => {
    const orm = sqliteDrizzle(db.connection);
    await orm.insert(authors).values({ id: 1, name: 'Ada' });
    await orm.insert(items).values({ id: 7, name: 'Engine', authorId: 1 });
    expect(await orm.select().from(items).innerJoin(authors, eq(items.authorId, authors.id))).toEqual([
      { items: { id: 7, name: 'Engine', authorId: 1 }, authors: { id: 1, name: 'Ada' } },
    ]);
    expect(await orm.select().from(items).leftJoin(authors, eq(authors.id, 99))).toEqual([
      { items: { id: 7, name: 'Engine', authorId: 1 }, authors: null },
    ]);
    expect(
      await orm
        .select({ itemName: items.name, authorName: authors.name })
        .from(items)
        .innerJoin(authors, eq(items.authorId, authors.id))
        .get(),
    ).toEqual({ itemName: 'Engine', authorName: 'Ada' });
  });

  it('commits through connection.transaction and rolls back on tx.rollback()', async () => {
    const orm = sqliteDrizzle(db.connection);
    await orm.transaction(async (tx) => {
      await tx.insert(authors).values({ id: 1, name: 'Ada' });
    });
    await expect(
      orm.transaction(async (tx) => {
        await tx.insert(authors).values({ id: 2, name: 'Grace' });
        tx.rollback();
      }),
    ).rejects.toThrow(/Rollback/u);
    expect(await orm.select().from(authors)).toEqual([{ id: 1, name: 'Ada' }]);
  });

  it('nests transactions as savepoints on Node SQLite', async () => {
    const orm = sqliteDrizzle(db.connection);
    await orm.transaction(async (tx) => {
      await tx.insert(authors).values({ id: 1, name: 'Ada' });
      await expect(
        tx.transaction(async (inner) => {
          await inner.insert(authors).values({ id: 2, name: 'Grace' });
          inner.rollback();
        }),
      ).rejects.toThrow(/Rollback/u);
      await tx.transaction(async (inner) => {
        await inner.insert(authors).values({ id: 3, name: 'Linus' });
      });
    });
    expect((await orm.select().from(authors)).map((row) => row.id)).toEqual([1, 3]);
  });

  it('refuses nested transactions where the connection has no savepoints', async () => {
    const connection = db.connection;
    const noSavepoints: DbConnection = {
      dialect: connection.dialect,
      capabilities: { ...connection.capabilities, supportsSavepoints: false },
      exec: (statement) => connection.exec(statement),
      run: (statement, ...params) => connection.run(statement, ...params),
      runCounted: (statement, ...params) => connection.runCounted(statement, ...params),
      get: (statement, ...params) => connection.get(statement, ...params),
      all: (statement, ...params) => connection.all(statement, ...params),
      allRows: (statement, ...params) => connection.allRows(statement, ...params),
      transaction: (callback) => connection.transaction(callback),
      close: () => Promise.resolve(),
    };
    const orm = sqliteDrizzle(noSavepoints);
    await expect(
      orm.transaction(async (tx) => {
        await tx.insert(authors).values({ id: 1, name: 'Ada' });
        await tx.transaction(async () => undefined);
      }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(await orm.select().from(authors)).toEqual([]);
  });
});

it('binds scoped Drizzle transactions to admitted tables only', async () => {
  const db = await createTestPoDb();
  try {
    const outside = {
      ...notes,
      tables: () => ({ outside: poSqliteTable('outside')('authors', { id: integer('id') }) }),
    };
    const ns = scopedNamespace(db.namespace(prefix, { ownerPackage: '@test/notes' }), db, { notes, outside });
    await db.migrate(prefix, NOTES_MIGRATIONS, { ownerPackage: '@test/notes' });
    await ns.transaction(async (tx) => {
      const view = tx.query<NotesModel>('notes');
      await view.db.insert(view.tables.authors).values({ id: 1, name: 'Ada' });
    });
    expect(await ns.query<NotesModel>('notes').db.select().from(authors)).toEqual([{ id: 1, name: 'Ada' }]);
    expect(() => ns.query<DbModelDescriptor<'outside', { authors: typeof authors }>>('outside')).toThrow(
      'outside admitted',
    );
    expect(ns.query<NotesModel>('notes').tables).toBe(ns.query<NotesModel>('notes').tables);
  } finally {
    await db.close();
  }
});
