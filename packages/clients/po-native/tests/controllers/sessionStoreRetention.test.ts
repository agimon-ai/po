import {
  evictUnheldSessionStores,
  holdSessionChannels,
  holdVoiceSession,
  MAX_UNHELD_SESSION_STORES,
  resetSessionStores,
  resetThreads,
  sessionsStore,
  sessionStoreFor,
  setActiveSession,
  subscribeThread,
  threadStoreKey,
  transientTabsStore,
} from '@agimon-ai/po-web-dashboard/core';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  createSessionStoreRetention,
  type SessionStoreRetention,
} from '../../src/app/controllers/sessionStoreRetention';

const sessions = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

/** Opens a conversation and goes back to the list, as the Session route does. */
function visit(retention: SessionStoreRetention, sessionId: string): void {
  const release = retention.hold(sessionId);
  setActiveSession(sessionId);
  sessionStoreFor(sessionId);
  retention.evict();
  setActiveSession(null);
  retention.evict();
  release();
}

/** Every store still kept, oldest first. This empties the map, so call it last. */
const retained = (): string[] => evictUnheldSessionStores(new Set(), 0);

beforeEach(() => {
  resetThreads();
  transientTabsStore.setState(() => ({}));
  resetSessionStores();
  setActiveSession(null);
});

describe('createSessionStoreRetention', () => {
  it('keeps at most 8 unheld stores after visiting 50 distinct sessions', () => {
    const retention = createSessionStoreRetention();
    const visited = sessions('visited', 50);
    for (const sessionId of visited) visit(retention, sessionId);
    expect(MAX_UNHELD_SESSION_STORES).toBe(8);
    expect(retained()).toEqual(visited.slice(-MAX_UNHELD_SESSION_STORES));
  });

  it('keeps focused, mounted, voice, observed and child sessions through 50 visits', () => {
    const retention = createSessionStoreRetention();
    const held = ['mounted', 'watched-child', 'voice', 'observed', 'tab-child', threadStoreKey('mounted', 'thread')];
    const releases = [
      retention.hold('mounted'),
      retention.hold('watched-child'),
      holdVoiceSession('voice'),
      holdSessionChannels('observed'),
    ];
    transientTabsStore.setState(() => ({
      mounted: [{ id: 'tab', label: 'Child', targetSessionId: 'tab-child' } as never, { id: 'own' } as never],
    }));
    subscribeThread('mounted', 'thread');
    const stores = held.map((sessionId) => sessionStoreFor(sessionId));
    const visited = sessions('visited', 50);
    for (const sessionId of visited) visit(retention, sessionId);
    setActiveSession('focused');
    const focused = sessionStoreFor('focused');
    for (const sessionId of sessions('background', 20)) sessionStoreFor(sessionId);
    retention.evict();
    expect(held.map((sessionId) => sessionStoreFor(sessionId))).toEqual(stores);
    held.forEach((sessionId, index) => expect(sessionStoreFor(sessionId)).toBe(stores[index]));
    expect(sessionStoreFor('focused')).toBe(focused);

    for (const release of releases) release();
    transientTabsStore.setState(() => ({}));
    resetThreads();
    setActiveSession(null);
    retention.evict();
    expect(retained()).toHaveLength(MAX_UNHELD_SESSION_STORES);
  });

  it('keeps a session mounted twice until both releases, and ignores a repeated one', () => {
    const retention = createSessionStoreRetention();
    const store = sessionStoreFor('twice');
    const first = retention.hold('twice');
    const second = retention.hold('twice');
    first();
    first();
    for (const sessionId of sessions('visited', 20)) visit(retention, sessionId);
    expect(sessionStoreFor('twice')).toBe(store);
    second();
    for (const sessionId of sessions('later', 20)) visit(retention, sessionId);
    expect(retained()).not.toContain('twice');
  });

  it('keeps a session that is waiting for an answer', () => {
    const retention = createSessionStoreRetention();
    const store = sessionStoreFor('asking');
    store.setState((state) => ({ ...state, dialog: { id: 'question' } as typeof state.dialog }));
    for (const sessionId of sessions('visited', 20)) visit(retention, sessionId);
    expect(sessionStoreFor('asking')).toBe(store);
    expect(sessionsStore.state.activeId).toBeNull();
  });
});
