import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';
import { createPoDb } from '@agimon-ai/po-db';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import * as persist from '@agimon-ai/po-persist';
import { describe, expect, it, vi } from 'vitest';

import * as adapter from '../../src/builders/server/databaseAdapter';
import { runDb } from '../../src/cli/commands/db';

const capture = () => {
  const chunks: string[] = [];
  return { output: { write: (chunk: string) => void chunks.push(chunk) }, text: () => chunks.join('') };
};

const ownerPackage = '@agimon-ai/po-plugin';
const prefix = sanitizePluginDbPrefix(ownerPackage);
const statement = `CREATE TABLE ${prefix}_rows (session_id TEXT NOT NULL)`;
const step = {
  version: 1,
  name: 'rows',
  statements: [statement],
  checksum: createHash('sha256').update(statement).digest('hex'),
};
const migrations = { sqlite: [step], postgres: [step] };
const source = { ownerPackage, required: true, contributions: [{ ownerPackage, prefix, migrations }] };

async function seeded() {
  const db = await createTestPoDb();
  const ns = db.namespace(prefix, { ownerPackage });
  await ns.migrate(migrations);
  await db.connection.run(`INSERT INTO ${prefix}_rows (session_id) VALUES (?), (?)`, 'live', 'gone');
  return { db, ns };
}

describe('po db', () => {
  it('prints status with namespaces, versions and the ledger', async () => {
    const { db } = await seeded();
    const out = capture();
    expect(
      await runDb(['db', 'status'], {}, out.output, {
        open: async () => createTestPoDb(db.connection),
        listSessions: async () => [],
      }),
    ).toBe(0);
    expect(out.text()).toContain('plugin');
    expect(out.text()).toContain('@agimon-ai/po-plugin');
    expect(out.text()).toContain('v1 ledger 1');
  });

  it('dry-runs orphan GC, refuses on an empty listing, and records purges on --apply', async () => {
    const { db, ns } = await seeded();
    const deps = (sessions: readonly string[]) => ({
      open: async () => createTestPoDb(db.connection),
      listSessions: async () => sessions,
    });
    const refused = capture();
    expect(await runDb(['db', 'gc', '--orphans'], {}, refused.output, deps([]))).toBe(1);
    expect(refused.text()).toContain('Refusing');

    const dry = capture();
    expect(await runDb(['db', 'gc', '--orphans'], {}, dry.output, deps(['live']))).toBe(0);
    expect(dry.text()).toContain('orphan        gone');
    expect(dry.text()).toContain('Dry run');

    const applied = capture();
    expect(await runDb(['db', 'gc', '--orphans', '--apply'], {}, applied.output, deps(['live']))).toBe(0);
    await ns.onSessionRemoved((sessionId, tx) => tx.run(`DELETE FROM ${prefix}_rows WHERE session_id = ?`, sessionId));
    expect(await db.connection.all(`SELECT session_id FROM ${prefix}_rows`)).toEqual([{ session_id: 'live' }]);
  });

  it('shows help for unknown subcommands and reports a missing database', async () => {
    const help = capture();
    expect(
      await runDb(['db', 'nope'], {}, help.output, { open: async () => undefined, listSessions: async () => [] }),
    ).toBe(1);
    expect(stripVTControlCharacters(help.text())).toContain('Usage: po db');
    const missing = capture();
    expect(
      await runDb(['db', 'status'], {}, missing.output, { open: async () => undefined, listSessions: async () => [] }),
    ).toBe(0);
    expect(missing.text()).toContain('No Po database yet');
  });
});

describe('admitted database migrations', () => {
  it('plans without creating ledgers, commits once and detects drift on inspection', async () => {
    const db = await createTestPoDb();
    const writes: boolean[] = [];
    const deps = {
      open: async (write: boolean) => {
        writes.push(write);
        return createTestPoDb(db.connection);
      },
      sources: async () => [source],
      listSessions: async () => [],
    };
    try {
      const plan = capture();
      expect(await runDb(['db', 'migrate', '--dry-run', '--json'], {}, plan.output, deps)).toBe(0);
      expect(JSON.parse(plan.text())).toMatchObject({
        dialect: 'sqlite',
        namespaces: [{ status: 'active', pending: [1], committed: false }],
      });
      expect(await db.connection.all('SELECT name FROM sqlite_master')).toEqual([]);
      const applied = capture();
      expect(await runDb(['db', 'migrate', '--apply', '--json'], {}, applied.output, deps)).toBe(0);
      expect(JSON.parse(applied.text()).namespaces).toMatchObject([
        { installedVersion: 1, ledger: 1, committed: true },
      ]);
      const status = capture();
      expect(await runDb(['db', 'status', '--json'], {}, status.output, deps)).toBe(0);
      expect(JSON.parse(status.text()).namespaces).toMatchObject([{ pending: [], ledger: 1 }]);
      await db.connection.run(`UPDATE ${prefix}_migrations_log SET checksum='drift'`);
      const failure = capture();
      expect(await runDb(['db', 'migrate', '--dry-run', '--json'], {}, failure.output, deps)).toBe(1);
      expect(JSON.parse(failure.text()).namespaces).toMatchObject([
        { status: 'failed', failure: 'MigrationChecksumMismatchError' },
      ]);
      expect(writes).toEqual([false, true, false, false]);
    } finally {
      await db.close();
    }
  });
  it('rejects ambiguous or implicit writes and conflicting declarations before opening', async () => {
    let opened = false;
    const deps = {
      open: async () => {
        opened = true;
        return undefined;
      },
      listSessions: async () => [],
    };
    for (const flags of [
      ['migrate'],
      ['migrate', '--dry-run', '--apply'],
      ['status', '--apply'],
      ['gc', '--apply'],
      ['migrate', '--apply', '--force'],
    ]) {
      expect(await runDb(['db', ...flags], {}, capture().output, deps)).toBe(1);
    }
    const out = capture();
    expect(
      await runDb(['db', 'migrate', '--apply', '--json'], {}, out.output, {
        ...deps,
        sources: async () => [source, { ...source, ownerPackage: '@agimon-ai/other' }],
      }),
    ).toBe(1);
    expect(JSON.parse(out.text())).toEqual({ error: 'CatalogFailed' });
    expect(opened).toBe(false);
  });
  it('does not include raw driver diagnostics in errors', async () => {
    const out = capture();
    expect(
      await runDb(['db', 'status', '--json'], {}, out.output, {
        open: async () => {
          throw new Error('postgres://example:secret@host');
        },
        listSessions: async () => [],
      }),
    ).toBe(1);
    expect(JSON.parse(out.text())).toEqual({ error: 'DatabaseOpenFailed' });
    const readable = capture();
    const refused = Object.assign(new Error('postgres://example:secret@host'), { code: 'ECONNREFUSED' });
    await runDb(['db', 'status'], {}, readable.output, {
      open: () => Promise.reject(refused),
      listSessions: async () => [],
    });
    expect(readable.text()).toContain('DatabaseOpenFailed (ECONNREFUSED)');
    expect(readable.text()).not.toContain('secret');
  });
});

describe('database command safeguards', () => {
  it('distinguishes explicit help from duplicate flags and missing migration storage', async () => {
    const help = capture();
    expect(await runDb(['db', '--help'], {}, help.output)).toBe(0);
    expect(help.text()).toContain('migrate --dry-run');
    const missing = capture();
    const deps = { open: async () => undefined, listSessions: async () => [] };
    expect(await runDb(['db', 'status', '--json', '--json'], {}, capture().output, deps)).toBe(1);
    expect(await runDb(['db', 'migrate', '--apply', '--json'], {}, missing.output, deps)).toBe(1);
    expect(JSON.parse(missing.text())).toEqual({ error: 'DatabaseMissing' });
  });

  it('groups repeated owner references and ignores empty ids and unrelated tables', async () => {
    const { db } = await seeded();
    try {
      await db.connection.exec(`CREATE TABLE ${prefix}_links(owner_session_id TEXT);
        INSERT INTO ${prefix}_links VALUES (NULL), (''), ('gone'), ('other');
        CREATE TABLE unrelated(session_id TEXT); INSERT INTO unrelated VALUES ('ignored');`);
      const run = async (sessions: string[], ...flags: string[]) => {
        const out = capture();
        expect(
          await runDb(['db', 'gc', '--orphans', ...flags], {}, out.output, {
            open: async () => createTestPoDb(db.connection),
            listSessions: async () => sessions,
          }),
        ).toBe(0);
        return out.text();
      };
      expect((await run(['live'])).split('\n').slice(0, -2)).toEqual([
        `orphan        gone  ${prefix}_links, ${prefix}_rows`,
        `orphan        other  ${prefix}_links`,
      ]);
      expect(await run(['live', 'other', 'gone'], '--apply')).toBe('No orphaned session rows.\n');
    } finally {
      await db.close();
    }
  });

  it('fails closed on unsafe table names without printing the identifier', async () => {
    const { db } = await seeded();
    try {
      await db.connection.exec(`CREATE TABLE "${prefix}_private-name"(session_id TEXT)`);
      const out = capture();
      expect(
        await runDb(['db', 'gc', '--orphans', '--apply'], {}, out.output, {
          open: async () => createTestPoDb(db.connection),
          listSessions: async () => ['live'],
        }),
      ).toBe(1);
      expect(out.text()).toContain('SessionCatalogFailed');
      expect(out.text()).not.toContain('private');
    } finally {
      await db.close();
    }
  });

  it('warns operators when a namespace missed a pruned purge', async () => {
    const { db, ns } = await seeded();
    try {
      (await ns.onSessionRemoved(async () => {}))();
      let now = 1000;
      const writer = createPoDb({ connection: db.connection, purgeRetentionMs: 100, now: () => now });
      await writer.notifySessionRemoved('old');
      now += 1000;
      await writer.notifySessionRemoved('new');
      const out = capture();
      expect(
        await runDb(['db', 'status'], {}, out.output, {
          open: async () => writer,
          listSessions: async () => [],
        }),
      ).toBe(0);
      expect(out.text()).toContain(`${prefix} pending 1 missed 1`);
      expect(out.text()).toContain('Run po db gc --orphans');
    } finally {
      await db.close();
    }
  });
});

it('reports empty storage and rejects missing ledger evidence in text mode', async () => {
  const db = await createTestPoDb();
  const status = async (sources = [source]) => {
    const out = capture();
    const code = await runDb(['db', 'status'], {}, out.output, {
      open: async () => createTestPoDb(db.connection),
      listSessions: async () => [],
      sources: async () => sources,
    });
    return { code, text: out.text() };
  };
  try {
    expect(await status([])).toMatchObject({ code: 0, text: expect.stringContaining('none registered yet') });
    await db.namespace(prefix, { ownerPackage }).migrate(migrations);
    await db.connection.exec(`DROP TABLE ${prefix}_migrations_log`);
    expect(await status()).toMatchObject({ code: 1, text: expect.stringContaining('failed') });
  } finally {
    await db.close();
  }
});

it.each([true, false])('requires an authoritative remote session catalog (visible: %s)', async (visible) => {
  const { db } = await seeded();
  const catalog = await createTestPoDb();
  try {
    const check = vi.spyOn(persist, 'migratePostgresSessionSchema').mockResolvedValue(undefined);
    const get = vi.spyOn(catalog.connection, 'get').mockResolvedValue(visible ? { ok: 1 } : undefined);
    const list = vi.spyOn(catalog.connection, 'all').mockResolvedValue([{ session_id: 'live' }]);
    const close = vi.spyOn(catalog.connection, 'close');
    vi.spyOn(adapter, 'readHostDbAdapter').mockResolvedValue({
      abiVersion: 1,
      dialect: 'postgres',
      capabilities: db.connection.capabilities,
      open: async (target) =>
        target.kind === 'remote' && target.schema === persist.POSTGRES_SESSIONS_SCHEMA
          ? catalog.connection
          : db.connection,
    });
    const out = capture();
    expect(await runDb(['db', 'gc', '--orphans'], {}, out.output)).toBe(visible ? 0 : 1);
    expect(check).toHaveBeenCalledWith(catalog.connection, { readOnly: true });
    expect(get).toHaveBeenCalledWith(expect.stringContaining('NOT row_security_active'));
    expect(close).toHaveBeenCalledOnce();
    if (visible) {
      expect(list).toHaveBeenCalledWith(expect.stringContaining("NOT starts_with(session_id, 'receipts:')"));
      expect(out.text()).toContain('orphan        gone');
      expect(out.text()).not.toContain('orphan        live');
    } else {
      expect(list).not.toHaveBeenCalled();
      expect(out.text()).toContain('SessionCatalogFailed');
    }
  } finally {
    vi.restoreAllMocks();
    await catalog.close();
    await db.close();
  }
});
