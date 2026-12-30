import { t } from '@agimon-ai/po-core/web';
/**
 * The Activity card's view of this session's open cards, and the person's answers.
 *
 * DESIGN PATTERNS:
 * - Session store fed by the live channel and paginated global snapshots for dormant sessions.
 * - Answers are typed global methods, not channel frames, so a refusal reaches the card that asked.
 * - The method caller lives in a store rather than a module variable, because a web plugin keeps no
 *   mutable module state and the page may reconnect.
 */
import { defineHostStore, defineSessionStore, type WebPluginRuntime } from '@agimon-ai/po-core/web';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

import {
  feedbackActivityChannelType,
  feedbackMethodService,
  type FeedbackActivityPayload,
  type FeedbackCardWire,
} from '../../../../../types/feedbackActivity';
import { homeFeedback, parseFeedbackActivity, type HomeFeedbackItem } from './feedbackActivityModel';
import { reconcileFeedback, submitFeedback, type FeedbackActivitySession } from './feedbackDrafts';
import { feedbackPresentation } from './feedbackPresentation';

export const feedbackActivity = defineSessionStore<FeedbackActivitySession>({ cards: [] });

export function useFeedbackActivity(sessionId: string | null): FeedbackActivitySession {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (sessionId === null) return () => {};
      const subscription = feedbackActivity.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    [sessionId],
  );
  const read = () => feedbackActivity.select(feedbackActivity.store.state, sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

/** The group shows only while this session itself waits; gone sessions are answered from Home. */
export const feedbackActivitySource = {
  subscribe(this: void, listener: () => void) {
    const subscription = feedbackActivity.store.subscribe(listener);
    return () => subscription.unsubscribe();
  },
  isActive(sessionId: string | null) {
    const activity = feedbackActivity.select(feedbackActivity.store.state, sessionId);
    return activity.cards.length > 0 || activity.snapshotError !== undefined;
  },
};

/** Every session's open cards, for Home. */
export function useHomeFeedback(): HomeFeedbackItem[] {
  const read = () => feedbackActivity.store.state;
  const state = useSyncExternalStore(feedbackActivitySource.subscribe, read, read);
  return useMemo(() => homeFeedback(state), [state]);
}

export const feedbackActivityChannel = {
  ...feedbackActivity.channel<FeedbackActivityPayload>({
    channel: feedbackActivityChannelType,
    parse: (input) => parseFeedbackActivity(input),
    reduce: (current, { cards }) => reconcileFeedback(current, cards),
  }),
  drop(sessionId: string) {
    // Losing a channel (including navigation) is not a terminal snapshot.
    const drafts = feedbackActivity.store.state[sessionId]?.drafts;
    if (drafts?.size) feedbackActivity.update(sessionId, () => ({ cards: [], drafts }));
    else feedbackActivity.drop(sessionId);
  },
};

const feedbackInvoker = defineHostStore<WebPluginRuntime['invokeServerMethod'] | undefined>(undefined);
const feedbackRefresh = defineHostStore<(() => Promise<void>) | undefined>(undefined);
/** True on a page with no host-scoped connection: answers go to the asking session, cards come from its channel. */
const feedbackSessionScoped = defineHostStore(false);
const SNAPSHOT_INTERVAL_MS = 5_000;
/**
 * Another host's session, `<host UUID>/<id>`. The page's own hub lists only plain ids and cannot answer for it, so
 * its cards come from its channel and its answers go to the session itself.
 */
const REMOTE_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu;

/** Hydrates persisted cards even when their session plugin is not mounted. Never wakes a session. */
export function startFeedbackRuntime(runtime: WebPluginRuntime): () => void {
  const invoke: WebPluginRuntime['invokeServerMethod'] = (call) => runtime.invokeServerMethod(call);
  if (runtime.hostMethods === false) {
    feedbackInvoker.update(() => invoke);
    feedbackSessionScoped.update(() => true);
    return () => {
      feedbackInvoker.update((current) => (current === invoke ? undefined : current));
      feedbackSessionScoped.update(() => false);
    };
  }
  let stopped = false;
  let refreshing: Promise<void> | undefined;
  let requested = false;
  const refresh = (): Promise<void> => {
    requested = true;
    if (refreshing !== undefined) return refreshing;
    refreshing = (async () => {
      while (requested && !stopped) {
        requested = false;
        try {
          const cards = new Map<string, FeedbackCardWire[]>();
          let offset: number | null = 0;
          while (offset !== null && !stopped) {
            const reply = (await invoke({
              mount: { scope: 'host' },
              service: feedbackMethodService,
              method: 'snapshot',
              input: { offset },
            })) as {
              cards: (FeedbackCardWire & { sessionId: string })[];
              nextOffset: number | null;
            };
            if (
              !Array.isArray(reply.cards) ||
              (reply.nextOffset !== null && (!Number.isSafeInteger(reply.nextOffset) || reply.nextOffset <= offset))
            )
              throw new Error(t('userFeedback.cards.invalidSnapshot', 'Invalid feedback snapshot.'));
            for (const card of reply.cards) {
              const parsed = parseFeedbackActivity({ cards: [card] })?.cards[0];
              if (!parsed || typeof card.sessionId !== 'string' || !card.sessionId)
                throw new Error(t('userFeedback.cards.invalidSnapshot', 'Invalid feedback snapshot.'));
              const sessionCards = cards.get(card.sessionId) ?? [];
              sessionCards.push(parsed);
              cards.set(card.sessionId, sessionCards);
            }
            offset = reply.nextOffset;
          }
          if (stopped) return;
          // An acknowledged decision requests a fresh read. Do not put its old card back.
          if (requested) continue;
          // Include old sessions so decisions made on another client clear dormant cards too.
          for (const sessionId of new Set([...Object.keys(feedbackActivity.store.state), ...cards.keys()])) {
            if (REMOTE_SESSION.test(sessionId)) continue;
            const sessionCards = cards.get(sessionId) ?? [];
            feedbackActivity.update(sessionId, (current) => reconcileFeedback(current, sessionCards));
          }
        } catch (error) {
          if (stopped) return;
          // Keep the last known cards during disconnect; a reconnect retries immediately.
          for (const sessionId of Object.keys(feedbackActivity.store.state)) {
            if (REMOTE_SESSION.test(sessionId)) continue;
            feedbackActivity.update(sessionId, (current) => ({
              ...current,
              snapshotError: error instanceof Error ? error.message : String(error),
            }));
          }
        }
      }
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };
  feedbackInvoker.update(() => invoke);
  feedbackRefresh.update(() => refresh);
  const disconnect = runtime.onHubConnected(() => void refresh());
  const timer = setInterval(() => void refresh(), SNAPSHOT_INTERVAL_MS);
  void refresh();
  return () => {
    stopped = true;
    clearInterval(timer);
    disconnect();
    feedbackInvoker.update((current) => (current === invoke ? undefined : current));
    feedbackRefresh.update((current) => (current === refresh ? undefined : current));
  };
}

/** Retry the snapshot for the computer that owns this session. */
export async function refreshFeedback(_sessionId: string | null): Promise<void> {
  await feedbackRefresh.store.state?.();
}

/** Acknowledged answers only. A refusal never mutates cards or the local draft. */
export async function answerFeedback(
  sessionId: string,
  id: string,
  method: 'answer' | 'decline' | 'dismiss',
  input: Record<string, unknown>,
): Promise<string | undefined> {
  const refused =
    method === 'dismiss'
      ? t('userFeedback.cards.dismissRefused', 'Could not dismiss this question. Your draft is kept; try again.')
      : t('userFeedback.cards.refused', 'This answer could not be saved. Your draft is kept; try again.');
  try {
    const invoke = feedbackInvoker.store.state;
    if (!invoke) return t('userFeedback.cards.notConnected', 'The computer that asked is not connected.');
    const sessionScoped = feedbackSessionScoped.store.state || REMOTE_SESSION.test(sessionId);
    return await submitFeedback(
      (key, change) => feedbackActivity.update(key, change),
      sessionId,
      id,
      input.revision,
      refused,
      () =>
        invoke({
          mount: sessionScoped ? { scope: 'session', sessionId } : { scope: 'host' },
          service: feedbackMethodService,
          method,
          input: { ...input, id, ...(sessionScoped ? {} : { sessionId }) },
        }),
    );
  } finally {
    void feedbackRefresh.store.state?.();
  }
}

export function dismissFeedback(sessionId: string, id: string, revision: number): Promise<string | undefined> {
  return answerFeedback(sessionId, id, 'dismiss', { revision });
}

export const presentation = feedbackPresentation(
  (sessionId) => feedbackActivity.select(feedbackActivity.store.state, sessionId),
  (sessionId, change) => feedbackActivity.update(sessionId, change),
  feedbackActivitySource.subscribe,
  answerFeedback,
  () => t('userFeedback.ui.sessionUnavailable', 'The session is unavailable.'),
);
