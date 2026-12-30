import {
  type DbCapabilities,
  type DbConnection,
  type DbExecutor,
  type DbValue,
  UnsupportedCapabilityError,
} from '@agimon-ai/po-contract/db';
import { eq, sql } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { postgresDrizzle } from '../../src/exports';

const authors = pgTable('notes_authors', { id: integer('id').primaryKey(), name: text('name').notNull() });
const items = pgTable('notes_items', { id: integer('id').primaryKey(), name: text('name').notNull() });

const capabilities = (supportsSavepoints: boolean): DbCapabilities => ({
  dialect: 'postgres',
  placeholderStyle: 'dollar',
  isolation: 'serializable-retry',
  supportsSavepoints,
  supportsReturning: true,
  maxBindParams: 65535,
  maxStringBytes: 1 << 30,
  sharedDatabase: true,
  supportsConcurrentWrites: true,
  supportsSchemas: true,
});

/** A recording Postgres connection: every statement is logged and answers with the queued rows. */
function fakePg(supportsSavepoints = true) {
  const log: string[] = [];
  const rows: DbValue[][][] = [];
  const objects: object[][] = [];
  const executor = (prefix: string): DbExecutor => ({
    dialect: 'postgres',
    exec: async (statement) => void log.push(`${prefix}exec ${statement}`),
    run: async (statement) => void log.push(`${prefix}run ${statement}`),
    runCounted: async (statement) => (log.push(`${prefix}runCounted ${statement}`), 1),
    get: async <T extends object>(statement: string) => (
      log.push(`${prefix}get ${statement}`),
      objects.shift()?.[0] as T
    ),
    all: async <T extends object>(statement: string, ...params: DbValue[]) => (
      log.push(`${prefix}all ${statement} [${params.join(',')}]`),
      (objects.shift() ?? []) as T[]
    ),
    allRows: async (statement: string, ...params: DbValue[]) => (
      log.push(`${prefix}allRows ${statement} [${params.join(',')}]`),
      rows.shift() ?? []
    ),
  });
  const connection: DbConnection = {
    ...executor(''),
    capabilities: capabilities(supportsSavepoints),
    transaction: async (callback) => {
      log.push('begin');
      try {
        const result = await callback(executor('tx:'));
        log.push('commit');
        return result;
      } catch (error) {
        log.push('rollback');
        throw error;
      }
    },
    close: async () => undefined,
  };
  return { connection, log, rows, objects };
}

describe('postgresDrizzle over a Po connection', () => {
  it('writes ? placeholders and hydrates duplicate-name joins from positional rows', async () => {
    const pg = fakePg();
    const db = postgresDrizzle(pg.connection);
    pg.rows.push([[7, 'Engine', 1, 'Ada']]);
    const joined = await db.select().from(items).innerJoin(authors, eq(items.id, 7));
    expect(joined).toEqual([{ notes_items: { id: 7, name: 'Engine' }, notes_authors: { id: 1, name: 'Ada' } }]);
    expect(pg.log.at(-1)).toMatch(/^allRows select .* = \? \[7\]$/u);
    pg.objects.push([{ count: '2' }]);
    expect(await db.$count(authors)).toBe(2);
    pg.objects.push([{ name: 'Ada' }]);
    expect(await db.execute(sql`select name from notes_authors`)).toEqual([{ name: 'Ada' }]);
  });

  it('delegates transactions and nests savepoints, rolling back to them on tx.rollback()', async () => {
    const pg = fakePg();
    const db = postgresDrizzle(pg.connection);
    await db.transaction(async (tx) => {
      await tx.insert(authors).values({ id: 1, name: 'Ada' });
      await expect(tx.transaction(async (inner) => inner.rollback())).rejects.toThrow(/Rollback/u);
      await tx.transaction(async (inner) => {
        await inner.transaction(async () => undefined);
      });
    });
    expect(pg.log.filter((line) => !line.includes('insert'))).toEqual([
      'begin',
      'tx:exec SAVEPOINT po_sp1',
      'tx:exec ROLLBACK TO SAVEPOINT po_sp1',
      'tx:exec SAVEPOINT po_sp1',
      'tx:exec SAVEPOINT po_sp2',
      'tx:exec RELEASE SAVEPOINT po_sp2',
      'tx:exec RELEASE SAVEPOINT po_sp1',
      'commit',
    ]);
  });

  it('refuses nested transactions without savepoints', async () => {
    const pg = fakePg(false);
    const db = postgresDrizzle(pg.connection);
    await expect(db.transaction((tx) => tx.transaction(async () => undefined))).rejects.toBeInstanceOf(
      UnsupportedCapabilityError,
    );
    expect(pg.log).toEqual(['begin', 'rollback']);
  });
});
