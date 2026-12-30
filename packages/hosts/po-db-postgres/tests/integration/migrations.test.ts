import {
  applyDbMigrations,
  type DbConnection,
  type DbMigration,
  MigrationChecksumMismatchError,
  NewerSchemaError,
} from '@agimon-ai/po-contract/db';
import { afterEach, describe, expect, it } from 'vitest';

import { createPostgresDbAdapter } from '../../src/exports';
import { pglitePool } from '../../src/exports/testing';

const v1: DbMigration = { version: 1, name: 'create', statements: ['CREATE TABLE ns_items (id INTEGER PRIMARY KEY)'] };
const v2: DbMigration = {
  version: 2,
  name: 'add column',
  statements: ['ALTER TABLE ns_items ADD COLUMN label TEXT'],
  readableBy: 1,
};
const v3: DbMigration = { version: 3, name: 'index', statements: ['CREATE INDEX ns_items_label ON ns_items (label)'] };

const open: DbConnection[] = [];
async function postgres(): Promise<DbConnection> {
  const connection = await createPostgresDbAdapter({ pool: pglitePool() }).open(
    { kind: 'remote', schema: 'po_host' },
    {} as never,
  );
  open.push(connection);
  return connection;
}
afterEach(async () => {
  for (const connection of open.splice(0)) await connection.close();
});

const tables = (db: DbConnection) =>
  db.all("SELECT table_name FROM information_schema.tables WHERE table_schema = 'po_host' ORDER BY table_name");

describe('applyDbMigrations on Postgres', () => {
  it('applies pending migrations in the schema, under the advisory lock, and records the ledger', async () => {
    const db = await postgres();
    const report = await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations', poVersion: '1.0.0', now: () => 7 });
    expect(report).toEqual({ from: 0, to: 2, applied: [1, 2], backfilled: [], newerReadable: false });
    expect(await db.get('SELECT version FROM ns_migrations WHERE singleton = 1')).toEqual({ version: 2 });
    expect(
      await db.all(
        'SELECT version, origin, applied_at, po_version, min_reader FROM ns_migrations_log ORDER BY version',
      ),
    ).toEqual([
      { version: 1, origin: 'applied', applied_at: 7, po_version: '1.0.0', min_reader: 1 },
      { version: 2, origin: 'applied', applied_at: 7, po_version: '1.0.0', min_reader: 1 },
    ]);
    expect(await tables(db)).toEqual([
      { table_name: 'ns_items' },
      { table_name: 'ns_migrations' },
      { table_name: 'ns_migrations_log' },
    ]);
    expect((await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations' })).applied).toEqual([]);
  });

  it('dry runs and read-only inspections write nothing', async () => {
    const db = await postgres();
    expect((await applyDbMigrations(db, [v1], { table: 'ns_migrations', dryRun: true })).applied).toEqual([1]);
    expect((await applyDbMigrations(db, [v1], { table: 'ns_migrations', readOnly: true })).applied).toEqual([1]);
    expect(await tables(db)).toEqual([]);
  });

  it('refuses a changed migration and a newer database unless min_reader admits this code', async () => {
    const db = await postgres();
    await applyDbMigrations(db, [v1, v2], { table: 'ns_migrations' });
    const tampered = { ...v1, statements: ['CREATE TABLE ns_items (id INTEGER PRIMARY KEY, x TEXT)'] };
    await expect(applyDbMigrations(db, [tampered, v2], { table: 'ns_migrations' })).rejects.toBeInstanceOf(
      MigrationChecksumMismatchError,
    );
    await expect(applyDbMigrations(db, [v1], { table: 'ns_migrations' })).rejects.toBeInstanceOf(NewerSchemaError);
    expect(await applyDbMigrations(db, [v1], { table: 'ns_migrations', allowMinReader: true })).toMatchObject({
      from: 2,
      newerReadable: true,
    });
    await applyDbMigrations(db, [v1, v2, v3], { table: 'ns_migrations' });
    await expect(applyDbMigrations(db, [v1], { table: 'ns_migrations', allowMinReader: true })).rejects.toMatchObject({
      version: 3,
      minReader: 3,
    });
  });

  it('rolls the whole run back when a migration fails', async () => {
    const db = await postgres();
    const broken: DbMigration = { version: 2, name: 'broken', statements: ['CREATE TABLE ns_items (id INTEGER)'] };
    await expect(applyDbMigrations(db, [v1, broken], { table: 'ns_migrations' })).rejects.toThrow();
    expect(await tables(db)).toEqual([]);
  });

  it('maps booleans, bigints and positional rows', async () => {
    const db = await postgres();
    await db.exec('CREATE TABLE ns_values (flag BOOLEAN, big BIGINT, total NUMERIC); CREATE TABLE ns_other (id INT)');
    await db.run('INSERT INTO ns_values VALUES (?, ?, ?)', true, 9_007_199_254_740_993n, '1.5');
    expect(await db.get('SELECT flag, big, total FROM ns_values')).toEqual({
      flag: true,
      big: 9_007_199_254_740_993n,
      total: 1.5,
    });
    expect(await db.allRows("SELECT COUNT(*), 'a' AS x, 'b' AS x FROM ns_values")).toEqual([[1, 'a', 'b']]);
    expect(await db.runCounted('DELETE FROM ns_values WHERE flag = ?', true)).toBe(1);
  });
});
