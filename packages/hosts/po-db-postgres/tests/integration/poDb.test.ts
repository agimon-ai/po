import { createHash } from 'node:crypto';

import { type DbExecutor, sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { createPoDb } from '@agimon-ai/po-db';
import type { PoDbHandle } from '@agimon-ai/po-db';
import { describe, expect, it } from 'vitest';

import { createPostgresDbAdapter } from '../../src/exports';
import { pglitePool } from '../../src/exports/testing';

const notes = sanitizePluginDbPrefix('notes');
// Embedding the first prefix in the second package name creates two valid but overlapping claims.
const nested = sanitizePluginDbPrefix(notes);
const other = sanitizePluginDbPrefix('other');
function bundle(...statements: string[]) {
  const step = {
    version: 1,
    name: 'initial',
    statements,
    checksum: createHash('sha256').update(statements.join('\0')).digest('hex'),
  };
  return { sqlite: [step], postgres: [step] };
}
const items = (prefix: string) =>
  bundle(`CREATE TABLE ${prefix}_items (session_id TEXT NOT NULL, value TEXT NOT NULL)`);

async function postgresPoDb(options: { now?: () => number; purgeRetentionMs?: number } = {}): Promise<PoDbHandle> {
  const connection = await createPostgresDbAdapter({ pool: pglitePool() }).open(
    { kind: 'remote', schema: 'po_host' },
    {} as never,
  );
  return createPoDb({ connection, ...options });
}

const seed = async (db: PoDbHandle, prefix: string, sessions: readonly string[]) => {
  for (const session of sessions)
    await db.connection.run(`INSERT INTO ${prefix}_items (session_id, value) VALUES (?, ?)`, session, 'x');
};
const sessionsIn = async (db: PoDbHandle, prefix: string) =>
  (await db.connection.all<{ session_id: string }>(`SELECT session_id FROM ${prefix}_items ORDER BY session_id`)).map(
    (row) => row.session_id,
  );
const removeSession = (prefix: string) => async (sessionId: string, tx: DbExecutor) =>
  tx.run(`DELETE FROM ${prefix}_items WHERE session_id = ?`, sessionId);

describe('po-db on Postgres', () => {
  it('round-trips only the selected bytea range, including empty views', async () => {
    const db = await postgresPoDb();
    try {
      const bytes = new Uint8Array([42, 0, 255, 42]);
      const row = await db.connection.get(
        'SELECT ?::bytea AS data, ?::bytea AS empty',
        bytes.subarray(1, 3),
        bytes.subarray(2, 2),
      );
      expect(row).toEqual({ data: new Uint8Array([0, 255]), empty: new Uint8Array() });
    } finally {
      await db.close();
    }
  });

  it('migrates namespaces once, records owners, and refuses overlaps', async () => {
    const db = await postgresPoDb();
    expect(db.dialect).toBe('postgres');
    const ns = db.namespace(notes, { ownerPackage: 'notes' });
    const migrations = items(notes);
    await expect(ns.migrate({ ...migrations, postgres: [] })).rejects.toThrow(
      'Missing generated migrations for postgres',
    );
    expect(await ns.migrate(migrations)).toMatchObject({ applied: [1] });
    expect(await ns.migrate(migrations)).toMatchObject({ applied: [] });
    expect(await db.connection.all(`SELECT version, origin, checksum FROM ${notes}_migrations_log`)).toEqual([
      { version: 1, origin: 'applied', checksum: migrations.postgres[0]!.checksum },
    ]);
    await expect(db.namespace(nested, { ownerPackage: notes }).migrate(items(nested))).rejects.toThrow('overlaps');
    const ownerPackage = 'a'.repeat(48);
    const longest = sanitizePluginDbPrefix(ownerPackage);
    await db.namespace(longest, { ownerPackage }).migrate(items(longest));
    expect(await db.connection.all(`SELECT version FROM ${longest}_migrations_log`)).toEqual([{ version: 1 }]);
    expect(() => db.namespace('a'.repeat(49), { ownerPackage })).toThrow('Invalid po-db');
    expect(() => db.database).toThrow('sqlite connection');
    await db.close();
  });

  it('guards the prefix through pg_catalog: no foreign creates, drops or alters', async () => {
    const db = await postgresPoDb();
    await db.namespace(notes, { ownerPackage: 'notes' }).migrate(items(notes));
    await seed(db, notes, ['kept']);
    await db.connection.exec(
      `CREATE FUNCTION ${notes}_touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
    );
    const foreign = db.namespace(other, { ownerPackage: 'other' });
    for (const statement of [
      'CREATE TABLE stray (id INT)',
      `CREATE TABLE public.${other}_items (id INT)`,
      'ALTER TABLE po_db_namespaces ADD COLUMN unexpected TEXT',
      `CREATE INDEX ${other}_registry ON po_db_namespaces (prefix)`,
      `DROP TABLE ${notes}_items`,
      `ALTER TABLE ${notes}_items ADD COLUMN extra TEXT`,
      `ALTER TABLE ${notes}_items ADD CONSTRAINT ${notes}_nonempty CHECK (length(value) > 0)`,
      `CREATE INDEX ${other}_idx ON ${notes}_items (value)`,
      `CREATE TRIGGER ${other}_touch BEFORE INSERT ON ${notes}_items FOR EACH ROW EXECUTE FUNCTION ${notes}_touch()`,
    ]) {
      await expect(foreign.migrate(bundle(statement)), statement).rejects.toThrow('outside its prefix');
      expect(await db.connection.all(`SELECT * FROM ${notes}_items`)).toEqual([{ session_id: 'kept', value: 'x' }]);
      expect(await db.connection.all('SELECT prefix FROM po_db_namespaces')).toEqual([{ prefix: notes }]);
      expect(await db.connection.get(`SELECT to_regclass('${other}_migrations_log') AS ledger`)).toEqual({
        ledger: null,
      });
    }
    await foreign.migrate(items(other));
    expect(() => db.namespace(notes, { ownerPackage: 'other' })).toThrow('does not match');
    await db.close();
  });

  it('logs purges, runs mounted hooks, and replays missed purges on mount', async () => {
    const db = await postgresPoDb();
    const mountedPrefix = sanitizePluginDbPrefix('pkg-mounted');
    const mounted = db.namespace(mountedPrefix, { ownerPackage: 'pkg-mounted' });
    const unloadedPrefix = sanitizePluginDbPrefix('pkg-unloaded');
    const unloaded = db.namespace(unloadedPrefix, { ownerPackage: 'pkg-unloaded' });
    await mounted.migrate(items(mountedPrefix));
    await unloaded.migrate(items(unloadedPrefix));
    await seed(db, mountedPrefix, ['s1', 's2', 's3']);
    await seed(db, unloadedPrefix, ['s1', 's2', 's3']);
    await mounted.onSessionRemoved(removeSession(mountedPrefix));
    (await unloaded.onSessionRemoved(removeSession(unloadedPrefix)))();
    await db.notifySessionRemoved('s1');
    await db.notifySessionRemoved('s2');
    expect(await sessionsIn(db, mountedPrefix)).toEqual(['s3']);
    expect(await sessionsIn(db, unloadedPrefix)).toEqual(['s1', 's2', 's3']);
    await unloaded.onSessionRemoved(removeSession(unloadedPrefix));
    expect(await sessionsIn(db, unloadedPrefix)).toEqual(['s3']);
    expect((await db.purgeLag()).map(({ prefix, pending, missed }) => ({ prefix, pending, missed }))).toEqual([
      { prefix: mountedPrefix, pending: 0, missed: 0 },
      { prefix: unloadedPrefix, pending: 0, missed: 0 },
    ]);
    await db.close();
  });

  it('prunes past retention and reports what an unloaded namespace missed', async () => {
    let clock = 1_000;
    const db = await postgresPoDb({ now: () => clock, purgeRetentionMs: 100 });
    const ns = db.namespace(notes, { ownerPackage: 'notes' });
    await ns.migrate(items(notes));
    (await ns.onSessionRemoved(removeSession(notes)))();
    await db.notifySessionRemoved('old');
    clock += 1_000;
    await db.notifySessionRemoved('new');
    expect((await db.purgeLag())[0]).toMatchObject({ prefix: notes, missed: 1, pending: 1 });
    await db.close();
  });
});

const testUrl = process.env.PO_TEST_POSTGRES_URL;

it.skipIf(!testUrl)('serializes competing namespace registrations across independent PostgreSQL pools', async () => {
  if (!testUrl) throw new Error('Expected an isolated PostgreSQL test URL');
  const schema = `guard_${crypto.randomUUID().replaceAll('-', '')}`;
  const open = async () => {
    const adapter = createPostgresDbAdapter({ connectionString: testUrl });
    return createPoDb({ connection: await adapter.open({ kind: 'remote', schema }, {} as never) });
  };
  const first = await open();
  try {
    const second = await open();
    try {
      // Hold the registry lock until both pools are really queued, not merely scheduled together.
      const { registrations } = await first.connection.transaction(async (tx) => {
        await tx.get("SELECT pg_advisory_xact_lock(hashtextextended('po_db_namespaces', 0)) AS locked");
        const registrations = Promise.allSettled([
          first.namespace(notes, { ownerPackage: 'notes' }).migrate(items(notes)),
          second.namespace(nested, { ownerPackage: notes }).migrate(items(nested)),
        ]);
        await expect
          .poll(
            () =>
              tx.get(
                `SELECT count(*) AS waiting FROM pg_locks AS waiter
           JOIN pg_locks AS holder USING (locktype, database, classid, objid, objsubid)
           WHERE holder.pid = pg_backend_pid() AND holder.locktype = 'advisory'
             AND holder.granted AND NOT waiter.granted`,
              ),
            { timeout: 5000 },
          )
          .toEqual({ waiting: 2 });
        return { registrations };
      });
      const results = await registrations;
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')?.reason.message).toContain('overlaps');
      expect(await first.connection.all('SELECT prefix FROM po_db_namespaces')).toHaveLength(1);
    } finally {
      await second.close();
    }
  } finally {
    try {
      await first.connection.exec(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await first.close();
    }
  }
});

it.skipIf(!testUrl)(
  'retries serialization failures and deadlocks on fresh snapshots and drains owned pools',
  async () => {
    if (!testUrl) throw new Error('Expected an isolated PostgreSQL test URL');
    const schema = 'retry_' + crypto.randomUUID().replaceAll('-', '');
    const open = () =>
      createPostgresDbAdapter({ connectionString: testUrl, maxConnections: 1 }).open(
        { kind: 'remote', schema },
        {} as never,
      );
    const first = await open();
    try {
      const second = await open();
      const pid = await second.get<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      try {
        await first.exec('CREATE TABLE counters (id INT PRIMARY KEY, n INT NOT NULL)');
        await first.exec('INSERT INTO counters VALUES (1, 0), (2, 0)');
        const increment = 'UPDATE counters SET n = n + 1 WHERE id = ?';
        const snapshots: number[] = [];
        await first.transaction(async (tx) => {
          const row = await tx.get<{ n: number }>('SELECT n FROM counters WHERE id = 1');
          snapshots.push(row!.n);
          // A concurrent committed update invalidates the first serializable snapshot (40001).
          if (snapshots.length === 1) await second.run(increment, 1);
          await tx.run(increment, 1);
        });
        expect(snapshots).toEqual([0, 1]);

        // Both transactions own their first row before requesting the other (40P01).
        let unlock!: () => void;
        const ready = new Promise<void>((resolve) => {
          unlock = resolve;
        });
        let attempts = 0;
        const updateBoth = (db: typeof first, id: number) =>
          db.transaction(async (tx) => {
            await tx.run(increment, id);
            if (++attempts === 2) unlock();
            await ready;
            await tx.run(increment, 3 - id);
          });
        await Promise.all([updateBoth(first, 1), updateBoth(second, 2)]);
        expect(attempts).toBe(3);
        expect(await first.all('SELECT n FROM counters ORDER BY id')).toEqual([{ n: 4 }, { n: 2 }]);
      } finally {
        await second.close();
      }
      await expect.poll(() => first.all('SELECT pid FROM pg_stat_activity WHERE pid = ?', pid!.pid)).toEqual([]);
    } finally {
      try {
        await first.exec(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await first.close();
      }
    }
  },
);
