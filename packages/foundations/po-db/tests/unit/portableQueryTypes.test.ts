import { eq, type SQL, sql } from 'drizzle-orm';
import * as pg from 'drizzle-orm/pg-core';
import * as lite from 'drizzle-orm/sqlite-core';
import { describe, expectTypeOf, it } from 'vitest';

import type { PortableQuery, ScopedPoDbTransaction } from '../../src/exports';
import type { AssertDialectParity, DbModelDescriptor, DbModelOf, DialectParityIssues } from '../../src/exports/model';

const schema = {
  sqlite: () => ({
    items: lite.sqliteTable('items', {
      id: lite.text('id').primaryKey(),
      revision: lite.integer('revision').notNull(),
      note: lite.text('note'),
    }),
    projection: lite.sqliteTable('projection', { id: lite.text('id').primaryKey() }),
  }),
  postgres: () => ({
    items: pg.pgTable('items', {
      id: pg.text('id').primaryKey(),
      revision: pg.bigint('revision', { mode: 'number' }).notNull(),
      note: pg.text('note'),
      rowid: pg.bigint('rowid', { mode: 'number' }).generatedAlwaysAsIdentity(),
    }),
  }),
};
type S = ReturnType<typeof schema.sqlite>;
type P = ReturnType<typeof schema.postgres>;
interface Exceptions {
  readonly sqliteOnlyTables: 'projection';
  readonly postgresOnlyColumns: 'items.rowid';
}
type Items = DbModelDescriptor<'items', S, AssertDialectParity<S, P, Exceptions>, Exceptions>;
type SqliteItems = DbModelDescriptor<'items', S>;

const other = {
  sqlite: () => ({
    items: lite.sqliteTable('items', {
      id: lite.text('id').primaryKey(),
      count: lite.integer('count').notNull(),
      name: lite.text('name').notNull(),
    }),
  }),
  postgres: () => ({
    items: pg.pgTable('items', {
      id: pg.text('id').primaryKey(),
      count: pg.text('count').notNull(),
      name: pg.text('name').notNull().default('x'),
      extra: pg.text('extra'),
    }),
  }),
};
type OtherS = ReturnType<typeof other.sqlite>;
type OtherP = ReturnType<typeof other.postgres>;

/** Compiled, never run: each `@ts-expect-error` fails the typecheck if the contract stops refusing the line below it. */
export async function fixtures(tx: ScopedPoDbTransaction) {
  const q = tx.query<Items>('items');
  const { items } = q.tables;
  // @ts-expect-error The name must be the descriptor's.
  tx.query<Items>('other');
  // @ts-expect-error A name without a descriptor has no types.
  tx.query('items');
  // SQLite-only tables are not portable.
  expectTypeOf(q.tables).not.toHaveProperty('projection');
  // Postgres-only columns are not portable.
  expectTypeOf(items).not.toHaveProperty('rowid');
  // @ts-expect-error Row locks exist only in a postgres branch.
  void q.db.select().from(items).for('update');

  const fragment = q.variant({
    sqlite: ({ tables }) => sql<number>`instr(${tables.items.id}, 'a')`,
    postgres: ({ tables }) => sql<number>`strpos(${tables.items.id}, 'a')`,
  });
  expectTypeOf(fragment).toEqualTypeOf<SQL<number>>();

  const locked = await q.variant({
    default: ({ db, tables }) => db.select({ id: tables.items.id }).from(tables.items).where(eq(tables.items.id, 'a')),
    postgres: ({ db, tables }) =>
      db.select({ id: tables.items.id }).from(tables.items).where(eq(tables.items.id, 'a')).for('update'),
  });
  expectTypeOf(locked).toEqualTypeOf<{ id: string }[]>();

  const special = await q.variant({
    sqlite: async ({ db, tables }) => (await db.select().from(tables.projection)).length,
    postgres: async ({ db, tables }) => (await db.select({ rowid: tables.items.rowid }).from(tables.items)).length,
  });
  expectTypeOf(special).toEqualTypeOf<number>();

  // @ts-expect-error Postgres has no branch and there is no default.
  void q.variant({ sqlite: () => 1 });
  // @ts-expect-error Unknown dialect.
  void q.variant({ default: () => 1, mysql: () => 1 });
  // @ts-expect-error Branches must return the same type.
  void q.variant({ sqlite: () => 1, postgres: () => 'one' });
  // @ts-expect-error Awaited rows must match too.
  void q.variant({ sqlite: async () => 1, postgres: async () => 'one' });

  const single = tx.query<SqliteItems>('items');
  expectTypeOf(single.variant({ sqlite: () => 1 })).toEqualTypeOf<number>();
  // @ts-expect-error A SQLite-only model has no postgres branch.
  void single.variant({ sqlite: () => 1, postgres: () => 1 });
}
export const reader = (q: PortableQuery<S>): Pick<PortableQuery<S>, 'tables' | 'rows'> => q;

// @ts-expect-error The projection and the synthetic rowid need declared exceptions.
export type Undeclared = AssertDialectParity<S, P>;
// @ts-expect-error Value types, required fields and extra columns must match.
export type Mismatch = AssertDialectParity<OtherS, OtherP>;
interface StaleExceptions {
  readonly sqliteOnlyTables: 'projection' | 'gone';
  readonly postgresOnlyColumns: 'items.rowid';
}
// @ts-expect-error An exception must name something that exists.
export type Stale = AssertDialectParity<S, P, StaleExceptions>;

/** A model as its two files declare it, with every kind of exception. */
interface Lite {
  readonly tables: (tools: never) => ReturnType<typeof declared.sqlite>;
  readonly sqliteOnlyTables?: readonly 'projection'[];
  readonly sqliteOnlyColumns?: readonly 'items.indexed'[];
  readonly explicitOnInsert?: readonly 'items.id'[];
}
interface Pg {
  readonly tables: (tools: never) => ReturnType<typeof declared.postgres>;
  readonly postgresOnlyColumns?: readonly 'items.rowid'[];
}
const declared = {
  sqlite: () => ({
    items: lite.sqliteTable('items', {
      id: lite.integer('id').primaryKey(),
      data: lite.text('data').notNull(),
      indexed: lite.text('indexed'),
    }),
    projection: lite.sqliteTable('projection', { id: lite.text('id').primaryKey() }),
  }),
  postgres: () => ({
    items: pg.pgTable('items', {
      id: pg.bigint('id', { mode: 'number' }).primaryKey(),
      data: pg.text('data').notNull(),
      rowid: pg.bigint('rowid', { mode: 'number' }).generatedAlwaysAsIdentity(),
    }),
  }),
};
type Declared = DbModelOf<'declared', Lite, Pg>;
// @ts-expect-error Without its declarations every difference is an error.
export type NotDeclared = DbModelOf<'declared', { tables: Lite['tables'] }, { tables: Pg['tables'] }>;

export function declaredFixtures(tx: ScopedPoDbTransaction) {
  const q = tx.query<Declared>('declared');
  const { items } = q.tables;
  void q.db.insert(items).values({ id: 1, data: '' });
  // @ts-expect-error PostgreSQL does not fill this key, so a portable insert must supply it.
  void q.db.insert(items).values({ data: '' });
  // SQLite-only columns are not portable.
  expectTypeOf(items).not.toHaveProperty('indexed');
  void q.variant({
    sqlite: ({ db, tables }) =>
      db.insert(tables.items).values({ data: '', indexed: '' }).returning({ id: tables.items.id }),
    postgres: ({ db, tables }) => db.select({ id: tables.items.rowid }).from(tables.items),
  });
}

describe('dialect parity', () => {
  it('names each difference', () => {
    expectTypeOf<DialectParityIssues<S, P, Exceptions>>().toEqualTypeOf<never>();
    expectTypeOf<DialectParityIssues<OtherS, OtherP, Record<never, never>>>().toEqualTypeOf<
      | 'select items.count differs'
      | 'insert items.count differs'
      | 'insert items.name differs'
      | 'select items.extra is missing in sqlite'
      | 'insert items.extra is missing in sqlite'
    >();
  });
});
