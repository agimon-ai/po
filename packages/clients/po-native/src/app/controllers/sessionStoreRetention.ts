import {
  evictUnheldSessionStores,
  heldSessionChannels,
  heldThreads,
  heldVoiceSessions,
  sessionsStore,
  threadStoreKey,
  transientTabsStore,
} from '@agimon-ai/po-web-dashboard/core';

export interface SessionStoreRetention {
  /** Keeps a mounted conversation's store. A screen under another one still reads it when it comes back. */
  hold(sessionId: string): () => void;
  /** Drops the oldest stores nothing holds, past the shared limit. */
  evict(): void;
}

/** Bounds visited session stores while focused, mounted, child and voice sessions keep theirs. */
export function createSessionStoreRetention(): SessionStoreRetention {
  const mounted = new Map<string, number>();
  const evict = (): void => {
    const held = new Set([...mounted.keys(), ...heldVoiceSessions.state.keys(), ...heldSessionChannels.state.keys()]);
    const { activeId } = sessionsStore.state;
    if (activeId !== null) held.add(activeId);
    for (const tabs of Object.values(transientTabsStore.state))
      for (const tab of tabs ?? []) if (tab.targetSessionId !== undefined) held.add(tab.targetSessionId);
    // Open threads keep their folds in the same map as sessions.
    for (const { sessionId, threadId } of heldThreads()) held.add(threadStoreKey(sessionId, threadId));
    evictUnheldSessionStores(held);
  };
  return {
    evict,
    hold(sessionId) {
      mounted.set(sessionId, (mounted.get(sessionId) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const remaining = (mounted.get(sessionId) ?? 1) - 1;
        if (remaining > 0) mounted.set(sessionId, remaining);
        else mounted.delete(sessionId);
        evict();
      };
    },
  };
}
