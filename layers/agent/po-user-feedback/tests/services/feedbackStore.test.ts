import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
import { FEEDBACK_DB_OWNER, FEEDBACK_RETENTION_MS } from '../../src/constants/feedback';
const [feedback] = bundles;
import { createFeedbackStore } from '../../src/services/feedbackStore';
import type { FeedbackStore } from '../../src/services/feedbackStore/type';
import { database } from './feedbackDatabase';

const questions = [
  {
    question: 'Where?',
    header: 'Place',
    options: [
      { label: 'Here', description: 'Here' },
      { label: 'There', description: 'There' },
    ],
  },
];
const answers = [{ questionIndex: 0, kind: 'option', answer: 'Here' }];
const stores: FeedbackStore[] = [];
async function open(now: () => number = () => 100, file?: string) {
  const store = await createFeedbackStore({ database: await database(file), now });
  stores.push(store);
  return store;
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

describe('durable feedback SQLite store', () => {
  it('reopens pending questions and clamps deadlines with a default', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'feedback-'));
    try {
      const file = join(folder, 'feedback.sqlite');
      const store = await open(() => 100, file);
      const first = await store.insert('s', 'tool', { questions });
      expect(first.expiresAt).toBe(600100);
      expect((await store.insert('s', 'min', { questions, expiresInMinutes: -10 })).expiresAt).toBe(60100);
      expect((await store.insert('s', 'max', { questions, expiresInMinutes: 9999 })).expiresAt).toBe(86400100);
      await expect(store.insert('s', 'nan', { questions, expiresInMinutes: NaN })).rejects.toThrow();
      await expect(store.insert('s', 'infinity', { questions, expiresInMinutes: Infinity })).rejects.toThrow();
      await store.close();
      stores.splice(stores.indexOf(store), 1);
      expect(await (await open(() => 100, file)).get(first.id)).toEqual(first);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it.each(['answered', 'declined', 'withdrawn'] as const)(
    'fences %s by owner, revision, state and deadline',
    async (state) => {
      const store = await open();
      const record = await store.insert('s', 't', { questions });
      expect(await store.transition('other', record.id, state, 1, answers)).toBeUndefined();
      expect(await store.transition('s', record.id, state, 2, answers)).toBeUndefined();
      const changed = await store.transition('s', record.id, state, 1, answers);
      expect(changed).toMatchObject({ state, revision: 2, finishedAt: 100 });
      expect(changed?.deliveredAt).toBe(state === 'withdrawn' ? 100 : undefined);
      expect(await store.transition('s', record.id, state, 1, answers)).toBeUndefined();
    },
  );

  it('allows exactly one winner among concurrent decisions and withdraw', async () => {
    const store = await open();
    const record = await store.insert('s', 't', { questions });
    const results = await Promise.all([
      store.transition('s', record.id, 'answered', 1, answers),
      store.transition('s', record.id, 'declined', 1),
      store.transition('s', record.id, 'withdrawn', 1),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('expires inside reads and writes without a timer, expiry wins at the exact deadline', async () => {
    let now = 100;
    const store = await open(() => now);
    const record = await store.insert('s', 't', { questions });
    now = record.expiresAt;
    expect(await store.transition('s', record.id, 'withdrawn', 1)).toBeUndefined();
    expect(await store.get(record.id)).toMatchObject({ state: 'expired', revision: 2, finishedAt: now });
    const second = await store.insert('s', 't2', { questions });
    now = second.expiresAt;
    expect((await store.list()).find((row) => row.id === second.id)?.state).toBe('expired');
  });

  it('requires a valid nonempty answer for every question and rebuilds trusted text', async () => {
    const store = await open();
    const record = await store.insert('s', 't', { questions: [...questions, { ...questions[0]!, question: 'When?' }] });
    await expect(store.transition('s', record.id, 'answered', 1, answers)).rejects.toThrow('Answer every question');
    const single = await store.insert('s', 't2', { questions });
    for (const bad of [
      [],
      [{ questionIndex: 0, kind: 'option', answer: 'Unknown' }],
      [{ questionIndex: 0, kind: 'multi', selected: [] }],
      [{ questionIndex: 0, kind: 'custom', answer: '  ' }],
    ])
      await expect(store.transition('s', single.id, 'answered', 1, bad)).rejects.toThrow();
    const saved = await store.transition('s', single.id, 'answered', 1, [
      { ...answers[0], question: 'Injected', preview: 'Injected' },
    ]);
    expect(saved?.result?.[0]).toMatchObject({ question: 'Where?', answer: 'Here' });
    expect(saved?.result?.[0]?.preview).toBeUndefined();
  });

  it('cleans only delivered terminal records older than seven days and fences delivery', async () => {
    let now = 100;
    const store = await open(() => now);
    const a = await store.insert('s', 'a', { questions });
    const b = await store.insert('s', 'b', { questions });
    await store.delivered(a.id);
    expect((await store.get(a.id))?.deliveredAt).toBeUndefined();
    await store.transition('s', a.id, 'declined', 1);
    await store.delivered(a.id);
    await store.delivered(a.id);
    expect((await store.get(a.id))?.revision).toBe(3);
    now += FEEDBACK_RETENTION_MS + 1;
    await store.cleanup();
    expect(await store.get(a.id)).toBeUndefined();
    expect(await store.get(b.id)).toMatchObject({ state: 'expired' });
  });
});

it('requires revision for decisions, accepts multi/custom answers, and commits expiry even on invalid input', async () => {
  let now = 0;
  const store = await open(() => now);
  const expired = await store.insert('s', 'old', { questions });
  const record = await store.insert('s', 'multi', {
    questions: [{ ...questions[0]!, multiSelect: true }],
    expiresInMinutes: 20,
  });
  expect(await store.transition('s', record.id, 'declined')).toBeUndefined();
  now = expired.expiresAt;
  await expect(store.transition('s', record.id, 'answered', 1, [])).rejects.toThrow();
  expect((await store.get(expired.id))?.state).toBe('expired');
  expect(
    await store.transition('s', record.id, 'answered', 1, [
      { questionIndex: 0, kind: 'multi', selected: ['Here', 'There'] },
    ]),
  ).toMatchObject({ state: 'answered' });
  const custom = await store.insert('s', 'custom', { questions });
  expect(
    await store.transition('s', custom.id, 'answered', 1, [{ questionIndex: 0, kind: 'custom', answer: 'Elsewhere' }]),
  ).toMatchObject({ state: 'answered' });
});

it('does not close a borrowed connection when startup expiration fails', async () => {
  const db = await database();
  const close = vi.spyOn(db, 'close');
  vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('expiration failed'));
  await expect(createFeedbackStore({ database: db })).rejects.toThrow('expiration failed');
  expect(close).not.toHaveBeenCalled();
});

describe('idle-card replacement and first-wins idle saves', () => {
  it('withdraws only older pending idle cards of the same session in the explicit insert', async () => {
    const store = await open();
    const idle = await store.insert('s', 'idle-a', { questions });
    const explicit = await store.insert('s', 'tool', { questions });
    const foreign = await store.insert('other', 'idle-b', { questions });
    const answered = await store.insert('s', 'idle-c', { questions });
    await store.transition('s', answered.id, 'answered', 1, answers);
    // An idle save itself never replaces anything.
    const laterIdle = await store.insert('s', 'idle-d', { questions });
    const next = await store.insert('s', 'tool-2', { questions }, { replaceIdle: true });
    expect(await store.get(idle.id)).toMatchObject({
      state: 'withdrawn',
      revision: 2,
      finishedAt: 100,
      deliveredAt: 100,
    });
    expect(await store.get(laterIdle.id)).toMatchObject({ state: 'withdrawn', deliveredAt: 100 });
    expect(await store.get(explicit.id)).toMatchObject({ state: 'pending', revision: 1 });
    expect(await store.get(foreign.id)).toMatchObject({ state: 'pending', revision: 1 });
    expect(await store.get(answered.id)).toMatchObject({ state: 'answered', revision: 2 });
    expect(await store.get(next.id)).toMatchObject({ state: 'pending', toolCallId: 'tool-2' });
  });

  it('keeps the idle card when the explicit insert is refused or rolls back', async () => {
    const db = await database();
    let fail = false;
    const transaction = db.transaction.bind(db);
    db.transaction = (work) =>
      transaction(async (tx) => {
        const result = await work(tx);
        if (fail) {
          fail = false;
          throw new Error('disk full');
        }
        return result;
      });
    const store = await createFeedbackStore({ database: db, now: () => 100 });
    stores.push(store);
    const idle = await store.insert('s', 'idle-a', { questions });
    await expect(store.insert('s', 'bad', { questions: [] }, { replaceIdle: true })).rejects.toThrow();
    fail = true;
    await expect(store.insert('s', 'tool', { questions }, { replaceIdle: true })).rejects.toThrow('disk full');
    expect(await store.list('s')).toEqual([idle]);
  });

  it('never overwrites an answer that committed before the replacement', async () => {
    const store = await open();
    const idle = await store.insert('s', 'idle-a', { questions });
    await Promise.all([
      store.transition('s', idle.id, 'answered', 1, answers),
      store.insert('s', 'tool', { questions }, { replaceIdle: true }),
    ]);
    expect(await store.get(idle.id)).toMatchObject({ state: 'answered', revision: 2 });
    expect((await store.get(idle.id))?.deliveredAt).toBeUndefined();
  });

  it('inserts an idle card only while the session has no pending card, across expiry and reopen', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'feedback-'));
    try {
      const file = join(folder, 'feedback.sqlite');
      let now = 100;
      const store = await open(() => now, file);
      const explicit = await store.insert('s', 'tool', { questions });
      await expect(store.insertIfNoPending('s', 'idle-bad', { questions: [] })).rejects.toThrow();
      expect(await store.insertIfNoPending('s', 'idle-a', { questions })).toBeUndefined();
      expect(await store.insertIfNoPending('other', 'idle-b', { questions })).toMatchObject({ sessionId: 'other' });
      now = explicit.expiresAt;
      const idle = await store.insertIfNoPending('s', 'idle-c', { questions, expiresInMinutes: 1440 });
      expect(idle).toMatchObject({ state: 'pending', toolCallId: 'idle-c' });
      await store.close();
      stores.splice(stores.indexOf(store), 1);
      const reopened = await open(() => now, file);
      expect(await reopened.insertIfNoPending('s', 'idle-d', { questions })).toBeUndefined();
      expect(await reopened.get(idle!.id)).toEqual(idle);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

it('reads the baseline in insertion order even with tied timestamps and deleted rows', async () => {
  const db = await createTestPoDb();
  try {
    const namespace = db.namespace(feedback.prefix, { ownerPackage: FEEDBACK_DB_OWNER });
    await namespace.migrate(feedback.migrations, models);
    for (const id of ['z', 'removed', 'a'])
      await db.connection.run(
        `INSERT INTO ${feedback.prefix}_records VALUES (NULL,?, 's', 'tool', ?, 'pending', 1, 100, 600100, NULL, NULL, NULL)`,
        id,
        JSON.stringify(questions),
      );
    await db.connection.run(`DELETE FROM ${feedback.prefix}_records WHERE id = 'removed'`);
    await namespace.migrate(feedback.migrations, models);
    const store = await createFeedbackStore({ database: scopedNamespace(namespace), now: () => 100 });
    const next = await store.insert('s', 'new', { questions });
    expect((await store.list()).map((row) => row.id)).toEqual(['z', 'a', next.id]);
  } finally {
    await db.close();
  }
});

it.each(['sqlite', 'postgres'])(
  'keeps transaction, expiration and delivery order on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'sqlite' ? ':memory:' : await openPgliteConnection());
    try {
      const namespace = db.namespace(feedback.prefix, { ownerPackage: FEEDBACK_DB_OWNER });
      await namespace.migrate(feedback.migrations, models);
      let clock = 1_800_000_000_000;
      const store = await createFeedbackStore({ database: scopedNamespace(namespace), now: () => clock });
      await store.insert('s', 'idle-a', { questions });
      expect(await store.withdrawIdle('s')).toBe(1);
      const first = await store.insert('s', 't1', { questions });
      expect(await store.insertIfNoPending('s', 'skip', { questions })).toBeUndefined();
      const second = await store.insert('s', 't2', { questions }, { replaceIdle: true });
      expect(await store.pending()).toEqual([first, second]);
      expect((await store.active())[0]).toMatchObject({ sessionId: 's', deadline: first.expiresAt });
      expect(await store.transition('s', second.id, 'answered', 1, answers)).toMatchObject({ state: 'answered' });
      clock = first.expiresAt;
      await expect(store.insert('s', 'invalid', { questions: [] })).rejects.toThrow();
      expect((await store.owed('s')).map((row) => row.state)).toEqual(['expired', 'answered']);
      await store.delivered(first.id);
      await store.close();
      await namespace.migrate(feedback.migrations, models);
      const reopened = await createFeedbackStore({ database: scopedNamespace(namespace), now: () => clock });
      expect((await reopened.owed('s')).map((row) => row.id)).toEqual([second.id]);
    } finally {
      await db.close();
    }
  },
  30_000,
);
