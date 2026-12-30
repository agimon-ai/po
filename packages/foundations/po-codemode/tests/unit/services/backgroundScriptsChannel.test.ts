import type { PoDirectEventBus, PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { CODEMODE_BACKGROUND_TYPE } from '../../../src/constants/backgroundScripts';
import { createBackgroundScriptsChannel } from '../../../src/services/backgroundScriptsChannel';

function fakeHost() {
  const published: Array<{ sessionId: string; payload: unknown }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const key = (frameType: string, sessionId: string) => `${frameType}:${sessionId}`;
  const directEvents: PoDirectEventBus = {
    publish(frameType, sessionId, payload) {
      for (const listener of listeners.get(key(frameType, sessionId)) ?? []) listener(payload);
    },
    subscribe(frameType, sessionId, listener) {
      const set = listeners.get(key(frameType, sessionId)) ?? new Set();
      set.add(listener);
      listeners.set(key(frameType, sessionId), set);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(key(frameType, sessionId));
      };
    },
    close() {
      listeners.clear();
    },
  };
  const host: PoHubChannelHost = {
    directEvents,
    sessions: () => [],
    publish: (sessionId, payload) => {
      published.push({ sessionId, payload });
    },
    requestSessionApi: () => Promise.resolve(Response.json({}, { status: 501 })),
    onNotice: () => undefined,
  };
  return { host, published };
}

describe('backgroundScriptsChannel', () => {
  it('releases a listener when replay closes its channel and ignores stale callbacks after restart', () => {
    const { host, published } = fakeHost();
    const channel = createBackgroundScriptsChannel();
    const source = channel.start(host);
    const scope = { sessionId: 's1', cwd: '/repo' };
    const release = vi.fn();
    let stale!: (value: unknown) => void;
    vi.spyOn(host.directEvents, 'subscribe').mockImplementationOnce((_type, _id, listener) => {
      stale = listener;
      listener({ scripts: [] });
      return release;
    });
    vi.spyOn(host, 'publish').mockImplementationOnce(() => source.close());
    source.sessionAdded?.(scope);
    source.close();
    expect(release).toHaveBeenCalledOnce();
    expect(source.payloadFor(scope)).toBeUndefined();
    const next = channel.start(host);
    next.sessionAdded?.(scope);
    stale({ scripts: [] });
    host.directEvents.publish(CODEMODE_BACKGROUND_TYPE, scope.sessionId, { scripts: [] });
    expect(published).toHaveLength(1);
    next.close();
  });

  it('filters expired recent scripts when replaying snapshots in payloadFor', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { host } = fakeHost();
      const source = createBackgroundScriptsChannel().start(host);
      const scope = { sessionId: 's1', cwd: '/repo' };
      source.sessionAdded?.(scope);

      host.directEvents.publish(CODEMODE_BACKGROUND_TYPE, 's1', {
        scripts: [],
        recent: [
          {
            id: 'expired-soon',
            label: 'old',
            startedAt: new Date(900_000).toISOString(),
            endedAt: new Date(950_000).toISOString(),
            expiresAt: new Date(1_005_000).toISOString(),
            outcome: 'completed',
            inspectable: true,
          },
          {
            id: 'fresh',
            label: 'new',
            startedAt: new Date(990_000).toISOString(),
            endedAt: new Date(995_000).toISOString(),
            expiresAt: new Date(1_595_000).toISOString(),
            outcome: 'completed',
            inspectable: true,
          },
        ],
      });

      expect((source.payloadFor(scope) as { recent: { id: string }[] }).recent.map((r) => r.id)).toEqual([
        'expired-soon',
        'fresh',
      ]);

      vi.advanceTimersByTime(6_000);
      expect((source.payloadFor(scope) as { recent: { id: string }[] }).recent.map((r) => r.id)).toEqual(['fresh']);
      source.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
