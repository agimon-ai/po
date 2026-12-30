import { expect, it } from 'vitest';

import { createTestPoDb } from '../../src/exports/testing';
import { assertIndexedQuery } from '../support/queryPlan';

it('checks every SQLite plan step and scopes walk exceptions to the named alias', async () => {
  const db = await createTestPoDb();
  const sql = db.connection;
  try {
    await sql.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, tag TEXT, value TEXT)');
    await sql.exec('CREATE INDEX by_tag ON items(tag)');
    await assertIndexedQuery(sql, 'SELECT * FROM items WHERE id=?', [1]);
    await assertIndexedQuery(sql, 'SELECT * FROM items WHERE tag=?', ['one']);
    await assertIndexedQuery(sql, 'SELECT 1');
    await expect(assertIndexedQuery(sql, 'SELECT tag FROM items INDEXED BY by_tag')).rejects.toThrow('SCAN items');
    const join = 'SELECT * FROM items a CROSS JOIN items b';
    await expect(assertIndexedQuery(sql, join, [], ['a'])).rejects.toThrow('SCAN b');
    await assertIndexedQuery(sql, join, [], ['a', 'b']);
  } finally {
    await db.close();
  }
});
