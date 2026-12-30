import { useStore } from '@tanstack/react-store';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { selectActivityAttention } from '../lib/activityAttention';
import { pluginActivityGroups, subscribeWebPluginRegistry, webPluginRegistryRevision } from '../lib/pluginRegistry';
import { sessionsStore } from './sessionsStore';

/** Read all contributed counts, including groups whose card is currently hidden. */
export function useActivityAttention(sessionId: string | null) {
  const summary = useStore(sessionsStore, (state) => (sessionId === null ? undefined : state.byId[sessionId]?.summary));
  const revision = useSyncExternalStore(
    subscribeWebPluginRegistry,
    webPluginRegistryRevision,
    webPluginRegistryRevision,
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (sessionId === null) return () => {};
      const releases = pluginActivityGroups(sessionId).flatMap(({ attentionCountSource }) =>
        attentionCountSource ? [attentionCountSource.subscribe(sessionId, listener)] : [],
      );
      return () => releases.forEach((release) => release());
    },
    [sessionId, revision],
  );
  const groups = sessionId === null ? [] : pluginActivityGroups(sessionId);
  const snapshot = () =>
    sessionId === null
      ? ''
      : groups.map(({ attentionCountSource }) => attentionCountSource?.getSnapshot(sessionId)).join(':');
  useSyncExternalStore(subscribe, snapshot, snapshot);
  // A failed session cannot publish a plugin group. Surface its host-owned blocker even with the dock closed.
  const recovery = useStore(sessionsStore, (state) => {
    if (!sessionId || !state.byId[sessionId]?.canInteract || !state.byId[sessionId]?.summary.dormant) return;
    const attempt = state.lifecycle?.[sessionId];
    return attempt?.state === 'failed' || (attempt?.state === 'paused' && attempt.reason) ? attempt : undefined;
  });
  const attention =
    sessionId === null
      ? { waitingCount: 0, actionableGroups: [] }
      : selectActivityAttention(sessionId, summary, groups);
  return { ...attention, recovery, waitingCount: attention.waitingCount + (recovery ? 1 : 0) };
}

/** The rail spans sessions. Read passive counts only, never mount a prompt or hold its channels. */
export function useRailAttention(order: readonly string[]) {
  const revision = useSyncExternalStore(
    subscribeWebPluginRegistry,
    webPluginRegistryRevision,
    webPluginRegistryRevision,
  );
  const groups = useMemo(() => order.map((id) => pluginActivityGroups(id)), [order, revision]);
  const subscribe = useCallback(
    (notify: () => void) => {
      const rows = sessionsStore.subscribe(notify);
      const releases = groups.flatMap((items, index) =>
        items.flatMap(({ attentionCountSource }) =>
          attentionCountSource ? [attentionCountSource.subscribe(order[index]!, notify)] : [],
        ),
      );
      return () => {
        rows.unsubscribe();
        releases.forEach((release) => release());
      };
    },
    [groups, order],
  );
  // The snapshot is only the counts, so a session change that moves none of them never renders the rail.
  const snapshot = () =>
    order
      .map(
        (id, index) => selectActivityAttention(id, sessionsStore.state.byId[id]?.summary, groups[index]!).waitingCount,
      )
      .join(':');
  const counts = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => {
    const values = counts.split(':');
    return new Map(order.map((id, index) => [id, Number(values[index])]));
  }, [counts, order]);
}
