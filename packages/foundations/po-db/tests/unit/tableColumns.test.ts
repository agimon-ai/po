import { expect, it } from 'vitest';

import { tableColumns } from '../../src/exports';
import { createTestPoDb } from '../../src/exports/testing';

it('lists SQLite tables with their columns in order, without views', async () => {
  const db = await createTestPoDb();
  try {
    await db.connection.exec('CREATE TABLE b_notes (id INTEGER, session_id TEXT)');
    await db.connection.exec('CREATE TABLE a_links (owner_session_id TEXT, note INTEGER)');
    await db.connection.exec('CREATE VIEW c_view AS SELECT id FROM b_notes');
    const tables = [...(await tableColumns(db.connection))].filter(([name]) => /^[abc]_/u.test(name));
    expect(tables).toEqual([
      ['a_links', ['owner_session_id', 'note']],
      ['b_notes', ['id', 'session_id']],
    ]);
  } finally {
    await db.close();
  }
});
