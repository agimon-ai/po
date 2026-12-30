import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { describe, expect, it, vi } from 'vitest';

import { createPoDb } from '../../src/services/poDb';
import { createTestPoDb } from '../../src/services/testPoDb';
import { bundle } from '../support/migrations';

const owner = { ownerPackage: 'notes' };
const prefix = sanitizePluginDbPrefix(owner.ownerPackage);
const table = prefix + '_items';
const first = ['CREATE TABLE ' + table + ' (id TEXT PRIMARY KEY) STRICT'];
const second = ['CREATE INDEX ' + table + '_id ON ' + table + '(id)', 'INSERT INTO ' + table + " VALUES ('added')"];
const notes = bundle(first, second);

async function objects(db: Awaited<ReturnType<typeof createTestPoDb>>): Promise<string[]> {
  const rows = await db.database.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  return rows.map((row) => row.name);
}

describe('po-db migrate', () => {
  it('indexes purge timestamps and sequence numbers together', async () => {
    const db = await createTestPoDb();
    try {
      await db.notifySessionRemoved('session');
      expect(
        await db.database.all("SELECT name FROM pragma_index_info('po_db_purged_sessions_expiry') ORDER BY seqno"),
      ).toEqual([{ name: 'purged_at' }, { name: 'seq' }]);
    } finally {
      await db.close();
    }
  });
  it.each([
    'INVALID SQL',
    'CREATE TABLE other_items (id TEXT) STRICT',
    'CREATE INDEX loose ON ' + table + '(id)',
    'CREATE VIEW notesview AS SELECT 1',
    'CREATE TABLE ' + prefix + 'x (id TEXT) STRICT',
  ])('rolls back DDL, data, version and ledger after %s, then retries exactly once', async (fault) => {
    const db = await createTestPoDb();
    const ns = db.namespace(prefix, owner);
    await ns.migrate(bundle(first));
    const snapshot = async () => ({
      objects: await objects(db),
      rows: await db.connection.all('SELECT * FROM ' + table),
      version: await db.connection.all('SELECT * FROM ' + prefix + '_migrations'),
      ledger: await db.connection.all('SELECT * FROM ' + prefix + '_migrations_log'),
    });
    const before = await snapshot();
    await expect(ns.migrate(bundle(first, second, [fault]))).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await ns.migrate(notes)).toMatchObject({ from: 1, to: 2, applied: [2] });
    expect(await ns.migrate(notes)).toMatchObject({ applied: [] });
    expect(await snapshot()).toMatchObject({
      rows: [{ id: 'added' }],
      version: [{ version: 2 }],
      ledger: notes.sqlite.map(({ version, checksum }) => ({ version, checksum, origin: 'applied' })),
    });
    await expect(ns.migrate(bundle(first))).rejects.toThrow('newer than supported version 1');
    await db.close();
  });

  it.each(['', 'Notes', 'notes_', '_notes', 'no--tes', 'notes__x', 'sqlite', 'sqlite_x', '1notes', 'a'.repeat(49)])(
    'refuses the prefix %j before touching the database',
    async (prefix) => {
      const db = await createTestPoDb();
      await expect(db.migrate(prefix, notes, owner)).rejects.toThrow('Invalid po-db table prefix');
      expect(await objects(db)).toEqual([]);
      await db.close();
    },
  );
});

describe('po-db connection', () => {
  it('gives consumers a database whose close does nothing, and closes the real one from the handle', async () => {
    const db = await createTestPoDb();
    await db.database.close();
    await db.database.exec('CREATE TABLE notes_items (id TEXT) STRICT');
    await db.database.transaction(async (tx) => tx.run('INSERT INTO notes_items (id) VALUES (?)', 'a'));
    expect(await db.database.all('SELECT id FROM notes_items')).toEqual([{ id: 'a' }]);

    await db.close();
    await expect(db.database.get('SELECT 1')).rejects.toThrow();
  });

  it('closes the underlying connection once however often the handle is closed', async () => {
    const real = await createTestPoDb();
    const close = vi.fn(async () => undefined);
    const db = createPoDb({ database: { ...real.database, close } });
    await Promise.all([db.close(), db.close()]);
    await db.close();
    expect(close).toHaveBeenCalledOnce();
    await real.close();
  });
});

describe('owned migration reports', () => {
  it('validates the active history, and any other it was given, before opening a transaction', async () => {
    const db = await createTestPoDb();
    const transaction = vi.spyOn(db.connection, 'transaction');
    const ns = db.namespace(prefix, owner);
    const changed = structuredClone(notes);
    changed.postgres[0]!.statements.push('SELECT 1');
    const gap = structuredClone(notes);
    gap.sqlite[1]!.version = 3;
    for (const invalid of [
      notes.sqlite,
      { postgres: notes.postgres },
      gap,
      changed,
      { ...notes, postgres: notes.postgres.slice(1) },
    ])
      await expect(ns.migrate(invalid as never)).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
    await db.close();
  });
  it('inspects and plans without registering or writing, then returns a report on apply', async () => {
    const db = await createTestPoDb();
    const ns = db.namespace(prefix, owner);
    const transaction = vi.spyOn(db.connection, 'transaction');
    expect(await db.inspect(prefix, notes, owner)).toMatchObject({ from: 0, to: 0, applied: [1, 2] });
    expect(transaction).not.toHaveBeenCalled();
    expect(await ns.plan(notes)).toMatchObject({ to: 0, applied: [1, 2] });
    expect(await objects(db)).toEqual([]);
    expect(await db.migrate(prefix, notes, owner)).toMatchObject({ to: 2, applied: [1, 2] });
    expect(await ns.migrate(notes)).toMatchObject({ from: 2, to: 2, applied: [] });
    await expect(db.plan(prefix, notes, { ownerPackage: 'other' })).rejects.toThrow('admitted package');
    await db.close();
  });
  it.each(['DELETE FROM ', 'DROP TABLE '])('refuses incomplete ledger evidence after %s', async (operation) => {
    const db = await createTestPoDb();
    for (const ownerPackage of ['', '  ']) {
      expect(() => db.namespace(prefix, { ownerPackage })).toThrow('ownerPackage');
      await expect(db.migrate(prefix, notes, { ownerPackage })).rejects.toThrow('ownerPackage');
    }
    const ns = db.namespace(prefix, owner);
    await ns.migrate(notes);
    await db.connection.exec(operation + prefix + '_migrations_log');
    await expect(ns.inspect(notes)).rejects.toThrow('complete ledger');
    await expect(ns.migrate(notes)).rejects.toThrow('complete ledger');
    await db.close();
  });
});
