import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it, onTestFinished, vi } from 'vitest';

import { createCalendarQueueWorker as createEdgeWorker } from '../../../src/exports/edge';
import { calendarSessionHook, createCalendarStore } from '../../../src/services/calendarStore';
import { prefix, calendarNamespace, eventInput, fixtureStore } from './calendarTestSupport';

it('creates fresh indexed tables and never adopts colliding unversioned tables', async () => {
  const db = await createTestPoDb();
  onTestFinished(() => db.close());
  await db.connection.exec(`CREATE TABLE ${prefix}_events (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
  await expect(calendarNamespace(db)).rejects.toThrow();
  expect(
    await db.connection.get('SELECT name FROM sqlite_schema WHERE name=?', `${prefix}_queue_sequence`),
  ).toBeUndefined();
});
it.each(['sqlite', 'postgres'])(
  'attaches, claims once, rolls back, rebinds and replays purges on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : ':memory:');
    onTestFinished(() => db.close());
    const timestamp = 1_800_000_000_000;
    const now = () => timestamp;
    const namespace = await calendarNamespace(db);
    const options = { database: namespace.connection, hostId: 'here', now };
    const store = await createCalendarStore(options);
    const draft = eventInput({ owner: { level: 'session', workspaceId: 'w', sessionId: 's' } });
    await expect(
      store.create(draft, 'rollback', async () => {
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await store.get('rollback')).toBeUndefined();
    const event = await store.create(draft, 'event');
    expect(await store.dueIds(timestamp)).toEqual([event.id]);
    expect(await store.nextDeadline()).toBe(timestamp);
    expect(await store.nextOutboxRetry()).toBeUndefined();
    expect(await store.outbox()).toEqual([]);
    const claims = await Promise.all([store.claim(event.id, timestamp), store.claim(event.id, timestamp)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const occurrence = claims.find(Boolean)!.occurrence;
    expect(await store.queued()).toHaveLength(1);
    const seed = {
      title: 'test',
      recipient: { sessionId: 's', workspaceId: 'w' },
      occurrenceId: occurrence.id,
      eventId: event.id,
    };
    await store.openNotice(seed);
    await store.openNotice(seed);
    expect(await store.notices(['running'])).toHaveLength(1);
    await store.close();
    await db.notifySessionRemoved('s');
    const reattached = await calendarNamespace(db);
    const remove = await reattached.onSessionRemoved(calendarSessionHook(() => 'here', now));
    const reopened = await createCalendarStore(options);
    expect(await reopened.get(event.id)).toMatchObject({ status: 'cancelled', revision: 2 });
    expect(await reopened.getOccurrence(occurrence.id)).toMatchObject({ state: 'skipped' });
    await db.notifySessionRemoved('s');
    expect(await reopened.get(event.id)).toMatchObject({ revision: 2 });
    await reopened.deleteCancelled({ ...event, revision: 2 });
    expect(await reopened.list()).toEqual([]);
    remove();
    await reopened.close();
  },
  30000,
);

it('bootstraps only worker tables on an isolated DO and leaves ownership to its caller', async () => {
  const db = await createTestPoDb();
  onTestFinished(() => db.close());
  const options = { database: db.database, call: vi.fn(), execute: vi.fn(), ready: vi.fn(), onError: vi.fn() };
  for (let i = 0; i < 2; i++) (await createEdgeWorker(options)).close();
  expect(
    await db.connection.get("SELECT name FROM sqlite_schema WHERE name='calendar_worker_inbox_actionable'"),
  ).toEqual({ name: 'calendar_worker_inbox_actionable' });
  expect(await db.connection.all("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")).toEqual(
    ['calendar_notices', 'calendar_worker_inbox', 'calendar_worker_receives'].map((name) => ({ name })),
  );
});

it('backfills pending jobs in cursor pages and never maintains more than 200 per pass', async () => {
  const { store, native, now, poDb } = await fixtureStore();
  onTestFinished(() => poDb.close());
  const principal = { issuer: 'issuer', subject: 'private' };
  const owner = { level: 'global' as const, principal };
  const lane = { securityScope: 'private', setupDigest: 'setup' };
  const event = await store.create(
    eventInput({ owner, centralJob: { origin: { hostId: 'origin', owner }, lane, pendingExpiryMs: 60000 } }),
  );
  const claim = (await store.claim(event.id, now()))!;
  const insert = native.prepare(
    `INSERT INTO ${prefix}_occurrences(id,event_id,revision,due_at,data) VALUES (?,?,?,?,?)`,
  );
  for (let i = 1; i <= 200; i++) {
    const occurrence = {
      ...claim.occurrence,
      id: String(i),
      dueAt: now() + i,
      centralJob: { ...claim.occurrence.centralJob!, sequence: i + 1 },
    };
    insert.run(occurrence.id, event.id, event.revision, occurrence.dueAt, JSON.stringify(occurrence));
  }
  await store.close();
  native.exec(
    `DELETE FROM ${prefix}_index_state; DELETE FROM ${prefix}_pending_jobs; DELETE FROM ${prefix}_actionable_deadlines; DELETE FROM ${prefix}_event_lanes`,
  );
  const namespace = await calendarNamespace(poDb);
  const reopened = await createCalendarStore({ database: namespace.connection, now });
  const pending = () => native.prepare(`SELECT count(*) AS n FROM ${prefix}_pending_jobs`).get();
  expect(pending()).toEqual({ n: 201 });
  expect(await reopened.nextQueueDeadline!()).toBe(now() + 60000);
  await reopened.maintainQueue!(now() + 60000);
  expect(pending()).toEqual({ n: 1 });
  await reopened.maintainQueue!(now() + 60000);
  expect(pending()).toEqual({ n: 0 });
  expect(await reopened.nextQueueDeadline!()).toBeUndefined();
  await reopened.close();
});
