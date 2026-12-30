import { expect, it } from 'vitest';

import { migrationCatalog } from '../../src/services/migrationCatalog';
import { migrationRunner } from '../../src/services/migrationRunner';
import { createTestPoDb } from '../../src/services/testPoDb';
import { source } from '../support/migrations';

it('deduplicates repeated scopes but refuses conflicting definitions and owners', () => {
  const a = source('notes');
  expect(migrationCatalog([a, a])).toHaveLength(1);
  expect(() => migrationCatalog([a, source('notes', 'SELECT 1')])).toThrow('Conflicting');
  expect(() => migrationCatalog([{ ...a, ownerPackage: 'other' }])).toThrow('admitted owner');
  expect(() => migrationCatalog([{ ...a, contributions: [] }])).toThrow('exactly one');
  expect(() => migrationCatalog([{ ...a, contributions: [...a.contributions, ...a.contributions] }])).toThrow(
    'exactly one',
  );
});

it('plans without writes and preflights drift before applying unrelated changes', async () => {
  const db = await createTestPoDb();
  try {
    const runner = migrationRunner(db, [source('notes')]);
    expect(await runner.plan()).toMatchObject([{ installedVersion: 0, pending: [1], committed: false }]);
    expect(await db.connection.all('SELECT name FROM sqlite_master')).toEqual([]);
    expect(await runner.apply()).toMatchObject([{ installedVersion: 1, committed: true }]);
    const changed = migrationRunner(db, [source('notes', 'SELECT 1'), source('alpha')]);
    expect(await changed.apply()).toMatchObject([
      { ownerPackage: 'alpha', committed: false },
      { ownerPackage: 'notes', status: 'failed', failure: 'MigrationChecksumMismatchError' },
    ]);
    expect(await migrationRunner(db, []).plan()).toMatchObject([
      { ownerPackage: 'notes', status: 'orphaned', installedVersion: 1 },
    ]);
  } finally {
    await db.close();
  }
});

it('resumes after a per-namespace rollback without exposing failed SQL', async () => {
  const db = await createTestPoDb();
  try {
    const broken = migrationRunner(db, [source('z'), source('bad', 'INVALID secret'), source('a')]);
    const reports = await broken.apply();
    expect(reports).toMatchObject([
      { ownerPackage: 'a', committed: true },
      { ownerPackage: 'bad', status: 'failed', committed: false },
      { ownerPackage: 'z', committed: false },
    ]);
    expect(JSON.stringify(reports)).not.toContain('secret');
    const fixed = migrationRunner(db, [source('a'), source('bad'), source('z')]);
    expect(await fixed.plan()).toMatchObject([{ pending: [] }, { pending: [1] }, { pending: [1] }]);
    expect((await fixed.apply()).every((row) => row.committed)).toBe(true);
  } finally {
    await db.close();
  }
});

it('classifies apply failures with allowlisted phase and reason without leaking SQL or names', async () => {
  const db = await createTestPoDb();
  try {
    await db.connection.exec('CREATE TABLE collide_secret(id INTEGER PRIMARY KEY)');
    const runner = migrationRunner(db, [source('collide', 'CREATE TABLE collide_secret(id INTEGER PRIMARY KEY)')]);
    const reports = await runner.apply();
    expect(reports).toMatchObject([
      { ownerPackage: 'collide', status: 'failed', committed: false, failure: 'MigrationFailed:apply:AlreadyExists' },
    ]);
    expect(JSON.stringify(reports)).not.toContain('collide_secret');

    const badSql = migrationRunner(db, [source('syntax', 'INVALID secret')]);
    const syntaxReports = await badSql.apply();
    expect(syntaxReports).toMatchObject([
      { ownerPackage: 'syntax', status: 'failed', committed: false, failure: 'MigrationFailed:apply:SyntaxError' },
    ]);
    expect(JSON.stringify(syntaxReports)).not.toContain('secret');
  } finally {
    await db.close();
  }
});

it('classifies plan failures with allowlisted phase and reason without leaking driver messages', async () => {
  const db = await createTestPoDb();
  try {
    const failing = {
      ...db,
      inspect: async () => {
        throw new Error('postgres://user:supersecret@db.internal/po failed');
      },
    };
    const reports = await migrationRunner(failing, [source('notes')]).apply();
    expect(reports).toMatchObject([
      { ownerPackage: 'notes', status: 'failed', committed: false, failure: 'MigrationFailed:plan:Unknown' },
    ]);
    expect(JSON.stringify(reports)).not.toContain('supersecret');
  } finally {
    await db.close();
  }
});

it('rejects a tampered inactive dialect before any namespace commits', async () => {
  const db = await createTestPoDb();
  try {
    const bad = source('bad');
    bad.contributions[0]!.migrations.postgres[0]!.statements.push('SELECT 2');
    expect(await migrationRunner(db, [source('a'), bad]).apply()).toMatchObject([
      { committed: false },
      { committed: false, failure: 'MigrationChecksumMismatchError' },
    ]);
    expect(await db.connection.all('SELECT name FROM sqlite_master')).toEqual([]);
  } finally {
    await db.close();
  }
});
