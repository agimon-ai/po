import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SINGLE } from '../../src/extensions/workspaces/sessions/(frontend)/_components/feedback.fixtures';
import {
  feedbackActivity,
  feedbackActivityChannel,
  startFeedbackRuntime,
  answerFeedback,
  dismissFeedback,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/feedbackActivityStore.native';
import {
  readFeedbackDraft,
  editFeedbackDraft,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/feedbackDrafts';
import { setCustom } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/questionnaireDraft';

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function host(prefix = '') {
  let reconnect = () => undefined as void;
  let cards = [{ ...SINGLE.card, sessionId: 'session-story' }];
  let resolveAnswer: (value: unknown) => void = () => undefined;
  const invoke = vi.fn(async (call: { method: string }) =>
    call.method === 'snapshot'
      ? { cards, nextOffset: null }
      : new Promise((resolve) => {
          resolveAnswer = resolve;
        }),
  );
  const runtime = {
    invokeServerMethod: invoke,
    onHubConnected: (cb: () => void) => {
      reconnect = cb;
      return vi.fn();
    },
    qualifySessionId: (id: string) => prefix + id,
    localSessionId: (id: string) => {
      if (!id.startsWith(prefix)) throw new Error('Wrong host');
      return id.slice(prefix.length);
    },
  };
  const stop = startFeedbackRuntime(runtime as never);
  return {
    runtime,
    invoke,
    stop,
    reconnect: () => reconnect(),
    remove: () => {
      cards = [];
    },
    reply: (ok: boolean) => resolveAnswer({ ok, message: 'Refused' }),
  };
}

describe('acknowledged feedback cards', () => {
  it('loads, polls every 5s, refreshes on reconnect, then stops', async () => {
    const h = host();
    try {
      await flush();
      expect(feedbackActivity.select(feedbackActivity.store.state, 'session-story').cards).toHaveLength(1);
      expect(h.invoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(h.invoke).toHaveBeenCalledTimes(2);
      h.reconnect();
      await flush();
      expect(h.invoke).toHaveBeenCalledTimes(3);
    } finally {
      h.stop();
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.invoke).toHaveBeenCalledTimes(3);
  });
  it.each(['answer', 'decline'] as const)('waits for an acknowledged %s; refusal retains the card', async (method) => {
    const h = host();
    try {
      await flush();
      const pending = answerFeedback('session-story', SINGLE.card.id, method, {
        revision: 1,
        ...(method === 'answer'
          ? {
              answers: [
                {
                  questionIndex: 0,
                  kind: 'option',
                  answer: 'Quiet updates',
                  question: SINGLE.card.questions[0]!.question,
                },
              ],
            }
          : {}),
      });
      expect(feedbackActivity.select(feedbackActivity.store.state, 'session-story').cards).toHaveLength(1);
      h.reply(false);
      expect(await pending).toContain('draft is kept');
      await flush();
      expect(feedbackActivity.select(feedbackActivity.store.state, 'session-story').cards).toHaveLength(1);
      const accepted = answerFeedback('session-story', SINGLE.card.id, method, { revision: 1 });
      h.remove();
      h.reply(true);
      expect(await accepted).toBeUndefined();
      await flush();
      expect(feedbackActivity.select(feedbackActivity.store.state, 'session-story').cards).toEqual([]);
    } finally {
      h.stop();
    }
  });
  it.each(['answered', 'declined', 'expired', 'withdrawn'])(
    'drops removed %s cards on the authoritative snapshot',
    async () => {
      const h = host();
      try {
        await flush();
        h.remove();
        h.reconnect();
        await flush();
        expect(feedbackActivity.select(feedbackActivity.store.state, 'session-story').cards).toEqual([]);
      } finally {
        h.stop();
      }
    },
  );
  it('routes to the owning computer and never clears another computer on refresh', async () => {
    const a = host('computer-a/');
    const b = host('computer-b/');
    try {
      await flush();
      const pending = dismissFeedback('computer-b/session-story', SINGLE.card.id, 1);
      expect(a.invoke.mock.calls.map(([call]) => call.method)).not.toContain('dismiss');
      expect(b.invoke).toHaveBeenLastCalledWith({
        mount: { scope: 'host' },
        service: 'feedback',
        method: 'dismiss',
        input: { sessionId: 'session-story', id: SINGLE.card.id, revision: 1 },
      });
      b.reply(false);
      expect(await pending).toContain('draft is kept');
      expect(feedbackActivity.select(feedbackActivity.store.state, 'computer-b/session-story').cards).toHaveLength(1);
      expect(b.invoke.mock.calls.map(([call]) => call.method)).not.toContain('decline');
      await flush();
      const stale = { cards: [{ ...SINGLE.card, sessionId: 'session-story' }], nextOffset: null };
      let release!: (value: typeof stale) => void;
      b.invoke.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      b.reconnect();
      const accepted = dismissFeedback('computer-b/session-story', SINGLE.card.id, 1);
      b.remove();
      b.reply(true);
      expect(await accepted).toBeUndefined();
      const select = () => feedbackActivity.select(feedbackActivity.store.state, 'computer-b/session-story').cards;
      expect(select()).toEqual([]);
      const seen: number[] = [];
      const subscription = feedbackActivity.store.subscribe(() => seen.push(select().length));
      try {
        release(stale);
        await flush();
        expect(seen).not.toContain(1);
        expect(select()).toEqual([]);
      } finally {
        subscription.unsubscribe();
      }
      expect(feedbackActivity.select(feedbackActivity.store.state, 'computer-a/session-story').cards).toHaveLength(1);
      a.remove();
      a.reconnect();
      await flush();
      expect(feedbackActivity.select(feedbackActivity.store.state, 'computer-a/session-story').cards).toEqual([]);
    } finally {
      a.stop();
      b.stop();
    }
  });
});

it('isolates drafts for the same local card across computers, refusal and channel loss', async () => {
  const a = host('a/');
  const b = host('b/');
  const { card } = SINGLE;
  const owner = 'a/session-story';
  const read = (id: string) => readFeedbackDraft(feedbackActivity.select(feedbackActivity.store.state, id), card);
  try {
    await flush();
    feedbackActivity.update(owner, (current) =>
      editFeedbackDraft(current, card, (draft) => ({ ...draft, answers: setCustom(draft.answers, 0, 'private') })),
    );
    const pending = answerFeedback(owner, card.id, 'answer', { revision: 1 });
    expect(read(owner).status).toBe('sending');
    a.reply(false);
    await pending;
    await flush();
    expect(read(owner)).toMatchObject({ error: expect.any(String), status: 'ready' });
    expect(read('b/session-story').draft.answers[0]?.custom).toBeNull();
    expect(read('b/session-story').error).toBeUndefined();
    feedbackActivityChannel.drop(owner);
    feedbackActivityChannel.apply(owner, { cards: [card] });
    expect(read(owner).draft.answers[0]?.custom).toBe('private');
    feedbackActivityChannel.apply(owner, { cards: [] });
    expect(read(owner).draft.answers[0]?.custom).toBeNull();
  } finally {
    a.stop();
    b.stop();
  }
});
