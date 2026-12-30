import { sanitizePluginDbPrefix as prefix } from '@agimon-ai/po-contract/db';
import { describe, expect, it, vi } from 'vitest';

import { createPoDb } from '../../src/services/poDb';
import { createTestPoDb } from '../../src/services/testPoDb';
import { bundle } from '../support/migrations';

const items = (owner: string) =>
  bundle(['CREATE TABLE ' + prefix(owner) + '_items (session_id TEXT NOT NULL, value TEXT NOT NULL) STRICT']);

async function seed(db: Awaited<ReturnType<typeof createTestPoDb>>, owner: string, sessions: readonly string[]) {
  for (const session of sessions)
    await db.connection.run(`INSERT INTO ${prefix(owner)}_items (session_id, value) VALUES (?, ?)`, session, 'x');
}

async function sessionsIn(db: Awaited<ReturnType<typeof createTestPoDb>>, owner: string): Promise<string[]> {
  const rows = await db.connection.all<{ session_id: string }>(
    `SELECT session_id FROM ${prefix(owner)}_items ORDER BY session_id`,
  );
  return rows.map((row) => row.session_id);
}

const removeSession =
  (owner: string) => async (sessionId: string, tx: { run: (sql: string, ...params: string[]) => Promise<void> }) =>
    tx.run(`DELETE FROM ${prefix(owner)}_items WHERE session_id = ?`, sessionId);

describe('po-db namespaces', () => {
  it('refuses reserved, arbitrary and historically special prefixes', async () => {
    const db = await createTestPoDb();
    for (const name of ['po_host', 'po_sessions', 'po_db', 'po_db_namespaces', 'po_session_removal', 'notes'])
      expect(() => db.namespace(name, { ownerPackage: '@agimon-ai/po' })).toThrow();
    await db.close();
  });

  it.each(['', 'other'])('refuses mismatched or unowned registry rows (%s)', async (owner) => {
    const db = await createTestPoDb();
    const ns = db.namespace(prefix('notes'), { ownerPackage: 'notes' });
    await ns.migrate(items('notes'));
    await db.connection.run('UPDATE po_db_namespaces SET owner_package=?', owner);
    await expect(ns.migrate(items('notes'))).rejects.toThrow('overlaps');
    await db.connection.run('UPDATE po_db_namespaces SET prefix=?', ns.prefix + '_extra');
    await expect(ns.inspect(items('notes'))).rejects.toThrow('overlaps');
    await db.close();
  });

  it.each([
    'DROP TABLE victim',
    'ALTER TABLE victim ADD COLUMN extra TEXT',
    'CREATE INDEX owned_idx ON victim(value)',
    'CREATE TRIGGER owned_sync AFTER INSERT ON victim BEGIN SELECT 1; END',
  ])('rejects foreign schema changes: %s', async (sql) => {
    const db = await createTestPoDb();
    const ns = db.namespace(prefix('notes'), { ownerPackage: 'notes' });
    await ns.migrate(items('notes'));
    const evil = db.namespace(prefix('evil'), { ownerPackage: 'evil' });
    await expect(
      evil.migrate(bundle([sql.replace('victim', ns.prefix + '_items').replace('owned', evil.prefix)])),
    ).rejects.toThrow('outside its prefix');
    expect(await sessionsIn(db, 'notes')).toEqual([]);
    expect(await db.connection.all('SELECT prefix FROM po_db_namespaces')).toEqual([{ prefix: ns.prefix }]);
    await db.close();
  });
});

describe('po-db session purge log', () => {
  it('runs mounted hooks only for confirmed purges and replays missed purges on mount', async () => {
    const db = await createTestPoDb();
    const mounted = db.namespace(prefix('mounted'), { ownerPackage: 'mounted' });
    const unloaded = db.namespace(prefix('unloaded'), { ownerPackage: 'unloaded' });
    await mounted.migrate(items('mounted'));
    await unloaded.migrate(items('unloaded'));
    await seed(db, 'mounted', ['s1', 's2', 's3']);
    await seed(db, 'unloaded', ['s1', 's2', 's3']);
    await mounted.onSessionRemoved(removeSession('mounted'));
    // The other package registered its cleanup on an earlier run, then was unloaded.
    (await unloaded.onSessionRemoved(removeSession('unloaded')))();

    await db.notifySessionRemoved('s1');
    await db.notifySessionRemoved('s2');
    expect(await sessionsIn(db, 'mounted')).toEqual(['s3']);
    // The unloaded package keeps its rows until it mounts: never deleted because a listing missed them.
    expect(await sessionsIn(db, 'unloaded')).toEqual(['s1', 's2', 's3']);

    await unloaded.onSessionRemoved(removeSession('unloaded'));
    expect(await sessionsIn(db, 'unloaded')).toEqual(['s3']);
    const lag = await db.purgeLag();
    expect(lag.map(({ prefix, pending, missed }) => ({ prefix, pending, missed }))).toEqual([
      { prefix: prefix('mounted'), pending: 0, missed: 0 },
      { prefix: prefix('unloaded'), pending: 0, missed: 0 },
    ]);
    await db.close();
  });

  it('keeps a session created after the purge it shares nothing with', async () => {
    const db = await createTestPoDb();
    const ns = db.namespace(prefix('notes'), { ownerPackage: 'notes' });
    await ns.migrate(items('notes'));
    await ns.onSessionRemoved(removeSession('notes'));
    await db.notifySessionRemoved('gone');
    await seed(db, 'notes', ['fresh']);
    await db.notifySessionRemoved('also-gone');
    expect(await sessionsIn(db, 'notes')).toEqual(['fresh']);
    await db.close();
  });

  it('keeps the purge record when a hook fails and replays it on the next mount', async () => {
    const db = await createTestPoDb();
    const ns = db.namespace(prefix('notes'), { ownerPackage: 'notes' });
    await ns.migrate(items('notes'));
    await seed(db, 'notes', ['s1']);
    const onHookError = vi.fn();
    const failing = vi.fn(async () => {
      throw new Error('hook broke');
    });
    const unhook = await ns.onSessionRemoved(failing);
    await db.notifySessionRemoved('s1');
    expect(await sessionsIn(db, 'notes')).toEqual(['s1']);
    expect((await db.purgeLag())[0]).toMatchObject({ prefix: prefix('notes'), pending: 1 });
    unhook();
    await expect(ns.onSessionRemoved(failing)).rejects.toThrow('Pending session purge replay failed');
    await ns.onSessionRemoved(removeSession('notes'));
    expect(await sessionsIn(db, 'notes')).toEqual([]);
    expect(onHookError).not.toHaveBeenCalled();
    await db.close();
  });

  it('prunes rows past retention and reports what a long-unloaded namespace missed', async () => {
    let clock = 1_000;
    const real = await createTestPoDb();

    const db = createPoDb({ connection: real.connection, purgeRetentionMs: 100, now: () => clock });
    const ns = db.namespace(prefix('notes'), { ownerPackage: 'notes' });
    await ns.migrate(items('notes'));
    const unhook = await ns.onSessionRemoved(removeSession('notes'));
    unhook();
    await db.notifySessionRemoved('old');
    clock += 1_000;
    await db.notifySessionRemoved('new');
    const lag = await db.purgeLag();
    expect(lag[0]).toMatchObject({ prefix: prefix('notes'), missed: 1, pending: 1 });
    await real.close();
  });
});

it('commits host removal and purge evidence together before reconciling hooks', async () => {
  const db = await createTestPoDb();
  try {
    await db.connection.exec('CREATE TABLE removals(id TEXT)');
    const hook = vi.fn(async () => {});
    await db.namespace(prefix('demo'), { ownerPackage: 'demo' }).onSessionRemoved(hook);
    await expect(
      db.purgeSession('failed', async (tx) => {
        await tx.run('INSERT INTO removals VALUES (?)', 'failed');
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(hook).not.toHaveBeenCalled();
    await db.purgeSession('ok', (tx) => tx.run('INSERT INTO removals VALUES (?)', 'ok'));
    expect(await db.connection.all('SELECT id FROM removals')).toEqual([{ id: 'ok' }]);
    expect(hook).toHaveBeenCalledExactlyOnceWith('ok', expect.anything());
  } finally {
    await db.close();
  }
});
