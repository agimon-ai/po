import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import { migrationRunner, type PoDbHandle } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { createRegistryStore } from '@agimon-ai/po-registry';
import pgMigrations from '@agimon-ai/po-registry/extensions/migrations.postgres';
import registryMigrations from '@agimon-ai/po-registry/extensions/migrations.sqlite';
import pgModels from '@agimon-ai/po-registry/extensions/models.postgres';
import registryModels from '@agimon-ai/po-registry/extensions/models.sqlite';
import { createOpenSessionRegistry } from '@agimon-ai/po-session/history';
import { afterEach, describe, expect, it, vi } from 'vitest';

import removalMigrations, { models } from '../../generated/migrations';

const order = vi.hoisted(() => [] as string[]);
vi.mock('@agimon-ai/po-core/platform', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agimon-ai/po-core/platform')>();
  return {
    ...original,
    // The folders are recorded inside the session database, so the purge must read them before deleting it.
    readSessionFileDirectories: vi.fn(async () => {
      order.push('read');
      return { agentDirectory: '/agent', temporaryDirectory: '/tmp/po-session' };
    }),
    removeSessionFiles: vi.fn(async (input: { directories?: unknown }) => {
      order.push(`outputs:${input.directories === undefined ? 'none' : 'recorded'}`);
    }),
  };
});

const {
  createHostSessionRemoval,
  SESSION_REMOVAL_OWNER,
  openSessionRemovalStore,
  purgeSession,
  SESSION_REMOVAL_CLAIM_TTL_MS,
  SESSION_REMOVAL_RETENTION_MS,
  SESSION_REMOVAL_UNAVAILABLE,
} = await import('../../src/builders/server/sessionRemoval');

const [sessionRemovalMigration] = removalMigrations;
const DAY = 24 * 60 * 60 * 1000;
const roots: string[] = [];
const handles: PoDbHandle[] = [];
afterEach(async () => {
  order.length = 0;
  for (const handle of handles.splice(0)) await handle.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temp(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-removal-')));
  roots.push(root);
  return root;
}

async function db(file?: Parameters<typeof createTestPoDb>[0]): Promise<PoDbHandle> {
  const handle = await createTestPoDb(file);
  handles.push(handle);
  await testNamespace(handle, sessionRemovalMigration, models);
  const registry = handle.dialect === 'postgres' ? pgMigrations[0] : registryMigrations[0];
  await handle.migrate(registry.prefix, registry.migrations, {
    ownerPackage: registry.ownerPackage,
    models: { sqlite: registryModels, postgres: pgModels },
  });
  return handle;
}

function clock(start = 1_000_000) {
  let at = start;
  return { now: () => at, advance: (ms: number) => (at += ms) };
}

const record = (sessionId: string, workspaceId = 'w1'): OpenSessionRecord => ({
  sessionId,
  workspaceId,
  cwd: '/repo',
  name: `Session ${sessionId}`,
  createdAt: '2025-01-01T00:00:00.000Z',
});

const entry = (sessionId: string, workspaceId = 'w1') => ({
  sessionId,
  workspaceId,
  name: sessionId,
  firstMessage: 'hello',
  createdAt: '2025-01-01T00:00:00.000Z',
});

describe('session removal store', () => {
  it.each(['sqlite', 'postgres'])(
    'applies the model baseline and fences stale claims on %s',
    async (dialect) => {
      const handle = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : undefined);
      handles.push(handle);
      await testNamespace(handle, sessionRemovalMigration, models);
      const time = clock(Date.now());
      const first = openSessionRemovalStore(handle, time);
      await first.mark(entry('s1'));
      const runner = migrationRunner(handle, [
        {
          ownerPackage: SESSION_REMOVAL_OWNER,
          required: true,
          contributions: [sessionRemovalMigration],
          models: models[handle.dialect as 'sqlite'],
        },
      ]);
      expect(await runner.apply()).toMatchObject([{ ownerPackage: SESSION_REMOVAL_OWNER, committed: true }]);
      expect(await runner.plan()).toMatchObject([{ installedVersion: 1, pending: [] }]);
      const second = openSessionRemovalStore(handle, time);
      expect(await second.list('w1')).toMatchObject([{ sessionId: 's1', removedAt: time.now() }]);
      time.advance(SESSION_REMOVAL_RETENTION_MS);
      expect(await second.due()).toEqual(['s1']);
      const stamp = await first.claim('s1');
      expect(stamp).toBe(time.now());
      expect(await second.claim('s1')).toBeUndefined();
      time.advance(SESSION_REMOVAL_CLAIM_TTL_MS + 1);
      expect(await second.claim('s1')).toBe(time.now());
      await first.release('s1', stamp!);
      await first.done('s1', stamp!);
      expect(await first.restore('w1', 's1')).toBe(false);
      await second.release('s1', time.now());
      expect(await first.restore('w1', 's1')).toBe(true);
    },
    30_000,
  );

  it('keeps the first removal time when Remove repeats', async () => {
    const time = clock();
    const store = openSessionRemovalStore(await db(), time);
    await store.mark(entry('s1'));
    time.advance(DAY);
    await store.mark({ ...entry('s1'), name: 'renamed' });
    expect(await store.list('w1')).toEqual([
      { ...entry('s1'), removedAt: 1_000_000, purgeAfter: 1_000_000 + SESSION_REMOVAL_RETENTION_MS },
    ]);
  });

  it('lists ids across workspaces and rows per workspace, newest first', async () => {
    const time = clock();
    const store = openSessionRemovalStore(await db(), time);
    await store.mark(entry('old'));
    time.advance(1);
    await store.mark(entry('new'));
    await store.mark(entry('other', 'w2'));
    expect([...(await store.ids())].sort()).toEqual(['new', 'old', 'other']);
    expect((await store.list('w1')).map((row) => row.sessionId)).toEqual(['new', 'old']);
    expect((await store.list('w2')).map((row) => row.sessionId)).toEqual(['other']);
  });

  it('restores until a sweeper claims the row, even after it is due', async () => {
    const time = clock();
    const store = openSessionRemovalStore(await db(), time);
    await store.mark(entry('s1'));
    await store.mark(entry('s2'));
    expect(await store.restore('w2', 's1')).toBe(false);
    expect(await store.restore('w1', 's1')).toBe(true);
    expect(await store.restore('w1', 's1')).toBe(false);
    time.advance(SESSION_REMOVAL_RETENTION_MS + 1);
    await store.mark(entry('s3'));
    expect(await store.restore('w1', 's2')).toBe(true);
    await store.mark(entry('s4'));
    time.advance(SESSION_REMOVAL_RETENTION_MS);
    expect(await store.claim('s4')).toBeDefined();
    expect(await store.restore('w1', 's4')).toBe(false);
    expect(await store.ids()).toEqual(new Set(['s3', 's4']));
  });

  it('retakes a stale claim and refuses a fresh one', async () => {
    const time = clock();
    const store = openSessionRemovalStore(await db(), time);
    await store.mark(entry('s1'));
    expect(await store.claim('s1')).toBeUndefined();
    time.advance(SESSION_REMOVAL_RETENTION_MS);
    expect(await store.claim('s1')).toBe(time.now());
    expect(await store.due()).toEqual([]);
    time.advance(SESSION_REMOVAL_CLAIM_TTL_MS - 1);
    expect(await store.claim('s1')).toBeUndefined();
    time.advance(2);
    expect(await store.due()).toEqual(['s1']);
    const retaken = await store.claim('s1');
    expect(retaken).toBe(time.now());
    await store.done('s1', retaken!);
    expect(await store.ids()).toEqual(new Set());
  });
});

describe('host session removal', () => {
  const removal = async (
    database: PoDbHandle | undefined,
    overrides: Partial<Parameters<typeof createHostSessionRemoval>[0]> = {},
  ) => {
    const purge = vi.fn(async (_sessionId: string): Promise<'removed' | 'busy'> => 'removed');
    const notices: string[] = [];
    const records = createOpenSessionRegistry(path);
    const sessions = createRegistryStore(database ?? (await db()), 'home').sessions;
    await records.hydrate(sessions, 'home');
    if (
      !records.list().length &&
      !(database && (await openSessionRemovalStore(database, { homeScope: 'home' }).ids()).size)
    ) {
      await records.add(record('s1'));
      await records.add(record('s2'));
    }
    const host = createHostSessionRemoval({
      database: async () => database,
      homeScope: 'home',
      openSessions: records,
      summary: async () => ({ firstMessage: 'first words', createdAt: '2025-02-02T00:00:00.000Z' }),
      isLive: () => false,
      purge,
      onNotice: (message) => notices.push(message),
      ...overrides,
    });
    return { host, purge, notices, records };
  };

  it('hides a removed session from History and its handoff list, then restores it', async () => {
    const time = clock();
    const { host, records, purge } = await removal(await db(), { now: time.now });
    await host.mark('s1');
    expect(records.list().map((entry) => entry.sessionId)).toEqual(['s2']);
    expect(purge).not.toHaveBeenCalled();
    expect(await host.hidden(['live'])).toEqual(new Set(['live', 's1']));
    expect(await host.list('w1')).toEqual([
      {
        id: 's1',
        name: 'Session s1',
        firstMessage: 'first words',
        createdAt: '2025-02-02T00:00:00.000Z',
        updatedAt: new Date(1_000_000).toISOString(),
        removedAt: new Date(1_000_000).toISOString(),
        purgeAt: new Date(1_000_000 + SESSION_REMOVAL_RETENTION_MS).toISOString(),
      },
    ]);
    expect(await host.restore('w1', 's1')).toBe(true);
    expect(records.get('s1')).toMatchObject(record('s1'));
    expect(await host.hidden(['live'])).toEqual(new Set(['live']));
  });

  it.each(['sqlite', 'postgres'])('rolls back both conflicting transitions on %s', async (dialect) => {
    const database = await db(dialect === 'postgres' ? await openPgliteConnection() : undefined);
    const { host, records } = await removal(database);
    const store = openSessionRemovalStore(database, { homeScope: 'home' });
    const sessions = createRegistryStore(database, 'home').sessions;
    const before = await sessions.get('s1');
    await store.mark(entry('s1'));
    await expect(host.mark('s1')).rejects.toThrow(SESSION_REMOVAL_UNAVAILABLE);
    expect(await sessions.get('s1')).toEqual(before);
    expect(records.get('s1')).toMatchObject(record('s1'));
    await store.restore('w1', 's1');
    await host.mark('s1');
    expect(await sessions.get('s1')).toBeNull();
    expect(await sessions.create(before!)).toBe(true);
    await expect(host.restore('w1', 's1')).rejects.toThrow('Session already open');
    expect(records.get('s1')).toBeUndefined();
    expect(await store.ids()).toEqual(new Set(['s1']));
    expect(await sessions.remove('s1', before!)).toBe(true);
    expect(await host.restore('w1', 's1')).toBe(true);
    expect((await sessions.get('s1'))?.generation).not.toBe(before!.generation);
  });

  it('retains cleanup paths across restart and refuses restore after destructive work begins', async () => {
    const time = clock();
    const database = await db();
    const first = await removal(database, {
      now: time.now,
      purge: async (_, progress) => {
        await progress.checkpoint({ agentDirectory: '/agent', temporaryDirectory: '/tmp/po-session' });
        throw new Error('interrupted');
      },
    });
    await first.host.mark('s1');
    time.advance(SESSION_REMOVAL_RETENTION_MS);
    expect(await first.host.sweep()).toEqual([]);
    const second = await removal(database, {
      now: time.now,
      purge: async (_, progress) => {
        expect(progress.directories).toMatchObject({ agentDirectory: '/agent' });
        return 'removed';
      },
    });
    expect(await second.host.restore('w1', 's1')).toBe(false);
    expect(await second.host.sweep()).toEqual(['s1']);
  });

  it('follows withdrawal and replacement without closing either database', async () => {
    const original = await db();
    let current: PoDbHandle | undefined = original;
    const { host } = await removal(original, { database: async () => current });
    await host.mark('s1');
    current = undefined;
    await expect(host.mark('s2')).rejects.toThrow(SESSION_REMOVAL_UNAVAILABLE);
    current = await db();
    await (await removal(current)).host.mark('s2');
    expect(await host.hidden([])).toEqual(new Set(['s2']));
    current = original;
    expect(await host.hidden([])).toEqual(new Set(['s1']));
  });

  it('refuses Remove without a store and keeps the session', async () => {
    const { host, records, purge } = await removal(undefined);
    await expect(host.mark('s1')).rejects.toThrow(SESSION_REMOVAL_UNAVAILABLE);
    expect(records.list().map((entry) => entry.sessionId)).toEqual(['s1', 's2']);
    expect(purge).not.toHaveBeenCalled();
    expect(await host.hidden(['live'])).toEqual(new Set(['live']));
  });

  it('purges nothing before 7 days and a due session once', async () => {
    const time = clock();
    const { host, purge } = await removal(await db(), { now: time.now });
    await host.mark('s1');
    time.advance(SESSION_REMOVAL_RETENTION_MS - 1);
    expect(await host.sweep()).toEqual([]);
    time.advance(1);
    expect(await host.sweep()).toEqual(['s1']);
    expect(await host.sweep()).toEqual([]);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(await host.hidden([])).toEqual(new Set());
  });

  it('skips a live session and keeps a busy one for the next sweep', async () => {
    const time = clock();
    let live = true;
    let busy = true;
    const purge = vi.fn(async (): Promise<'removed' | 'busy'> => (busy ? 'busy' : 'removed'));
    const { host } = await removal(await db(), { now: time.now, isLive: () => live, purge });
    await host.mark('s1');
    time.advance(SESSION_REMOVAL_RETENTION_MS);
    expect(await host.sweep()).toEqual([]);
    expect(purge).not.toHaveBeenCalled();
    live = false;
    expect(await host.sweep()).toEqual([]);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(await host.hidden([])).toEqual(new Set(['s1']));
    busy = false;
    expect(await host.sweep()).toEqual(['s1']);
  });

  it('records a purge for plugin cleanup only once the session is removed, never while busy', async () => {
    const time = clock();
    let busy = true;
    const purge = vi.fn(async (): Promise<'removed' | 'busy'> => (busy ? 'busy' : 'removed'));
    const database = await db();
    const namespace = database.namespace(sessionRemovalMigration.prefix, { ownerPackage: SESSION_REMOVAL_OWNER });
    const cleaned: string[] = [];
    await namespace.onSessionRemoved(async (id) => {
      cleaned.push(id);
    });
    const { host } = await removal(database, { now: time.now, purge });
    await host.mark('s1');
    time.advance(SESSION_REMOVAL_RETENTION_MS);
    expect(await host.sweep()).toEqual([]);
    expect(cleaned).toEqual([]);
    busy = false;
    expect(await host.sweep()).toEqual(['s1']);
    expect(cleaned).toEqual(['s1']);
  });

  it('reports a failed purge by session id and keeps the row', async () => {
    const time = clock();
    const purge = vi.fn(async (): Promise<'removed' | 'busy'> => {
      throw new Error('disk full');
    });
    const { host, notices } = await removal(await db(), { now: time.now, purge });
    await host.mark('s1');
    time.advance(SESSION_REMOVAL_RETENTION_MS);
    expect(await host.sweep()).toEqual([]);
    expect(notices).toEqual(['Removed session s1 could not be deleted yet: disk full']);
    // The claim was released, so the next sweep tries again at once.
    expect(await host.sweep()).toEqual([]);
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it('purges once when two processes sweep one database', async () => {
    const file = path.join(temp(), 'po.sqlite');
    const time = clock();
    const first = await removal(await db(file), { now: time.now });
    const second = await removal(await db(file), { now: time.now, purge: first.purge });
    await first.host.mark('s1');
    await first.host.mark('s2');
    // Both open (and migrate) first: in one test process the two connections block each other's transactions,
    // which two real Po processes do not.
    await second.host.hidden([]);
    time.advance(SESSION_REMOVAL_RETENTION_MS);
    const [a, b] = await Promise.all([first.host.sweep(), second.host.sweep()]);
    // The synchronous SQLite handles can block even the losing sweeper's claim release. Simulate
    // the next hourly sweep, after any stranded claim has expired.
    time.advance(SESSION_REMOVAL_CLAIM_TTL_MS + 1);
    const [c, d] = await Promise.all([first.host.sweep(), second.host.sweep()]);
    expect([...a, ...b, ...c, ...d].sort()).toEqual(['s1', 's2']);
    expect(await first.host.hidden([])).toEqual(new Set());
  });

  it('catches up on due rows in a new process', async () => {
    const file = path.join(temp(), 'po.sqlite');
    const time = clock();
    const before = await db(file);
    await (await removal(before, { now: time.now })).host.mark('s1');
    await before.close();
    handles.splice(handles.indexOf(before), 1);
    time.advance(8 * DAY);
    const after = await removal(await db(file), { now: time.now });
    expect(await after.host.sweep()).toEqual(['s1']);
  });

  it('sweeps at start and stops its timer', async () => {
    vi.useFakeTimers();
    try {
      const time = clock();
      const { host, purge } = await removal(await db(), { now: time.now, intervalMs: 1000 });
      await host.mark('s1');
      time.advance(SESSION_REMOVAL_RETENTION_MS);
      host.start();
      await vi.waitFor(() => expect(purge).toHaveBeenCalledTimes(1));
      await host.mark('s2');
      time.advance(SESSION_REMOVAL_RETENTION_MS);
      await host.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(purge).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('purgeSession', () => {
  function plant(poHome: string) {
    const agentDir = path.join(poHome, 'agent');
    const write = (file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
    };
    for (const id of ['s1', 's2']) {
      write(path.join(poHome, 'session', 'delivery', `${id}.sqlite`));
      write(path.join(poHome, 'session', 'delivery', `${id}.sqlite-wal`));
      write(path.join(agentDir, 'po-task', `${id}.json`));
    }
    const outside = path.join(poHome, 'outside');
    write(path.join(outside, 'keep.txt'));
    fs.symlinkSync(outside, path.join(agentDir, 'po-task', 's1'));
    return { agentDir, outside };
  }

  it('reads the folders before deleting the database, then removes only its own entries', async () => {
    const poHome = temp();
    const { agentDir, outside } = plant(poHome);
    const remove = vi.fn(async () => {
      order.push('remove');
      return 'removed' as const;
    });
    const platform = { path, sessions: { list: async () => [{ sessionId: 's1', updatedAt: 0 }], remove } } as never;
    const outcome = await purgeSession({
      platform,
      sessionId: 's1',
      environment: {},
      defaultAgentDirectory: agentDir,
      home: { poHome, agentDir },
    });
    expect(outcome).toBe('removed');
    expect(order).toEqual(['read', 'remove', 'outputs:recorded']);
    expect(fs.readdirSync(path.join(poHome, 'session', 'delivery')).sort()).toEqual(['s2.sqlite', 's2.sqlite-wal']);
    expect(fs.readdirSync(path.join(agentDir, 'po-task'))).toEqual(['s2.json']);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('x');
  });

  it('touches nothing else while the session is busy', async () => {
    const poHome = temp();
    const { agentDir } = plant(poHome);
    const platform = {
      path,
      sessions: { list: async () => [{ sessionId: 's1', updatedAt: 0 }], remove: async () => 'busy' as const },
    } as never;
    expect(
      await purgeSession({
        platform,
        sessionId: 's1',
        environment: {},
        defaultAgentDirectory: agentDir,
        home: { poHome, agentDir },
      }),
    ).toBe('busy');
    expect(order).toEqual(['read']);
    expect(fs.existsSync(path.join(poHome, 'session', 'delivery', 's1.sqlite'))).toBe(true);
  });

  it('finishes a partial purge whose database is already gone', async () => {
    const poHome = temp();
    const { agentDir } = plant(poHome);
    const platform = { path, sessions: { list: async () => [], remove: async () => 'removed' as const } } as never;
    expect(
      await purgeSession({
        platform,
        sessionId: 's1',
        environment: {},
        defaultAgentDirectory: agentDir,
        home: { poHome, agentDir },
      }),
    ).toBe('removed');
    expect(order).toEqual(['outputs:none']);
    expect(fs.existsSync(path.join(poHome, 'session', 'delivery', 's1.sqlite'))).toBe(false);
  });
});
