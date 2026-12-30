import fs from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import type { SqliteDatabase, SqliteExecutor } from '@agimon-ai/po-contract/sqlite';
import { eq, sql } from 'drizzle-orm';
import * as lite from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { sqliteDbConnection, sqliteDbRuntime } from '../../src/exports';
import { defineSqliteModel } from '../../src/exports/schema';

const PREFIX = 'acme_notes_12345678';
const model = defineSqliteModel(({ table, index }) => ({
  notes: table('notes', { id: lite.text('id').primaryKey(), title: lite.text('title').notNull() }, (notes) => [
    index('notes_title').on(notes.title),
  ]),
  links: table('links', { id: lite.text('id').primaryKey(), note: lite.text('note').notNull() }),
}));

function open(): SqliteDatabase {
  const database = new DatabaseSync(':memory:');
  const bind = (values: readonly unknown[]) => values as SQLInputValue[];
  const executor = {
    exec: async (statement: string) => database.exec(statement),
    run: async (statement: string, ...values: unknown[]) => database.prepare(statement).run(...bind(values)),
    runCounted: async (statement: string, ...values: unknown[]) =>
      Number(database.prepare(statement).run(...bind(values)).changes),
    get: async (statement: string, ...values: unknown[]) => database.prepare(statement).get(...bind(values)),
    all: async (statement: string, ...values: unknown[]) => database.prepare(statement).all(...bind(values)),
    allRows: async (statement: string, ...values: unknown[]) => {
      const prepared = database.prepare(statement);
      prepared.setReturnArrays(true);
      return prepared.all(...bind(values));
    },
  } as unknown as SqliteExecutor;
  return {
    ...executor,
    async transaction(callback) {
      database.exec('BEGIN');
      try {
        const result = await callback(executor);
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    close: async () => database.close(),
  };
}

let connection: ReturnType<typeof sqliteDbConnection>;
const tables = sqliteDbRuntime.bindModel(model.tables as never, PREFIX) as unknown as ReturnType<typeof model.tables>;
beforeEach(async () => {
  connection = sqliteDbConnection(open());
  await connection.exec(`CREATE TABLE ${PREFIX}_notes (id TEXT PRIMARY KEY, title TEXT NOT NULL) STRICT`);
  await connection.exec(`CREATE TABLE ${PREFIX}_links (id TEXT PRIMARY KEY, note TEXT NOT NULL) STRICT`);
});
afterEach(() => connection.close());

type Query = ReturnType<typeof import('../../src/exports').sqliteDrizzle>;
const query = (executor: Parameters<typeof sqliteDbRuntime.openQuery>[0]) =>
  sqliteDbRuntime.openQuery(executor) as unknown as {
    db: Query;
    rows<T extends object>(statement: object): Promise<T[]>;
    write(statement: object): Promise<void>;
  };

it('binds every table under the owner prefix', () => {
  expect(Object.values(tables).map((table) => lite.getTableConfig(table).name)).toEqual([
    `${PREFIX}_notes`,
    `${PREFIX}_links`,
  ]);
});

it('runs builders and keeps same-named columns of a join apart', async () => {
  const { db } = query(connection);
  await db.insert(tables.notes).values({ id: 'n', title: 'first' });
  await db.insert(tables.links).values({ id: 'l', note: 'n' });
  expect(await db.select().from(tables.notes).innerJoin(tables.links, eq(tables.links.note, tables.notes.id))).toEqual([
    { notes: { id: 'n', title: 'first' }, links: { id: 'l', note: 'n' } },
  ]);
});

it('stays on the executor it was given, so a failed transaction leaves nothing', async () => {
  await expect(
    connection.transaction(async (tx) => {
      const { db, rows, write } = query(tx);
      await db.insert(tables.notes).values({ id: 'n', title: 'first' });
      await write(sql`UPDATE ${tables.notes} SET title = 'second'`);
      expect(await rows(sql`SELECT title FROM ${tables.notes}`)).toEqual([{ title: 'second' }]);
      throw new Error('stop');
    }),
  ).rejects.toThrow('stop');
  expect(await query(connection).db.select().from(tables.notes)).toEqual([]);
});

it('describes the schema for migration checks', async () => {
  const objects = await sqliteDbRuntime.schemaObjects(connection);
  expect(objects.get(`table\0${PREFIX}_notes\0${PREFIX}_notes`)).toContain('STRICT');
});

it('imports nothing that needs Node or PostgreSQL', () => {
  const source = fs
    .globSync('src/**/*.ts')
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
  expect(source).not.toMatch(/from ['"](?:node:|pg['"]|drizzle-orm\/(?:pg|node)|better-sqlite3)/u);
});
