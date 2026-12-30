import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { openReadOnlyNodeSqliteDatabase } from '../src/services/nodePlatform';
import { openNodeSqliteDatabase } from '../src/services/sqliteNode';

describe('Node SQLite allRows', () => {
  it('keeps duplicate column names as positional rows, inside and outside transactions', async () => {
    const db = await openNodeSqliteDatabase(':memory:');
    try {
      await db.exec('CREATE TABLE a (id INTEGER, name TEXT); CREATE TABLE b (id INTEGER, name TEXT);');
      await db.run('INSERT INTO a VALUES (?, ?)', 1, 'left');
      await db.run('INSERT INTO b VALUES (?, ?)', 2, 'right');
      const join = 'SELECT a.id, a.name, b.id, b.name FROM a, b WHERE a.id = ?';
      expect(await db.getRow(join, 1)).toEqual([1, 'left', 2, 'right']);
      expect(await db.getRow(join, 42)).toBeUndefined();
      expect(await db.transaction((tx) => tx.getRow!(join, 1))).toEqual([1, 'left', 2, 'right']);
      expect(await db.allRows(join, 1)).toEqual([[1, 'left', 2, 'right']]);
      // The object-row statement for the same SQL is cached apart and stays in object mode.
      expect(await db.all(join, 1)).toEqual([{ id: 2, name: 'right' }]);
      expect(await db.transaction((tx) => tx.allRows!(join, 1))).toEqual([[1, 'left', 2, 'right']]);
    } finally {
      await db.close();
    }
  });
});

it('inspects SQLite without creating missing files or initializing WAL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'po-inspect-'));
  try {
    const file = join(dir, 'data.sqlite');
    await expect(openReadOnlyNodeSqliteDatabase(file)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
    const seed = new DatabaseSync(file);
    seed.exec('CREATE TABLE sample(id INTEGER)');
    seed.close();
    const db = await openReadOnlyNodeSqliteDatabase(file);
    try {
      expect(await db.get('PRAGMA journal_mode')).toMatchObject({ journal_mode: 'delete' });
      await expect(db.run('INSERT INTO sample VALUES (1)')).rejects.toThrow();
    } finally {
      await db.close();
    }
    expect(await readdir(dir)).toEqual(['data.sqlite']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
