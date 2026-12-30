import { describe, expect, it } from 'vitest';

import {
  HOME_CACHE_HARD_EXPIRY_MS,
  HOME_CACHE_SOFT_TTL_MS,
  homeCacheKey,
  homeCounts,
  verifiedHomeCounts,
  projectHomeCacheEntry,
  readHomePage,
  homeQueryKey,
  hydrateHomeFromCache,
  isCachedHomeExpired,
  isCachedHomeFresh,
  mergeHomeSnapshotPage,
  normalizeHostSlots,
  transitionHomeError,
  transitionHomeLoading,
  transitionHomeSuccess,
} from '../../src/web/lib/homeReadState';
import {
  enqueueOfflinePrompt,
  offlineOutboxStore,
  purgeAllOutbox,
  setOutboxAccount,
  setOutboxRoom,
} from '../../src/web/stores/offlineOutboxStore';

const baseSnapshot = {
  version: 1 as const,
  observedAt: '2026-01-01T00:00:00.000Z',
  total: 2,
  counts: { decision: 2, failure: 0, blocked: 0, running: 1, queued: 0, paused: 0, completed: 0 },
  sources: [],
  items: [
    {
      id: 'item-1',
      source: 'workflow',
      kind: 'decision' as const,
      title: 'Deploy',
      sessionId: 's-1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  nextOffset: 1,
};

describe('homeReadState', () => {
  it('normalizes and deduplicates host slots independent of display order', () => {
    expect(normalizeHostSlots(['b', undefined, 'a', 'b', ''])).toEqual(['', 'a', 'b']);
    expect(homeCacheKey('auth-1', 'host-a', 'all')).toBe('["auth-1","host-a","all"]');
  });

  it('tracks freshness, expiry, pagination merge, and error retention', () => {
    const now = 1_000_000;
    const entry = { snapshot: baseSnapshot, savedAt: now - 10_000, query: 'all', revision: 2 };
    expect(isCachedHomeFresh(entry, now, HOME_CACHE_SOFT_TTL_MS)).toBe(true);
    expect(isCachedHomeExpired(entry, now, HOME_CACHE_HARD_EXPIRY_MS)).toBe(false);
    expect(isCachedHomeExpired({ ...entry, savedAt: now - HOME_CACHE_HARD_EXPIRY_MS - 1 }, now)).toBe(true);
    expect(isCachedHomeExpired({ ...entry, savedAt: now + 120_000 }, now)).toBe(true);

    const loading = transitionHomeLoading(undefined, 'all');
    expect(loading.status).toBe('loading');
    expect(loading.loading).toBe(true);

    const page1 = transitionHomeSuccess(loading, baseSnapshot, { query: 'all', now, revision: 3 });
    expect(page1.status).toBe('success');
    expect(page1.stale).toBe(false);

    const pending = transitionHomeLoading(page1, 'all');
    expect(pending.status).toBe('pending');
    expect(pending.snapshot).toBe(baseSnapshot);

    const page2Snapshot = {
      ...baseSnapshot,
      nextOffset: undefined,
      items: [
        ...baseSnapshot.items,
        {
          id: 'item-2',
          source: 'workflow',
          kind: 'completed' as const,
          title: 'Build',
          sessionId: 's-1',
          updatedAt: '2026-01-01T00:01:00.000Z',
        },
      ],
    };
    const merged = mergeHomeSnapshotPage(baseSnapshot, page2Snapshot, true);
    expect(merged.items.map((item) => item.id)).toEqual(['item-1', 'item-2']);

    const full = transitionHomeSuccess(pending, page2Snapshot, { query: 'all', append: true, now, revision: 4 });
    expect(full.status).toBe('full');
    expect(full.snapshot?.items).toHaveLength(2);

    const errored = transitionHomeError(full, 'offline');
    expect(errored.status).toBe('error');
    expect(errored.stale).toBe(true);
    expect(errored.snapshot?.items).toHaveLength(2);

    const clearedError = transitionHomeError(errored, undefined);
    expect(clearedError.status).toBe('success');
    expect(transitionHomeError(undefined, undefined).status).toBe('initial');
  });

  it('hydrates cached Home only when no fresher live revision is present', () => {
    const now = 1_000_000;
    const cached = { snapshot: baseSnapshot, savedAt: now - 5_000, query: 'all', revision: 2 };
    const hydrated = hydrateHomeFromCache(undefined, cached, now);
    expect(hydrated?.stale).toBe(true);
    expect(hydrated?.snapshot).toEqual(baseSnapshot);

    const live = transitionHomeSuccess(undefined, baseSnapshot, { query: 'all', now, revision: 3 });
    expect(hydrateHomeFromCache(live, cached, now)).toBeUndefined();
    expect(hydrateHomeFromCache({ status: 'initial', loading: false, revision: 5 }, cached, now)).toBeUndefined();
    expect(
      hydrateHomeFromCache(undefined, { ...cached, savedAt: now - HOME_CACHE_HARD_EXPIRY_MS - 1 }, now),
    ).toBeUndefined();
  });
});

it('bounds the UTF-8 envelope without losing coverage, totals or pagination', () => {
  const items = Array.from({ length: 50 }, (_, i) => ({
    ...baseSnapshot.items[0],
    id: String(i),
    title: '界'.repeat(160),
    detail: '界'.repeat(320),
  }));
  const snapshot = {
    ...baseSnapshot,
    items,
    total: 50,
    nextOffset: undefined,
    counts: { ...baseSnapshot.counts, decision: 50 },
    sources: [{ source: 'workflow', coverage: 'partial' as const }],
  };
  const entry = { snapshot, savedAt: 123, query: 'all' };
  expect(hydrateHomeFromCache(undefined, entry, 123)).toBeUndefined();
  const projected = projectHomeCacheEntry(entry)!;
  expect(new TextEncoder().encode(JSON.stringify(projected)).length).toBeLessThanOrEqual(65536);
  expect(projected.snapshot.nextOffset).toBe(projected.snapshot.items.length);
  expect(hydrateHomeFromCache(undefined, projected, 123)?.snapshot).toMatchObject({
    sources: snapshot.sources,
    counts: snapshot.counts,
  });
  expect(items).toHaveLength(50);
});

it('keeps source and workspace collisions distinct and counts sessions separately from local prompts', () => {
  const item = baseSnapshot.items[0];
  const page = {
    ...baseSnapshot,
    counts: { ...baseSnapshot.counts, decision: 3, queued: 8 },
    total: 3,
    items: [item, { ...item, source: 'other' }, { ...item, workspaceId: 'b' }],
  };
  const merged = mergeHomeSnapshotPage(baseSnapshot, page, true);
  expect(merged.items).toHaveLength(3);
  expect(homeCounts(merged, 1)).toEqual({ decisions: 3, affectedSessions: 2, queuedLocalPrompts: 1 });
  const scope = { hostId: 'a', authorityKey: 'one' };
  const query = homeQueryKey(item, scope);
  for (const other of [
    homeQueryKey(item, { ...scope, authorityKey: 'two' }),
    homeQueryKey(item, { ...scope, hostId: 'b' }),
    homeQueryKey(page.items[1], scope),
    homeQueryKey(page.items[2], scope),
  ]) {
    expect(
      hydrateHomeFromCache(
        transitionHomeLoading(undefined, other),
        { query, snapshot: baseSnapshot, savedAt: 100 },
        100,
      ),
    ).toBeUndefined();
  }
});

it('counts only currently verified, pending local prompts without exposing or moving them', async () => {
  let epoch = 2;
  setOutboxAccount('host', { userId: 'alice', orgId: null }, () => epoch);
  try {
    const result = await enqueueOfflinePrompt({
      authority: 'host',
      sessionId: 's',
      workspaceId: 'w',
      audienceRevision: 3,
      participationRevision: 4,
      message: 'private',
    });
    if (!result.ok) throw new Error(result.error);
    const items = offlineOutboxStore.state;
    const admitted = (item: typeof result.item) => item.hostAuthOwnerEpoch === 2;
    const count = () => verifiedHomeCounts(baseSnapshot, 'host', 'w', items, admitted).queuedLocalPrompts;
    expect(count()).toBe(0);
    setOutboxRoom('host', 's', 'w', 3, 4);
    expect(count()).toBe(1);
    expect(verifiedHomeCounts(baseSnapshot, 'host', 'other', items, admitted).queuedLocalPrompts).toBe(0);
    expect(
      verifiedHomeCounts(baseSnapshot, 'host', 'w', items, admitted, result.item.expiresAt).queuedLocalPrompts,
    ).toBe(0);
    expect(verifiedHomeCounts(baseSnapshot, 'host', 'w', items, () => false).queuedLocalPrompts).toBe(0);
    setOutboxRoom('host', 's', 'w', 3, 5);
    expect(count()).toBe(0);
    setOutboxRoom('host', 's', 'w', 3, 4);
    epoch++;
    expect(count()).toBe(0);
    expect(offlineOutboxStore.state).toBe(items);
    setOutboxAccount('host', { userId: 'bob', orgId: null }, () => epoch);
    expect(count()).toBe(0);
  } finally {
    await purgeAllOutbox();
  }
});

it('expires exactly at 24 hours and rejects corrupt structured-clone entries', async () => {
  const savedAt = Date.now();
  const entry = { query: homeQueryKey({}), savedAt, snapshot: baseSnapshot };
  expect(isCachedHomeExpired(entry, savedAt + HOME_CACHE_HARD_EXPIRY_MS - 1)).toBe(false);
  expect(isCachedHomeExpired(entry, savedAt + HOME_CACHE_HARD_EXPIRY_MS)).toBe(true);
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const corrupt of [
    { ...entry, extra: cycle },
    { ...entry, extra: '界'.repeat(22000) },
    { ...entry, revision: NaN },
    { ...entry, savedAt: Infinity },
    { ...entry, snapshot: { ...baseSnapshot, sources: [{ source: 'workflow', coverage: 'unknown' }] } },
  ]) {
    const cached = corrupt as typeof entry;
    expect(hydrateHomeFromCache(undefined, cached, savedAt)).toBeUndefined();
    const noop = async () => {};
    expect(
      await readHomePage({ read: async () => cached, write: noop, purgeHost: noop, purgeAll: noop }, entry.query),
    ).toBeUndefined();
  }
});

it('checks scoped cache content, not just the stored key, and preserves unavailable coverage', () => {
  const filter = { source: 'workflow', workspaceId: 'a' };
  const query = homeQueryKey(filter, { authorityKey: 'owner', hostId: 'host' });
  const item = { ...baseSnapshot.items[0], ...filter };
  const status = { ...filter, coverage: 'unavailable' as const };
  const snapshot = { ...baseSnapshot, items: [item], sources: [status] };
  const entry = { query, snapshot, savedAt: 123 };
  expect(hydrateHomeFromCache(undefined, projectHomeCacheEntry(entry)!, 123)?.snapshot).toEqual(snapshot);
  for (const mismatch of [
    { ...snapshot, items: [{ ...item, workspaceId: 'b' }] },
    { ...snapshot, sources: [{ ...status, source: 'other' }] },
    { ...snapshot, recent: [{ ...item, kind: 'completed' as const, workspaceId: 'b' }] },
  ]) {
    const corrupt = { ...entry, snapshot: mismatch };
    expect(projectHomeCacheEntry(corrupt)).toBeUndefined();
    expect(hydrateHomeFromCache(undefined, corrupt, 123)).toBeUndefined();
  }
});
