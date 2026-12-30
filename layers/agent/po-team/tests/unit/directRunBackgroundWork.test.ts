import {
  PO_BACKGROUND_WORK_CHANGED_EVENT,
  PO_BACKGROUND_WORK_CONTRACT,
  type PoBackgroundWorkChanged,
} from '@agimon-ai/po-core/backgroundWork';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createBackgroundWorkService, provideBackgroundWorkService } from '@agimon-ai/po-session';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrackedAsyncJob } from '../../src/services/asyncJobTracker';
import { followDirectRunBackgroundWork } from '../../src/services/directRunBackgroundWork';

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

function createFakeSources() {
  const trackerListeners = new Set<() => void>();
  const bridgeListeners = new Set<() => void>();
  let jobs: TrackedAsyncJob[] = [];
  let requestIds: string[] = [];

  return {
    tracker: {
      listBackgroundWork: () => jobs,
      subscribe: (_sessionId: string, listener: () => void) => {
        trackerListeners.add(listener);
        return () => trackerListeners.delete(listener);
      },
    },
    bridge: {
      activeRequestIds: () => requestIds,
      subscribeWork: (listener: () => void) => {
        bridgeListeners.add(listener);
        return () => bridgeListeners.delete(listener);
      },
    },
    setJobs(next: TrackedAsyncJob[]) {
      jobs = next;
      for (const listener of trackerListeners) listener();
    },
    setRequestIds(next: string[]) {
      requestIds = next;
      for (const listener of bridgeListeners) listener();
    },
    listenerCount: () => trackerListeners.size + bridgeListeners.size,
  };
}

describe('followDirectRunBackgroundWork', () => {
  it('keeps standalone fallback local without claiming PO_BACKGROUND_WORK_CONTRACT and switches cleanly to a late provider', async () => {
    const scope = await PoServerScope.open('session');
    scopes.push(scope);
    const sources = createFakeSources();
    const events: PoBackgroundWorkChanged[] = [];
    const off = scope.on(PO_BACKGROUND_WORK_CHANGED_EVENT, (event) => events.push(event));

    const stop = followDirectRunBackgroundWork(scope.service(), 'session-1', sources.tracker, sources.bridge);
    expect(scope.resolve(PO_BACKGROUND_WORK_CONTRACT)).toBeUndefined();
    expect(sources.listenerCount()).toBe(2);
    expect(events.some((event) => event.provider === 'team-direct-runs' && event.kind === 'registered')).toBe(true);

    // A different owner (e.g. po-network) binds PO_BACKGROUND_WORK_CONTRACT after Team started.
    const lateNetworkScope = scope.service();
    sources.setJobs([
      {
        runId: 'run-1',
        agent: 'builder',
        status: 'running',
        startedAt: 1,
        updatedAt: 1,
      },
    ]);
    const releaseLate = await provideBackgroundWorkService(lateNetworkScope);
    const lateProvider = scope.resolve(PO_BACKGROUND_WORK_CONTRACT);
    expect(lateProvider).toBeDefined();

    await vi.waitFor(() => {
      expect(lateProvider?.snapshot('session-1').items).toEqual([
        {
          provider: 'team-direct-runs',
          id: 'run-1',
          sessionId: 'session-1',
          label: 'builder',
          status: 'running',
        },
      ]);
    });
    expect(sources.listenerCount()).toBe(2);

    // Updates flow into the late provider without duplicate listeners.
    sources.setRequestIds(['req-1']);
    expect(lateProvider?.snapshot('session-1').items.map((item) => item.id)).toEqual(['delegation:req-1', 'run-1']);

    await releaseLate();
    expect(scope.resolve(PO_BACKGROUND_WORK_CONTRACT)).toBeUndefined();
    expect(sources.listenerCount()).toBe(2);

    // A second provider binds after unbind and receives active work immediately.
    const replacement = createBackgroundWorkService(scope.service());
    const releaseReplacement = await scope.bind(PO_BACKGROUND_WORK_CONTRACT, replacement);
    try {
      await vi.waitFor(() => {
        expect(replacement.snapshot('session-1').items.map((item) => item.id)).toEqual(['delegation:req-1', 'run-1']);
      });
      expect(sources.listenerCount()).toBe(2);

      stop();
      stop();
      expect(sources.listenerCount()).toBe(0);
      expect(replacement.snapshot('session-1').items).toEqual([]);
    } finally {
      await releaseReplacement();
      replacement.close();
      off();
    }
  });

  it('detaches cleanly on stop without spawning a fallback registration', async () => {
    const scope = await PoServerScope.open('session');
    scopes.push(scope);
    const sources = createFakeSources();
    const provider = createBackgroundWorkService(scope.service());
    const release = await scope.bind(PO_BACKGROUND_WORK_CONTRACT, provider);
    const events: PoBackgroundWorkChanged[] = [];
    const off = scope.on(PO_BACKGROUND_WORK_CHANGED_EVENT, (event) => events.push(event));

    try {
      const stop = followDirectRunBackgroundWork(scope.service(), 'session-1', sources.tracker, sources.bridge);
      expect(sources.listenerCount()).toBe(2);
      expect(provider.snapshot('session-1').items).toEqual([]);

      events.length = 0;
      stop();
      expect(sources.listenerCount()).toBe(0);
      expect(events.filter((event) => event.kind === 'registered')).toEqual([]);
      expect(events.filter((event) => event.kind === 'unregistered')).toHaveLength(1);
    } finally {
      off();
      await release();
      provider.close();
    }
  });
});
