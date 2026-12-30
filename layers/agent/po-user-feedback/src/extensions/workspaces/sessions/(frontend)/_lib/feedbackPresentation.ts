import type { ToolInlineRetentionSource, TranscriptEntryBridge } from '@agimon-ai/po-core/web';
import { useState, useSyncExternalStore } from 'react';

import type { FeedbackCardWire } from '../../../../../types/feedbackActivity';
import type { FeedbackQueueItem, FeedbackQueueProps } from '../_components/FeedbackQueue.types';
import { matchesFeedbackAnchor } from './feedbackActivityModel';
import { editFeedbackDraft, readFeedbackDraft, type FeedbackActivitySession } from './feedbackDrafts';

type Session = FeedbackActivitySession;
export function feedbackPresentation(
  read: (sessionId: string) => Session,
  update: (sessionId: string, change: (current: Session) => Session) => void,
  listen: (listener: () => void) => () => void,
  answer: (
    sessionId: string,
    id: string,
    method: 'answer' | 'decline' | 'dismiss',
    input: Record<string, unknown>,
  ) => Promise<string | undefined>,
  unavailable: () => string,
) {
  function subscribe(sessionId: string, listener: () => void) {
    let cards = read(sessionId).cards;
    return listen(() => {
      const next = read(sessionId).cards;
      if (next !== cards) {
        cards = next;
        listener();
      }
    });
  }
  async function dispatch(
    { sessionId, card }: FeedbackQueueItem,
    method: 'answer' | 'decline' | 'dismiss',
    input = {},
  ) {
    if (!sessionId) return unavailable();
    const failure = await answer(sessionId, card.id, method, { revision: card.revision, ...input });
    if (failure)
      update(sessionId, (session) => {
        if (!session.cards.includes(card)) return session;
        const previous = session.drafts?.get(card.id);
        if (previous?.error || (previous && previous.status !== 'ready')) return session;
        return {
          ...session,
          drafts: new Map(session.drafts).set(card.id, {
            status: 'ready',
            versions: previous?.versions ?? new Map(),
            error: failure,
          }),
        };
      });
    return failure;
  }
  const actions: Pick<FeedbackQueueProps, 'onAnswer' | 'onDecline' | 'onDismiss'> = {
    onAnswer: (item, answers) => dispatch(item, 'answer', { answers }),
    onDecline: (item) => dispatch(item, 'decline'),
    onDismiss: (item) => dispatch(item, 'dismiss'),
  };
  const requestId: NonNullable<ToolInlineRetentionSource['requestId']> = (sessionId, entry) =>
    read(sessionId).cards.find((card) =>
      matchesFeedbackAnchor(sessionId, card, { ...entry, sessionId, toolName: entry.name }),
    )?.id;
  const inlineRetentionSource: ToolInlineRetentionSource = {
    subscribe,
    requestId,
    shouldRetainInline: (sessionId, entry) => requestId(sessionId, entry) !== undefined,
  };
  return {
    actions,
    attentionCountSource: {
      subscribe,
      getSnapshot(sessionId: string) {
        return new Set(read(sessionId).cards.map((card) => card.id)).size;
      },
    },
    inlineRetentionSource,
    item(sessionId: string, card: FeedbackCardWire): FeedbackQueueItem {
      return {
        key: JSON.stringify([sessionId, card.id, card.revision]),
        sessionId,
        card,
        control: {
          ...readFeedbackDraft(read(sessionId), card),
          edit: (change) => update(sessionId, (current) => editFeedbackDraft(current, card, change)),
        },
      };
    },
  };
}

/** Subscribe to resolution as well as visibility: recycled entries can leave history entirely. */
export function useActivityItems(items: readonly FeedbackQueueItem[], bridge?: TranscriptEntryBridge) {
  const read = () =>
    JSON.stringify(
      items.map(({ sessionId, card }) => {
        const id = bridge?.resolve?.(sessionId, card.id);
        return id && bridge?.isVisible(sessionId, id) ? false : id;
      }),
    );
  const snapshot = useSyncExternalStore(
    (listener) => {
      if (!bridge?.resolve) return () => undefined;
      const stops = items.flatMap(({ sessionId, card }) => {
        const id = bridge.resolve?.(sessionId, card.id);
        return [...new Set(id ? [card.id, id] : [card.id])].map((key) => bridge.subscribe(sessionId, key, listener));
      });
      return () => stops.forEach((stop) => stop());
    },
    read,
    read,
  );
  const targets = JSON.parse(snapshot) as (string | false | null)[];
  return items.flatMap((item, index) => {
    const target = targets[index];
    if (target === false) return [];
    return [target && bridge ? { ...item, onReturn: () => bridge.focus(item.sessionId, target) } : item];
  });
}

export function useCardState(item: FeedbackQueueItem, startBusy: boolean, startError?: string) {
  const [sending, setSending] = useState(startBusy);
  const [localError, setError] = useState(startError);
  const [fallback, setFallback] = useState(false);
  const busy = item.control ? item.control.status !== 'ready' : sending;
  const error = item.control?.error ?? localError;
  const send = async (action: () => Promise<string | undefined>, message: string) => {
    if (busy) return;
    setSending(true);
    setError(undefined);
    try {
      const failure = await action();
      if (!item.control) setError(failure);
    } catch {
      setError(message);
    } finally {
      setSending(false);
    }
  };
  const focus = item.onReturn;
  const onReturn =
    focus && !fallback
      ? async () => {
          try {
            if (await focus()) return;
          } catch {
            /* Unavailable history keeps the full form accessible. */
          }
          setFallback(true);
        }
      : undefined;
  const draft = item.control?.draft;
  const step = draft?.step ?? 0;
  const entry = draft?.answers[step];
  return {
    busy,
    error,
    send,
    onReturn,
    question: item.card.questions[step]?.question,
    summary: entry?.custom ?? entry?.selected.join(', '),
  };
}
