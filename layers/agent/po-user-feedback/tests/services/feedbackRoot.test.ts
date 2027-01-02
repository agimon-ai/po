import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFeedbackRoot } from '../../src/services/feedbackRoot';
import { createFeedbackSession } from '../../src/services/feedbackSession';
import { createFeedbackStore } from '../../src/services/feedbackStore';
import type { FeedbackStore } from '../../src/services/feedbackStore/type';
import { database } from './feedbackDatabase';

const params = {
  questions: [
    {
      question: 'Proceed?',
      header: 'Next',
      options: [
        { label: 'Yes', description: 'Go' },
        { label: 'No', description: 'Stop' },
      ],
    },
  ],
};
const answers = [{ questionIndex: 0, kind: 'option', answer: 'Yes' }];
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});
async function setup(
  options: {
    sessions?: Parameters<typeof createFeedbackRoot>[0]['sessions'];
    now?: () => number;
    store?: FeedbackStore;
    onIntervention?: Parameters<typeof createFeedbackRoot>[0]['onIntervention'];
  } = {},
) {
  const store = options.store ?? (await createFeedbackStore({ database: await database(), now: options.now }));
  if (!options.store) cleanups.push(() => store.close());
  const onError = vi.fn();
  const root = await createFeedbackRoot({ store, onError, ...options });
  cleanups.push(() => root.dispose());
  return { root, store, onError };
}
async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe('feedback root and session delivery', () => {
  it('counts only a saved owner decision as an intervention', async () => {
    const onIntervention = vi.fn();
    const { root } = await setup({ onIntervention });
    const ids: string[] = [];
    for (const call of ['a', 'b', 'c', 'd']) ids.push((await root.ask('s', call, params)).id);
    const [answered, declined, guest, dismissed] = ids as [string, string, string, string];
    expect(onIntervention).not.toHaveBeenCalled();
    await root.answer('s', answered, 1, answers, true);
    await expect(root.answer('s', answered, 1, answers, true)).rejects.toThrow();
    await root.decline('s', declined, 1, true);
    await root.answer('s', guest, 1, answers, false);
    await root.dismiss('s', dismissed, 1);
    expect(onIntervention.mock.calls).toEqual([
      ['clarify', answered],
      ['clarify', declined],
    ]);
  });
  it('acknowledges a bound outcome only after admission', async () => {
    const { root, store, onError } = await setup();
    let accept!: () => void;
    const complete = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    );
    const session = createFeedbackSession({
      root,
      sessionId: 's',
      session: { bindCompletion: () => complete },
      notify: async () => undefined,
      onError,
    });
    session.start();
    cleanups.push(() => session.dispose());
    const receipt = await session.ask('tool', params);
    await root.answer('s', receipt.id, 1, answers);
    await flush();
    expect(complete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: 'feedback-outcome' }),
      `feedback:${receipt.id}:answered`,
    );
    expect((await store.get(receipt.id))?.deliveredAt).toBeUndefined();
    accept();
    await flush();
    expect((await store.get(receipt.id))?.deliveredAt).toBeDefined();
  });

  it('returns a saved receipt before an answer and delivers only through the session callback', async () => {
    const { root, store, onError } = await setup();
    const admitMessage = vi.fn(async () => undefined);
    const offline = new Error('offline');
    const notify = vi.fn(async () => {
      throw offline;
    });
    const session = createFeedbackSession({ root, sessionId: 's', session: { admitMessage }, notify, onError });
    session.start();
    cleanups.push(() => session.dispose());
    const receipt = await session.ask('tool', params);
    expect(receipt.expiresAt).toBeGreaterThan(Date.now());
    expect(admitMessage).not.toHaveBeenCalled();
    await root.answer('s', receipt.id, 1, answers);
    await flush();
    expect(onError).toHaveBeenCalledExactlyOnceWith(offline);
    expect(admitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'feedback-outcome',
        text: expect.stringContaining('User has answered your questions:'),
      }),
      'steer',
      `feedback:${receipt.id}:answered`,
    );
    expect((await store.get(receipt.id))?.deliveredAt).toBeDefined();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'User Feedback has a question for you.',
        attention: true,
        ref: { kind: 'feedback', id: receipt.id },
      }),
    );
  });

  it('marks an outcome delivered only after the session admits the message', async () => {
    const { root, store, onError } = await setup();
    let admit: () => void = () => undefined;
    const admitMessage = vi.fn(() => new Promise<void>((resolve) => (admit = resolve)));
    const session = createFeedbackSession({
      root,
      sessionId: 's',
      session: { admitMessage },
      notify: vi.fn(),
      onError,
    });
    session.start();
    cleanups.push(() => session.dispose());
    const receipt = await session.ask('tool', params);
    await root.answer('s', receipt.id, 1, answers);
    await vi.waitFor(() => expect(admitMessage).toHaveBeenCalledTimes(1));
    expect((await store.get(receipt.id))?.deliveredAt).toBeUndefined();
    admit();
    await vi.waitFor(async () => expect((await store.get(receipt.id))?.deliveredAt).toBeDefined());
  });

  it('expires at startup before the first snapshot, without revival', async () => {
    let now = 0;
    const store = await createFeedbackStore({ database: await database(), now: () => now });
    cleanups.push(() => store.close());
    const record = await store.insert('s', 'tool', params);
    now = record.expiresAt;
    const revive = vi.fn();
    const { root } = await setup({
      store,
      now: () => now,
      sessions: { isLive: () => false, dormant: () => [{ sessionId: 's' }], revive } as never,
    });
    expect(await root.cards()).toEqual([]);
    const deliver = vi.fn(async () => undefined);
    root.attach('s', deliver);
    await flush();
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'expired' }),
      expect.stringContaining('expired without an answer'),
      expect.objectContaining({ requestId: expect.stringMatching(/^feedback:.*:expired$/) }),
    );
    expect(revive).not.toHaveBeenCalled();
  });

  it('resets the nearest timer after withdraw and clears it on shutdown', async () => {
    vi.useFakeTimers();
    const { root } = await setup();
    const first = await root.ask('s', 't', { ...params, expiresInMinutes: 1 });
    const second = await root.ask('s', 't2', { ...params, expiresInMinutes: 2 });
    expect(vi.getTimerCount()).toBe(1);
    await root.withdraw('s', first.id);
    const deliver = vi.fn(async () => undefined);
    root.attach('s', deliver);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: second.id, state: 'expired' }),
      expect.any(String),
      expect.anything(),
    );
    await root.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers FIFO on the same binding without polling or replaying a committed admission', async () => {
    const { root, store, onError } = await setup();
    const first = await root.ask('s', 'a', params);
    const second = await root.ask('s', 'b', params);
    await root.decline('s', first.id, 1);
    await root.answer('s', second.id, 1, answers);
    let ready = () => {};
    const unsubscribe = vi.fn();
    const admitMessage = vi.fn().mockRejectedValueOnce(new Error('not ready')).mockResolvedValue(undefined);
    const session = createFeedbackSession({
      root,
      sessionId: 's',
      onError,
      session: {
        admitMessage,
        onAdmissionReady(listener) {
          ready = listener;
          return unsubscribe;
        },
      },
    });
    session.start();
    await flush();
    expect(admitMessage).not.toHaveBeenCalled();
    ready();
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(admitMessage).toHaveBeenCalledTimes(1);
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const mark = store.delivered.bind(store);
    vi.spyOn(store, 'delivered')
      .mockRejectedValueOnce(new Error('busy'))
      .mockImplementation(async (id) => {
        await mark(id);
        if (id === second.id) resolve();
      });
    ready();
    ready();
    await promise;
    expect(admitMessage.mock.calls.map((call) => call[2])).toEqual([
      `feedback:${first.id}:declined`,
      `feedback:${first.id}:declined`,
      `feedback:${second.id}:answered`,
    ]);
    expect(await store.owed('s')).toEqual([]);
    session.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('wakes owed decisions after directory discovery once and unsubscribes on shutdown', async () => {
    const { root, store } = await setup();
    const { id } = await root.ask('s', 't', params);
    await root.decline('s', id, 1);
    await root.dispose();
    let available = (_id: string) => {};
    const unsubscribe = vi.fn();
    const revive = vi.fn(async () => 'paused' as const);
    let dormant: { sessionId: string }[] = [];
    const owed = vi.spyOn(store, 'owed');
    const { root: restarted } = await setup({
      store,
      sessions: {
        isLive: () => false,
        dormant: () => dormant,
        revive,
        onSessionAvailable(listener: typeof available) {
          available = listener;
          return unsubscribe;
        },
      } as never,
    });
    expect(revive).not.toHaveBeenCalled();
    dormant = [{ sessionId: 's' }];
    available('s');
    available('s');
    await flush();
    expect(revive).toHaveBeenCalledExactlyOnceWith('s', { automatic: true });
    expect(owed).toHaveBeenCalledOnce();
    expect(await store.owed('s')).toHaveLength(1);
    await restarted.dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('ignores retired readiness listeners, including while the replacement is still waiting', async () => {
    const { root } = await setup();
    const { id } = await root.ask('s', 'call', params);
    await root.decline('s', id, 1);
    let retired = () => {};
    let ready = () => {};
    const unsubscribe = vi.fn();
    const old = vi.fn(async () => undefined);
    const current = vi.fn(async () => undefined);
    const detach = root.attach('s', old, (listener) => {
      retired = listener;
      return unsubscribe;
    });
    root.attach('s', current, (listener) => {
      ready = listener;
      return () => {};
    });
    detach();
    retired();
    await flush();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(old).not.toHaveBeenCalled();
    expect(current).not.toHaveBeenCalled();
    ready();
    await flush();
    expect(current).toHaveBeenCalledOnce();
  });

  it('does not wait for automatic revival of an already discovered decision on restart', async () => {
    const { root, store } = await setup();
    const { id } = await root.ask('s', 'call', params);
    await root.answer('s', id, 1, answers);
    await root.dispose();
    let finish = () => {};
    const revive = vi.fn(
      () =>
        new Promise<void>((done) => {
          finish = done;
        }),
    );
    const { root: restarted } = await setup({
      store,
      sessions: {
        isLive: () => false,
        dormant: () => [{ sessionId: 's' }],
        revive,
      } as never,
    });
    await flush();
    expect(revive).toHaveBeenCalledExactlyOnceWith('s', { automatic: true });
    await restarted.dispose();
    finish();
    expect(await store.owed('s')).toHaveLength(1);
  });

  it('keeps failed delivery owed and retries on the next attach with the same key', async () => {
    const { root, store, onError } = await setup();
    const receipt = await root.ask('s', 't', params);
    const failed = vi.fn(async () => {
      throw new Error('admission failed');
    });
    root.attach('s', failed);
    await root.decline('s', receipt.id, 1);
    await flush();
    await flush();
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    await root.cards();
    await flush();
    // Two immediate retries with the same requestId before the delivery is left owed.
    expect(failed).toHaveBeenCalledTimes(3);
    expect((await store.get(receipt.id))?.deliveredAt).toBeUndefined();
    const deliver = vi.fn(async () => undefined);
    root.attach('s', deliver);
    await flush();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await store.get(receipt.id))?.deliveredAt).toBeDefined();
  });

  it('delivers an owed outcome after root restart', async () => {
    const { root, store } = await setup();
    const receipt = await root.ask('s', 't', params);
    await root.decline('s', receipt.id, 1);
    await root.dispose();
    const restarted = await createFeedbackRoot({ store, onError: vi.fn() });
    cleanups.push(() => restarted.dispose());
    const deliver = vi.fn(async () => undefined);
    restarted.attach('s', deliver);
    await flush();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent delivery triggers and an old detach cannot remove a replacement', async () => {
    const { root } = await setup();
    const a = await root.ask('s', 'a', params);
    const b = await root.ask('s', 'b', params);
    let active = 0;
    let max = 0;
    const deliver = vi.fn(async () => {
      active++;
      max = Math.max(max, active);
      await flush();
      active--;
    });
    const oldDetach = root.attach('s', async () => undefined);
    root.attach('s', deliver);
    oldDetach();
    await Promise.all([root.answer('s', a.id, 1, answers), root.decline('s', b.id, 1)]);
    await flush();
    await flush();
    await flush();
    expect(max).toBe(1);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each(['answer', 'decline'] as const)(
    'revives a dormant session for %s and keeps paused outcomes owed',
    async (action) => {
      const revive = vi.fn(async () => 'paused' as const);
      const { root, store } = await setup({
        sessions: { isLive: () => false, dormant: () => [{ sessionId: 's' }], revive } as never,
      });
      const receipt = await root.ask('s', 't', params);
      if (action === 'answer') await root.answer('s', receipt.id, 1, answers);
      else await root.decline('s', receipt.id, 1);
      expect(revive).toHaveBeenCalledWith('s', { automatic: true });
      expect((await store.get(receipt.id))?.deliveredAt).toBeUndefined();
    },
  );

  it('dismisses without revival and refuses stale, foreign or expired decisions', async () => {
    let now = 0;
    const revive = vi.fn();
    const { root, store } = await setup({
      now: () => now,
      sessions: { isLive: () => false, dormant: () => [{ sessionId: 's' }], revive } as never,
    });
    const { id } = await root.ask('s', 't', params);
    await expect(root.dismiss('other', id, 1)).rejects.toThrow();
    await expect(root.dismiss('s', id, 2)).rejects.toThrow();
    await root.dismiss('s', id, 1);
    expect(await store.get(id)).toMatchObject({ state: 'withdrawn', revision: 2, deliveredAt: now });
    const expired = await root.ask('s', 'expired', params);
    now = expired.expiresAt;
    await expect(root.dismiss('s', expired.id, 1)).rejects.toThrow();
    expect(revive).not.toHaveBeenCalled();
  });

  it('never revives for expiry or snapshots, and rejects foreign ids', async () => {
    let now = 0;
    const revive = vi.fn();
    const { root } = await setup({
      now: () => now,
      sessions: { isLive: () => false, dormant: () => [{ sessionId: 's' }], revive } as never,
    });
    const receipt = await root.ask('s', 't', params);
    await expect(root.answer('other', receipt.id, 1, answers)).rejects.toThrow('not one of this session');
    now = receipt.expiresAt;
    expect(await root.cards()).toEqual([]);
    expect(revive).not.toHaveBeenCalled();
  });

  it('does not present an expired idle-check card as permission to continue', async () => {
    let now = 0;
    const { root } = await setup({ now: () => now });
    const deliver = vi.fn(async () => undefined);
    root.attach('s', deliver);
    const receipt = await root.ask('s', 'idle-msg1', { ...params, expiresInMinutes: 1440 });
    expect(receipt.expiresAt).toBe(24 * 60 * 60 * 1000);
    now = receipt.expiresAt;
    expect(await root.cards('s')).toEqual([]);
    await vi.waitFor(() =>
      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({ id: receipt.id, state: 'expired' }),
        expect.stringMatching(/This is not approval[^]*Questions: "Proceed\?"[^]*your message msg1/),
        expect.anything(),
      ),
    );
  });
  it('withdraws silently and retains a saved question after the caller aborts', async () => {
    const { root, store } = await setup();
    const session = createFeedbackSession({ root, sessionId: 's', session: {}, onError: vi.fn() });
    const controller = new AbortController();
    const receipt = await session.ask('t', params, controller.signal);
    controller.abort();
    expect((await store.get(receipt.id))?.state).toBe('pending');
    const deliver = vi.fn(async () => undefined);
    root.attach('s', deliver);
    await session.withdraw(receipt.id);
    await flush();
    expect(deliver).not.toHaveBeenCalled();
    expect((await store.get(receipt.id))?.deliveredAt).toBeDefined();
  });

  it('replaces a pending idle card in one change, with no empty snapshot and no outcome', async () => {
    const { root } = await setup();
    const deliver = vi.fn(async () => undefined);
    root.attach('s', deliver);
    const idle = (await root.saveIdle!('s', 'idle-msg1', params))!;
    const snapshots: string[][] = [];
    root.onChanged((sessionId) => {
      void root.cards(sessionId).then((cards) => snapshots.push(cards.map((card) => card.id)));
    });
    const explicit = await root.ask('s', 'tool', params);
    await flush();
    expect(snapshots).toEqual([[explicit.id]]);
    expect((await root.cards('s')).map((card) => card.id)).toEqual([explicit.id]);
    expect(idle.id).not.toBe(explicit.id);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('names who asks: the assistant and its position, awake or asleep, or the session title', async () => {
    const { root } = await setup({
      sessions: {
        isLive: () => true,
        scopes: () => [
          { sessionId: 'awake', name: 'Pipeline review', assistantLabel: 'Mira · Director of Sales' },
          { sessionId: 'plain', name: 'release' },
        ],
        dormant: () => [{ sessionId: 'asleep', name: 'Budget', assistantLabel: 'Noor · Finance' }],
      } as never,
    });
    for (const sessionId of ['awake', 'plain', 'asleep']) await root.ask(sessionId, 'tool', params);
    const names = (await root.cards()).map(({ sessionId, sessionName }) => [sessionId, sessionName]);
    expect(Object.fromEntries(names)).toEqual({
      awake: 'Mira · Director of Sales',
      plain: 'release',
      asleep: 'Noor · Finance',
    });
  });

  it('saves an idle card only while nothing is pending and refuses after dispose', async () => {
    const { root } = await setup();
    const explicit = await root.ask('s', 'tool', params);
    expect(await root.saveIdle!('s', 'idle-a', params)).toBeUndefined();
    await root.withdraw('s', explicit.id);
    const idle = await root.saveIdle!('s', 'idle-b', params);
    expect(await root.cards('s')).toMatchObject([{ id: idle!.id }]);
    expect(await root.saveIdle!('s', 'idle-c', params)).toBeUndefined();
    await root.dispose();
    await expect(root.saveIdle!('s', 'idle-d', params)).rejects.toThrow('closed');
  });
});

it('serializes across reattachment and joins admitted work before closing', async () => {
  const { root, store } = await setup();
  const first = await root.ask('s', 't', params);
  const second = await root.ask('s', 't2', params);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const start = vi.fn();
  const detach = root.attach('s', async () => {
    start();
    await pending;
  });
  await root.decline('s', first.id, 1);
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  const next = vi.fn(async () => undefined);
  root.attach('s', next);
  detach();
  await root.decline('s', second.id, 1);
  await flush();
  expect(next).not.toHaveBeenCalled();
  const closing = root.dispose();
  release();
  await closing;
  expect((await store.get(first.id))?.deliveredAt).toBeDefined();
  expect((await store.get(second.id))?.deliveredAt).toBeUndefined();
  expect(next).not.toHaveBeenCalled();
});

it.each([
  ['tool', 'tool-candidate'],
  ['idle-anchor', 'idle'],
  ['codemode-generated', 'unanchored'],
])('projects %s safely in both pending views', async (call, origin) => {
  const { root } = await setup();
  const { id } = await root.ask('s', call, params);
  for (const cards of [await root.cards(), await root.cards('s')]) {
    expect(cards[0]).toMatchObject({ id, origin });
    expect(cards[0]?.toolCallId).toBe(origin === 'tool-candidate' ? call : undefined);
  }
});
