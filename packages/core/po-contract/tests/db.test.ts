import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import {
  MigrationChecksumMismatchError,
  NewerSchemaError,
  UnsupportedCapabilityError,
  UnsupportedDialectError,
} from '../src/dataTypes/dbErrors';
import {
  applyDbMigrations,
  asSqliteDatabase,
  type DbMigration,
  fromSqliteDatabase,
  fromSqliteService,
  toDollarPlaceholders,
} from '../src/exports/db';
import { applySqliteMigrations } from '../src/exports/sqlite';
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '../src/exports/sqlite';

/** A serialized SqliteDatabase over node:sqlite, enough for the runner. */
function memory(): SqliteDatabase {
  const db = new DatabaseSync(':memory:');
  const bind = (params: SqliteValue[]) => params as SQLInputValue[];
  const executor: SqliteExecutor = {
    exec: async (sql) => db.exec(sql),
    run: async (sql, ...params) => void db.prepare(sql).run(...bind(params)),
    runCounted: async (sql, ...params) => Number(db.prepare(sql).run(...bind(params)).changes),
    get: async <T extends object>(sql: string, ...params: SqliteValue[]) =>
      db.prepare(sql).get(...bind(params)) as T | undefined,
    all: async <T extends object>(sql: string, ...params: SqliteValue[]) => db.prepare(sql).all(...bind(params)) as T[],
  };
  return {
    ...executor,
    transaction: async (callback) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await callback(executor);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: async () => db.close(),
  };
}

const v1: DbMigration = { version: 1, name: 'create', statements: ['CREATE TABLE ns_items (id INTEGER PRIMARY KEY)'] };
const v2: DbMigration = {
  version: 2,
  name: 'add column',
  statements: ['ALTER TABLE ns_items ADD COLUMN label TEXT'],
  readableBy: 1,
};
const v3: DbMigration = { version: 3, name: 'index', statements: ['CREATE INDEX ns_items_label ON ns_items (label)'] };

describe('applyDbMigrations', () => {
  it('applies pending migrations and records each in the ledger', async () => {
    const db = fromSqliteDatabase(memory());
    const report = await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations', poVersion: '1.0.0', now: () => 7 });
    expect(report).toEqual({ from: 0, to: 2, applied: [1, 2], backfilled: [], newerReadable: false });
    expect(await db.get('SELECT version FROM ns_migrations WHERE singleton = 1')).toEqual({ version: 2 });
    expect(await db.all('SELECT version, origin, applied_at, po_version, min_reader FROM ns_migrations_log')).toEqual([
      { version: 1, origin: 'applied', applied_at: 7, po_version: '1.0.0', min_reader: 1 },
      { version: 2, origin: 'applied', applied_at: 7, po_version: '1.0.0', min_reader: 1 },
    ]);
    expect((await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations' })).applied).toEqual([]);
  });

  it('backfills the ledger of a database migrated before it existed', async () => {
    const sqlite = memory();
    await applySqliteMigrations(sqlite, [v1], { table: 'ns_migrations' });
    const db = fromSqliteDatabase(sqlite);
    const report = await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations' });
    expect(report).toMatchObject({ from: 1, to: 2, applied: [2], backfilled: [1] });
    expect(await db.all('SELECT version, origin FROM ns_migrations_log')).toEqual([
      { version: 1, origin: 'backfilled' },
      { version: 2, origin: 'applied' },
    ]);
  });

  it('issues no DDL on a read-only inspection of a legacy database', async () => {
    const sqlite = memory();
    await applySqliteMigrations(sqlite, [v1], { table: 'ns_migrations' });
    const db = fromSqliteDatabase(sqlite);
    const before = await db.all('SELECT name FROM sqlite_master ORDER BY name');
    const report = await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations', readOnly: true });
    expect(report).toMatchObject({ from: 1, to: 1, applied: [2], backfilled: [1] });
    expect(await db.all('SELECT name FROM sqlite_master ORDER BY name')).toEqual(before);
  });

  it('dry runs report without writing', async () => {
    const db = fromSqliteDatabase(memory());
    const report = await applyDbMigrations(db, [v1], { table: 'ns_migrations', dryRun: true });
    expect(report.applied).toEqual([1]);
    expect(await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
  });

  it('refuses a migration that changed after it ran', async () => {
    const db = fromSqliteDatabase(memory());
    await applyDbMigrations(db, [v1], { table: 'ns_migrations' });
    const tampered = { ...v1, statements: ['CREATE TABLE ns_items (id INTEGER PRIMARY KEY, x TEXT)'] };
    await expect(applyDbMigrations(db, [tampered], { table: 'ns_migrations' })).rejects.toBeInstanceOf(
      MigrationChecksumMismatchError,
    );
    await expect(applyDbMigrations(db, [tampered], { table: 'ns_migrations', readOnly: true })).rejects.toBeInstanceOf(
      MigrationChecksumMismatchError,
    );
  });

  it('shares one checksum across prefixed copies through canonicalize', async () => {
    const prefixed = (prefix: string): DbMigration => ({
      ...v1,
      statements: [`CREATE TABLE ${prefix}items (id INTEGER PRIMARY KEY)`],
    });
    const db = fromSqliteDatabase(memory());
    for (const prefix of ['pc1_', 'pc2_'])
      await applyDbMigrations(db, [prefixed(prefix)], {
        table: `${prefix}migrations`,
        canonicalize: (sql) => sql.replaceAll(prefix, '<prefix>'),
      });
    const one = await db.get<{ checksum: string }>('SELECT checksum FROM pc1_migrations_log');
    const two = await db.get<{ checksum: string }>('SELECT checksum FROM pc2_migrations_log');
    expect(one?.checksum).toBe(two?.checksum);
  });

  it('refuses a newer database unless min_reader admits this code', async () => {
    const db = fromSqliteDatabase(memory());
    await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations' });
    await expect(applyDbMigrations(db, [v1], { table: 'ns_migrations' })).rejects.toBeInstanceOf(NewerSchemaError);
    expect(await applyDbMigrations(db, [v1], { table: 'ns_migrations', allowMinReader: true })).toMatchObject({
      from: 2,
      newerReadable: true,
    });
    await applyDbMigrations(db, [v1, v2, v3], { table: 'ns_migrations' });
    const error = await applyDbMigrations(db, [v1], { table: 'ns_migrations', allowMinReader: true }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(NewerSchemaError);
    expect(error).toMatchObject({ version: 3, minReader: 3 });
  });

  it('rolls the whole run back when a migration fails', async () => {
    const db = fromSqliteDatabase(memory());
    const broken: DbMigration = { version: 2, name: 'broken', statements: ['CREATE TABLE ns_items (id INTEGER)'] };
    await expect(applyDbMigrations(db, [v1, broken], { table: 'ns_migrations' })).rejects.toThrow();
    expect(await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
  });
});

describe('SQLite bridges', () => {
  it('maps booleans, rejects lossy positional rows and round-trips the facade', async () => {
    const db = fromSqliteDatabase(memory());
    await db.exec('CREATE TABLE a (id INTEGER, flag INTEGER); CREATE TABLE b (id INTEGER)');
    await db.run('INSERT INTO a VALUES (?, ?)', 1, true);
    await db.run('INSERT INTO b VALUES (?)', 1);
    expect(await db.get('SELECT flag FROM a')).toEqual({ flag: 1 });
    await expect(db.allRows('SELECT a.id, b.id FROM a JOIN b ON a.id = b.id')).rejects.toThrow(
      UnsupportedCapabilityError,
    );
    const facade = asSqliteDatabase(db);
    expect(await facade.transaction((tx) => tx.get('SELECT id FROM b'))).toEqual({ id: 1 });
  });

  it('refuses a SqliteDatabase view of another dialect', () => {
    const postgres = { ...fromSqliteDatabase(memory()), dialect: 'postgres' };
    expect(() => asSqliteDatabase(postgres)).toThrow(UnsupportedDialectError);
  });

  it('derives an adapter from a SQLite opener', async () => {
    const opened: string[] = [];
    const adapter = fromSqliteService({
      abiVersion: 1,
      open: async (file) => {
        opened.push(file);
        return memory();
      },
    });
    const ctx = undefined as never;
    await (await adapter.open({ kind: 'sqlite-file', directory: '/home/db', file: 'po.sqlite' }, ctx)).close();
    await (await adapter.open({ kind: 'sqlite-memory' }, ctx)).close();
    expect(opened).toEqual(['/home/db/po.sqlite', ':memory:']);
    await expect(adapter.open({ kind: 'remote' }, ctx)).rejects.toBeInstanceOf(UnsupportedDialectError);
  });

  it('rewrites placeholders outside quotes', () => {
    expect(toDollarPlaceholders('SELECT \'?\' AS q, ? AS a, "x?" FROM t WHERE b = ?')).toBe(
      'SELECT \'?\' AS q, $1 AS a, "x?" FROM t WHERE b = $2',
    );
  });
});
