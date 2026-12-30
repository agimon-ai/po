import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SINGLE } from '../../src/extensions/workspaces/sessions/(frontend)/_components/feedback.fixtures';
import {
  feedbackActivity,
  feedbackActivityChannel,
  startFeedbackRuntime,
  answerFeedback,
  dismissFeedback,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/feedbackActivityStore';
import {
  readFeedbackDraft,
  editFeedbackDraft,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/feedbackDrafts';
import { setNotes } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/questionnaireDraft';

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
  it('does not restore a dismissed card from an in-flight host snapshot', async () => {
    const h = host();
    const select = () => feedbackActivity.select(feedbackActivity.store.state, 'session-story').cards;
    const stale = { cards: [{ ...SINGLE.card, sessionId: 'session-story' }], nextOffset: null };
    try {
      await flush();
      expect(select()).toHaveLength(1);
      let release!: (value: typeof stale) => void;
      h.invoke.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      h.reconnect();
      const pending = dismissFeedback('session-story', SINGLE.card.id, 1);
      h.reply(true);
      expect(await pending).toBeUndefined();
      expect(h.invoke).toHaveBeenLastCalledWith({
        mount: { scope: 'host' },
        service: 'feedback',
        method: 'dismiss',
        input: { sessionId: 'session-story', id: SINGLE.card.id, revision: 1 },
      });
      expect(select()).toEqual([]);
      const seen: number[] = [];
      const subscription = feedbackActivity.store.subscribe(() => seen.push(select().length));
      try {
        h.remove();
        release(stale);
        await flush();
        expect(seen).not.toContain(1);
        expect(select()).toEqual([]);
      } finally {
        subscription.unsubscribe();
      }
    } finally {
      h.stop();
    }
  });

  it('routes Dismiss to a paired session and keeps the card when the method is unsupported', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111/session-story';
    const h = host();
    feedbackActivity.update(sessionId, () => ({ cards: [SINGLE.card] }));
    try {
      await flush();
      h.invoke.mockRejectedValueOnce(new Error('Unknown method'));
      expect(await dismissFeedback(sessionId, SINGLE.card.id, 1)).toContain('draft is kept');
      expect(h.invoke.mock.calls.map(([call]) => call.method).filter((method) => method !== 'snapshot')).toEqual([
        'dismiss',
      ]);
      expect(h.invoke).toHaveBeenCalledWith({
        mount: { scope: 'session', sessionId },
        service: 'feedback',
        method: 'dismiss',
        input: { id: SINGLE.card.id, revision: 1 },
      });
      expect(feedbackActivity.select(feedbackActivity.store.state, sessionId).cards).toEqual([SINGLE.card]);
    } finally {
      h.stop();
      feedbackActivity.update(sessionId, () => ({ cards: [] }));
    }
  });
});

it('locks concurrent writes and waits for a fresh snapshot after uncertain delivery', async () => {
  const h = host();
  const { card, sessionId } = SINGLE;
  const read = () => readFeedbackDraft(feedbackActivity.select(feedbackActivity.store.state, sessionId), card);
  const answer = () => answerFeedback(sessionId, card.id, 'answer', { revision: 1 });
  try {
    await flush();
    feedbackActivity.update(sessionId, (current) =>
      editFeedbackDraft(current, card, (draft) => ({ ...draft, answers: setNotes(draft.answers, 0, 'private') })),
    );
    feedbackActivityChannel.drop(sessionId);
    h.reconnect();
    await flush();
    expect(read().draft.answers[0]?.notes).toBe('private');
    expect(
      readFeedbackDraft(feedbackActivity.select(feedbackActivity.store.state, 'other'), card).draft.answers[0]?.notes,
    ).toBe('');
    const failure = new Error('lost ack');
    const request = () => feedbackActivity.select(feedbackActivity.store.state, sessionId).drafts?.get(card.id);
    h.invoke.mockRejectedValueOnce(failure).mockRejectedValueOnce(new Error('offline'));
    const pending = answer();
    expect(read().status).toBe('sending');
    await pending;
    await flush();
    expect(request()?.sendFailure?.cause).toBe(failure);
    expect(read().error).not.toContain(failure.message);
    expect(read()).toMatchObject({ status: 'uncertain', error: expect.any(String) });
    await answer();
    await flush();
    expect(h.invoke.mock.calls.filter(([call]) => call.method === 'answer')).toHaveLength(1);
    expect(read().status).toBe('ready');
    expect(request()?.sendFailure).toBeUndefined();
    const retry = answer();
    const duplicate = answer();
    h.remove();
    h.reply(true);
    expect(await retry).toBeUndefined();
    expect(await duplicate).toBeTruthy();
    expect(h.invoke.mock.calls.filter(([call]) => call.method === 'answer')).toHaveLength(2);
    expect(read().draft.answers[0]?.notes).toBe('');
  } finally {
    h.stop();
  }
});
