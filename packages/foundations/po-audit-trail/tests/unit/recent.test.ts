import type { AuditStoreMutation } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRecentCache } from '../../src/services/auditStore/recent';

const resource = { kind: 'workspace.file', scope: 'ws', id: 'app.ts' };
const query = { partition: 'alpha', resource, limit: 20 };
function mutation(id: string): AuditStoreMutation {
  return {
    partition: 'alpha',
    mutationKey: id,
    entryId: id,
    resource,
    actor: { kind: 'unknown' },
    action: 'update',
    producer: 'test',
    occurredAt: Date.now(),
  };
}

describe('recent audit mutations', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares a cold read and starts a fresh TTL when the result arrives, not when it was requested', async () => {
    vi.useFakeTimers();
    const cache = createRecentCache();
    const load = vi.fn(async () => ({ entries: [mutation('db')] }));
    const reads = Promise.all(Array.from({ length: 20 }, () => cache.lookup(query, load)));
    vi.advanceTimersByTime(3000);
    const results = await reads;
    expect(load).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledWith({ ...query, limit: 10 });
    expect(results[0]?.entries[0]).not.toBe(results[1]?.entries[0]);
    vi.advanceTimersByTime(59_999);
    expect((await cache.lookup(query, load)).entries[0]?.entryId).toBe('db');
    expect(load).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    await cache.lookup(query, load);
    await cache.lookup(query, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('stores empty windows briefly, but never treats a failure as a negative result', async () => {
    vi.useFakeTimers();
    const cache = createRecentCache();
    const load = vi.fn(async () => ({ entries: [] })).mockRejectedValueOnce(new Error('offline'));
    await expect(cache.lookup(query, load)).rejects.toThrow('offline');
    await cache.lookup(query, load);
    await cache.lookup(query, load);
    expect(load).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(59_999);
    await cache.lookup(query, load);
    expect(load).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await cache.lookup(query, load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('never resurrects a purged window or overwrites a newer local write during a refill', async () => {
    const cache = createRecentCache();
    const load = async () => ({ entries: [mutation('old')] });
    const first = cache.lookup(query, load);
    cache.invalidate();
    expect(await first).toEqual({ entries: [] });
    const second = cache.lookup(query, load);
    cache.record(mutation('new'));
    expect((await second).entries.map((e) => e.entryId)).toEqual(['new']);
  });

  it('redacts previous paths and stops a refill at the latest lifecycle boundary', async () => {
    const cache = createRecentCache();
    const page = await cache.lookup(query, async () => ({
      entries: [
        mutation('new'),
        { ...mutation('move'), action: 'move', previousResource: { ...resource, id: 'private' } },
        mutation('old'),
      ],
    }));
    expect(page.entries.map((e) => e.entryId)).toEqual(['new', 'move']);
    expect(page.entries[1]).not.toHaveProperty('previousResource');
  });

  it('keeps a moved-away source empty instead of reloading stale history', async () => {
    const cache = createRecentCache();
    const load = vi.fn(async () => ({ entries: [mutation('old')] }));
    await cache.lookup(query, load);
    cache.record({
      ...mutation('move'),
      resource: { ...resource, id: 'next.ts' },
      previousResource: resource,
      action: 'move',
    });
    expect(await cache.lookup(query, load)).toEqual({ entries: [] });
    expect(load).toHaveBeenCalledOnce();
  });

  it('expires individual local mutations after 60 seconds without refreshing on retries', () => {
    vi.useFakeTimers();
    const { record, recent } = createRecentCache();
    expect(recent(query)).toEqual({ entries: [] });
    record(mutation('one'));
    vi.advanceTimersByTime(59_999);
    record(mutation('two'));
    record(mutation('one'));
    expect(recent(query).entries.map((e) => e.entryId)).toEqual(['two', 'one']);
    vi.advanceTimersByTime(1);
    expect(recent(query).entries.map((e) => e.entryId)).toEqual(['two']);
  });

  it('detaches nested data and omits previous resources and store fields', () => {
    const { record, recent } = createRecentCache();
    const input = { ...mutation('one'), previousResource: { ...resource, id: 'secret' } };
    record(input);
    const first = recent(query).entries[0];
    expect(first?.resource).not.toBe(resource);
    expect(first?.actor).not.toBe(recent(query).entries[0]?.actor);
    for (const field of ['previousResource', 'partition', 'mutationKey']) expect(first).not.toHaveProperty(field);
  });

  it('keeps separators in scope and id distinct', () => {
    const { record, recent } = createRecentCache();
    record({ ...mutation('one'), resource: { ...resource, scope: 'ws:a' } });
    expect(recent({ ...query, resource: { ...resource, id: 'a:app.ts' } }).entries).toEqual([]);
  });

  it('isolates partitions and canonical references, ignores cursors and clears all windows', () => {
    const { record, recent, invalidate } = createRecentCache();
    record(mutation('one'));
    expect(recent({ ...query, partition: 'beta' }).entries).toEqual([]);
    expect(recent({ ...query, resource: { ...resource, scope: 'other' } }).entries).toEqual([]);
    expect(recent({ ...query, cursor: 'next' }).entries).toEqual([]);
    expect(recent({ ...query, resource: { id: 'app.ts', scope: 'ws', kind: 'workspace.file' } }).entries).toHaveLength(
      1,
    );
    record({ ...mutation('one'), partition: 'beta' });
    expect(recent({ ...query, partition: 'beta' }).entries).toHaveLength(1);
    invalidate();
    expect(recent(query).entries).toEqual([]);
    expect(recent({ ...query, partition: 'beta' }).entries).toEqual([]);
  });

  it.each(['create', 'copy', 'move', 'delete'] as const)('cuts older lifecycle on %s', (action) => {
    const { record, recent } = createRecentCache();
    const source = { ...resource, id: 'source' };
    record({ ...mutation('old'), resource: source });
    record(mutation('old'));
    record({ ...mutation('new'), action, previousResource: source });
    record(mutation('old'));
    expect(recent(query).entries.map((e) => e.entryId)).toEqual(['new']);
    expect(recent({ ...query, resource: source }).entries).toHaveLength(action === 'move' ? 0 : 1);
  });

  it('bounds local storage and returns at most ten newest mutations per resource', () => {
    vi.useFakeTimers();
    const { record, recent } = createRecentCache();
    record({ ...mutation('first'), partition: 'beta' });
    for (let i = 0; i < 512; i++) record(mutation(String(i)));
    expect(recent({ ...query, partition: 'beta' }).entries).toEqual([]);
    expect(recent(query).entries).toHaveLength(10);
    expect(recent({ ...query, limit: 2 }).entries.map((e) => e.entryId)).toEqual(['511', '510']);
  });
});
