// The Durable Object platform's session storage in workerd: the primary session keeps its unprefixed tables, and
// child sessions (a parentSessionId) get isolated, durable storage of their own beside it. The fixture goes through
// the Worker's own edge build, then wrangler's test harness serves the output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-session-storage-'));
let server: TestHarness;

interface Reply<T> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  object: string,
  route: string,
  params: Record<string, string> = {},
): Promise<Reply<T>> {
  const query = new URLSearchParams({ object, ...params });
  const response = await server.fetch(`/${route}?${query.toString()}`);
  return { status: response.status, body: (await response.json()) as T };
}

const open = (object: string, params: Record<string, string>) => call<{ opened: true }>(object, 'open', params);
/** An open that must succeed; a refusal fails the test with the message the object gave. */
async function opened(object: string, params: Record<string, string>) {
  const reply = await open(object, params);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
}
const read = (object: string, id: string) =>
  call<{ identity: { id: string; parentSessionId: string }; name: string }>(object, 'read', { id });
const list = (object: string) => call<{ sessionId: string; updatedAt: number }[]>(object, 'list');
const tables = async (object: string) => (await call<string[]>(object, 'tables')).body;
const childTables = (names: string[]) => names.filter((name) => /^pc\d+_entries$/.test(name));

async function evict(object: string) {
  await server.getWorker().evictDurableObject('SessionStorageProbe', { name: object });
}

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/sessionStorage/entry.ts') },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-edge-session-storage',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PROBE', class_name: 'SessionStorageProbe' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['SessionStorageProbe'] }],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

it('resolves the virtual session attachment root in workerd', async () => {
  expect(await call('attachments', 'attachment-root')).toEqual({ status: 200, body: '/po-attachments/session' });
});

it('refuses attachment writes without an admitted object store in workerd', async () => {
  expect(await call('attachments', 'attachment-write')).toEqual({
    status: 404,
    body: { error: 'Session attachments are unsupported on this host.' },
  });
});

describe('session lifecycle in workerd', () => {
  it('recovers the same keyed custom entry across eviction without admitting an input', async () => {
    const params = { id: 'main', name: 'notice' };
    const first = await call('keyed', 'custom-once', params);
    expect(first).toEqual({ status: 200, body: { entryId: expect.any(String), copies: 1, inputs: 0 } });
    await evict('keyed');
    const retry = { ...params, existing: '1' };
    expect(await call('keyed', 'custom-once', retry)).toEqual(first);
    expect(await call('keyed', 'custom-once', { ...retry, name: 'different' })).toEqual({
      status: 404,
      body: { error: expect.stringContaining('conflict') },
    });
    expect(await call('keyed', 'custom-once', retry)).toEqual(first);
  });

  it('holds startup, rejects a competing open, releases readiness, and stops a non-cooperative gate', async () => {
    const pending = call<{ state: string; builds: number }>('lifecycle', 'lifecycle-start');
    await expect
      .poll(async () => (await call<{ state: string }>('lifecycle', 'lifecycle-state')).body.state)
      .toBe('waiting_plugin');
    const competing = await call('lifecycle', 'lifecycle-start');
    expect(competing.status).toBe(404);
    await call('lifecycle', 'lifecycle-release');
    expect((await pending).body).toEqual({ state: 'ready', builds: 1 });
    expect((await call('lifecycle', 'lifecycle-stop')).body).toEqual({ state: 'dormant' });

    const interrupted = call('lifecycle', 'lifecycle-start');
    await expect
      .poll(async () => (await call<{ state: string }>('lifecycle', 'lifecycle-state')).body.state)
      .toBe('waiting_plugin');
    expect((await call('lifecycle', 'lifecycle-stop')).body).toEqual({ state: 'dormant' });
    expect((await interrupted).status).toBe(404);
    await call('lifecycle', 'lifecycle-release');
    const settled = (await call<{ state: string; builds: number; calls: string[] }>('lifecycle', 'lifecycle-state'))
      .body;
    expect(settled).toMatchObject({ state: 'dormant', builds: 2 });
    // The hub read session metadata through the substituted Durable operations, never a raw handle.
    expect(settled.calls.length).toBeGreaterThan(0);
    expect(new Set(settled.calls)).toEqual(new Set(['readSessionMetadata']));
    await evict('lifecycle');
    expect((await call('lifecycle', 'lifecycle-state')).body).toEqual({ state: null, builds: 0, calls: [] });
  });
});

describe('primary session storage', () => {
  it('stays in the unprefixed tables, with no child storage until a child exists', async () => {
    await opened('primary-only', { id: 'main', name: 'Main' });
    expect((await read('primary-only', 'main')).body).toEqual({
      identity: expect.objectContaining({ id: 'main', parentSessionId: '' }),
      name: 'Main',
    });
    expect(childTables(await tables('primary-only'))).toEqual([]);
    expect((await list('primary-only')).body.map((session) => session.sessionId)).toEqual(['main']);
  });

  it('reads data stored before child sessions existed, and refuses a wrong existing id', async () => {
    await call('legacy', 'legacy-seed', { id: 'legacy-main', name: 'Old' });
    expect((await read('legacy', 'legacy-main')).body).toEqual({
      identity: expect.objectContaining({ id: 'legacy-main', parentSessionId: '' }),
      name: 'Old',
    });
    expect((await list('legacy')).body.map((session) => session.sessionId)).toEqual(['legacy-main']);
    await opened('legacy', { id: 'legacy-main', existing: '1' });
    const wrong = await open('legacy', { id: 'someone-else', existing: '1' });
    expect(wrong.status).toBe(404);
    expect(wrong.body).toEqual({ error: expect.stringContaining('does not match') });
    expect(childTables(await tables('legacy'))).toEqual([]);
    expect((await read('legacy', 'legacy-main')).body.identity.id).toBe('legacy-main');
  });
});

describe('child session storage', () => {
  it('gives two children isolated records and leaves the primary identity alone', async () => {
    await opened('family', { id: 'main', name: 'Main' });
    await opened('family', { id: 'child-a', parent: 'main', name: 'A' });
    await opened('family', { id: 'child-b', parent: 'main', name: 'B' });

    expect((await read('family', 'main')).body).toEqual({
      identity: expect.objectContaining({ id: 'main', parentSessionId: '' }),
      name: 'Main',
    });
    expect((await read('family', 'child-a')).body).toEqual({
      identity: expect.objectContaining({ id: 'child-a', parentSessionId: 'main' }),
      name: 'A',
    });
    expect((await read('family', 'child-b')).body).toEqual({
      identity: expect.objectContaining({ id: 'child-b', parentSessionId: 'main' }),
      name: 'B',
    });
    expect(childTables(await tables('family'))).toHaveLength(2);
  });

  it('lists the primary and every child', async () => {
    await opened('listing', { id: 'main' });
    await opened('listing', { id: 'one', parent: 'main' });
    await opened('listing', { id: 'two', parent: 'main' });
    const sessions = (await list('listing')).body;
    expect(sessions.map((session) => session.sessionId).sort()).toEqual(['main', 'one', 'two']);
    for (const session of sessions) expect(session.updatedAt).toBeGreaterThan(0);
  });

  it('keeps ids that differ only by a hyphen or an underscore apart', async () => {
    await opened('collide', { id: 'main' });
    await opened('collide', { id: 'a-b', parent: 'main', name: 'hyphen' });
    await opened('collide', { id: 'a_b', parent: 'main', name: 'underscore' });
    expect((await read('collide', 'a-b')).body.name).toBe('hyphen');
    expect((await read('collide', 'a_b')).body.name).toBe('underscore');
    expect(childTables(await tables('collide'))).toHaveLength(2);
  });

  it('reopens an existing child without allocating storage again, and refuses unknown ones', async () => {
    await opened('reopen', { id: 'main' });
    await opened('reopen', { id: 'child', parent: 'main', name: 'First' });
    await opened('reopen', { id: 'child', parent: 'main', existing: '1', name: 'Second' });
    expect((await read('reopen', 'child')).body).toEqual({
      identity: expect.objectContaining({ id: 'child', parentSessionId: 'main' }),
      name: 'Second',
    });
    expect(childTables(await tables('reopen'))).toHaveLength(1);

    const ghost = await open('reopen', { id: 'ghost', parent: 'main', existing: '1' });
    expect(ghost.status).toBe(404);
    expect(childTables(await tables('reopen'))).toHaveLength(1);
    expect((await read('reopen', 'main')).body.identity.id).toBe('main');
  });

  it('refuses a read of a session it never stored, and of another id than the primary holds', async () => {
    await opened('readonly', { id: 'main' });
    await opened('readonly', { id: 'child', parent: 'main' });
    for (const id of ['missing', 'mai', 'child2']) {
      const refused = await read('readonly', id);
      expect(refused.status, id).toBe(404);
      expect(refused.body).toEqual({ error: expect.stringContaining('not found') });
    }
  });
});

describe('durability across a Durable Object eviction', () => {
  it('serves the primary and every child again, and allocates new children their own storage', async () => {
    await opened('evicted', { id: 'main', name: 'Main' });
    await opened('evicted', { id: 'child-a', parent: 'main', name: 'A' });
    await opened('evicted', { id: 'child-b', parent: 'main', name: 'B' });
    await evict('evicted');

    expect((await list('evicted')).body.map((session) => session.sessionId).sort()).toEqual([
      'child-a',
      'child-b',
      'main',
    ]);
    expect((await read('evicted', 'main')).body.name).toBe('Main');
    expect((await read('evicted', 'child-a')).body).toEqual({
      identity: expect.objectContaining({ id: 'child-a', parentSessionId: 'main' }),
      name: 'A',
    });
    expect((await read('evicted', 'child-b')).body.name).toBe('B');

    await opened('evicted', { id: 'child-a', existing: '1', name: 'A2' });
    await opened('evicted', { id: 'child-c', parent: 'main', name: 'C' });
    await evict('evicted');

    expect((await read('evicted', 'child-a')).body.name).toBe('A2');
    expect((await read('evicted', 'child-b')).body.name).toBe('B');
    expect((await read('evicted', 'child-c')).body.name).toBe('C');
    expect((await read('evicted', 'main')).body.name).toBe('Main');
    expect(childTables(await tables('evicted'))).toHaveLength(3);
  });
});

describe('current session storage', () => {
  it('reopens primary and child tables independently after eviction', async () => {
    await opened('baseline', { id: 'main', name: 'Baseline main' });
    await opened('baseline', { id: 'child', parent: 'main', name: 'Baseline child' });
    await evict('baseline');

    expect((await list('baseline')).body.map((session) => session.sessionId).sort()).toEqual(['child', 'main']);
    expect((await read('baseline', 'main')).body).toEqual({
      identity: expect.objectContaining({ id: 'main', parentSessionId: '' }),
      name: 'Baseline main',
    });
    expect((await read('baseline', 'child')).body).toEqual({
      identity: expect.objectContaining({ id: 'child', parentSessionId: 'main' }),
      name: 'Baseline child',
    });
    await opened('baseline', { id: 'child', existing: '1', name: 'Reopened child' });
    expect((await read('baseline', 'child')).body.name).toBe('Reopened child');
    expect(childTables(await tables('baseline'))).toHaveLength(1);

    const store = await server.getWorker().getDurableObjectStorage('SessionStorageProbe', { name: 'baseline' });
    const records = [
      ['people_journal', "'event', 1, 'ada', 'private', 100, '{}'"],
      ['human_attachments', "'attachment', 'event', 'ada', 'blob', '{}'"],
      ['human_attachment_staging', "'stage', 'ada', 'upload', 200, '{}'"],
      ['assistant_participation', "1, 'pending-off', 3, '{}'"],
      ['access_epochs', "'ada', 4"],
    ] as const;
    for (const [table, values] of records) {
      expect(await store.exec(`SELECT * FROM ${table}`)).toEqual([]);
      await store.exec(`INSERT INTO pc1_${table} VALUES (${values})`);
    }
    await evict('baseline');
    expect((await read('baseline', 'main')).body.name).toBe('Baseline main');
    expect((await read('baseline', 'child')).body.name).toBe('Reopened child');
    for (const [table] of records) {
      expect(await store.exec(`SELECT * FROM ${table}`)).toEqual([]);
      expect(await store.exec(`SELECT * FROM pc1_${table}`)).toHaveLength(1);
    }
  });
});

it('reads many submissions in one Durable Object SQL statement, in order, with duplicates and misses', async () => {
  const reply = await call<{ requestIds: (string | null)[]; queries: number }>('bulk-a', 'submissions-bulk');
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expect(reply.body).toEqual({ requestIds: ['b', null, 'a', 'b'], queries: 1 });
});
