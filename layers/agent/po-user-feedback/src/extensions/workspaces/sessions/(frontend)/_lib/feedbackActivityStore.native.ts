import * as nativeHost from '@agimon-ai/po-core/native';
import { t } from '@agimon-ai/po-core/native';
/**
 * The Activity card's view of this session's open cards, and the person's answers.
 *
 * DESIGN PATTERNS:
 * - Session store fed by the live channel and paginated global snapshots for dormant sessions.
 * - Answers are typed global methods, not channel frames, so a refusal reaches the card that asked.
 * - The method caller lives in a store rather than a module variable, because a web plugin keeps no
 *   mutable module state and the page may reconnect.
 */
import { defineHostStore, defineSessionStore, type WebPluginRuntime } from '@agimon-ai/po-core/native';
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
  return useSyncExternalStore(subscribe, () => feedbackActivity.select(feedbackActivity.store.state, sessionId));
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

/** Every open card whose computer is still polled, so a removed or relinked computer's cards leave Home. */
export function polledHomeFeedback(): HomeFeedbackItem[] {
  const hosts = feedbackHosts.store.state;
  return homeFeedback(feedbackActivity.store.state).filter(({ sessionId }) =>
    hosts.some((host) => owns(host.runtime, sessionId)),
  );
}

export function useHomeFeedback(): HomeFeedbackItem[] {
  const read = () => feedbackActivity.store.state;
  const state = useSyncExternalStore(feedbackActivitySource.subscribe, read, read);
  const readHosts = () => feedbackHosts.store.state;
  const hosts = useSyncExternalStore(subscribeHosts, readHosts, readHosts);
  return useMemo(
    () => homeFeedback(state).filter(({ sessionId }) => hosts.some((host) => owns(host.runtime, sessionId))),
    [state, hosts],
  );
}

function subscribeHosts(listener: () => void) {
  const subscription = feedbackHosts.store.subscribe(listener);
  return () => subscription.unsubscribe();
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

/** The hub bindings one computer's cards need: its own, or another computer of the same owner. */
type FeedbackRuntime = Pick<
  WebPluginRuntime,
  'invokeServerMethod' | 'onHubConnected' | 'qualifySessionId' | 'localSessionId'
>;

/** One entry per polled computer; Home's copy also polls the owner's other computers into this one store. */
interface FeedbackHost {
  runtime: FeedbackRuntime;
  refresh: () => Promise<void>;
}
const feedbackHosts = defineHostStore<readonly FeedbackHost[]>([]);
const SNAPSHOT_INTERVAL_MS = 5_000;

/** Whether a host-qualified session id belongs to this runtime's computer. */
function owns(runtime: FeedbackRuntime, sessionId: string): boolean {
  try {
    runtime.localSessionId?.(sessionId);
    return true;
  } catch {
    // localSessionId refuses another computer's id; that is the answer, not a failure.
    return false;
  }
}

/** The phone shell's same-owner computers; it alone decides which, and older shells offer none. */
function ownComputers(): readonly { hostId: string; runtime: FeedbackRuntime }[] {
  const shell = nativeHost as typeof nativeHost & {
    ownComputerRuntimes?: () => readonly { hostId: string; runtime: FeedbackRuntime }[];
  };
  return shell.ownComputerRuntimes?.() ?? [];
}

export function ownComputerIds(): string[] {
  return ownComputers().map(({ hostId }) => hostId);
}

/**
 * Home's one queue: polls each named computer of the same owner that no entry polls yet, into the shared
 * store, so its cards show and answers route to it. Returns the stop.
 */
export function startOwnComputerFeedback(hostIds: readonly string[]): () => void {
  const wanted = new Set(hostIds);
  // A probe id under the computer's prefix: only that computer's runtime accepts it.
  const polled = (hostId: string) => feedbackHosts.store.state.some((entry) => owns(entry.runtime, `${hostId}/probe`));
  const stops = ownComputers()
    .filter(({ hostId }) => wanted.has(hostId) && !polled(hostId))
    .map(({ runtime }) => startFeedbackRuntime(runtime));
  return () => {
    for (const stop of stops) stop();
  };
}

/** Hydrates persisted cards even when their session plugin is not mounted. Never wakes a session. */
export function startFeedbackRuntime(runtime: FeedbackRuntime): () => void {
  const invoke: WebPluginRuntime['invokeServerMethod'] = (call) => runtime.invokeServerMethod(call);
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
              const sessionId = runtime.qualifySessionId?.(card.sessionId) ?? card.sessionId;
              const sessionCards = cards.get(sessionId) ?? [];
              sessionCards.push(parsed);
              cards.set(sessionId, sessionCards);
            }
            offset = reply.nextOffset;
          }
          if (stopped) return;
          // An acknowledged decision requests a fresh read. Do not put its old card back.
          if (requested) continue;
          // Include old sessions so decisions made on another client clear dormant cards too, but only
          // this computer's: another computer's snapshot owns its own cards.
          const known = Object.keys(feedbackActivity.store.state).filter((sessionId) => owns(runtime, sessionId));
          for (const sessionId of new Set([...known, ...cards.keys()])) {
            const sessionCards = cards.get(sessionId) ?? [];
            feedbackActivity.update(sessionId, (current) => reconcileFeedback(current, sessionCards));
          }
        } catch (error) {
          if (stopped) return;
          // Keep the last known cards during disconnect; a reconnect retries immediately.
          for (const sessionId of Object.keys(feedbackActivity.store.state).filter((id) => owns(runtime, id)))
            feedbackActivity.update(sessionId, (current) => ({
              ...current,
              snapshotError: error instanceof Error ? error.message : String(error),
            }));
        }
      }
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };
  const entry: FeedbackHost = { runtime, refresh };
  feedbackHosts.update((current) => [...current, entry]);
  const disconnect = runtime.onHubConnected(() => void refresh());
  const timer = setInterval(() => void refresh(), SNAPSHOT_INTERVAL_MS);
  void refresh();
  return () => {
    stopped = true;
    clearInterval(timer);
    disconnect();
    feedbackHosts.update((current) => current.filter((item) => item !== entry));
  };
}

/** Retry the snapshot for the computer that owns this session. False when no connected computer could be asked. */
export async function refreshFeedback(sessionId: string | null): Promise<boolean> {
  if (sessionId === null) return false;
  const host = feedbackHosts.store.state.find((item) => owns(item.runtime, sessionId));
  await host?.refresh();
  return host !== undefined;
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
    const runtime = feedbackHosts.store.state.find((item) => owns(item.runtime, sessionId))?.runtime;
    if (!runtime) return t('userFeedback.cards.notConnected', 'The computer that asked is not connected.');
    return await submitFeedback(
      (key, change) => feedbackActivity.update(key, change),
      sessionId,
      id,
      input.revision,
      refused,
      () =>
        runtime.invokeServerMethod({
          mount: { scope: 'host' },
          service: feedbackMethodService,
          method,
          input: { ...input, sessionId: runtime.localSessionId?.(sessionId) ?? sessionId, id },
        }),
    );
  } finally {
    void feedbackHosts.store.state.find((item) => owns(item.runtime, sessionId))?.refresh();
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
