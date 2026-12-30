import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost.js';
import { LogStorageService } from '../../src/services/LogStorageService.js';
import { searchShards } from '../../src/services/shardQueries.js';

describe('chronological shard search', () => {
  const shards: LogStorageService[] = [];
  const scope = {
    sessionId: 'one',
    service: ['svc'],
    startTime: new Date(0).toISOString(),
    endTime: new Date(10000).toISOString(),
  };
  beforeEach(async () => {
    for (const generation of ['new', 'old']) {
      const storage = new LogStorageService(createNodeLogStorageHost());
      await storage.initializeDatabase(':memory:', true);
      shards.push(storage);
      const insert = storage
        .getSqliteClient()
        .prepare(
          'INSERT INTO logs(id,timestamp,level,message,service,session_id,created_at) VALUES (?, ?, ?, ?, ?, ?, 0)',
        );
      for (const [i, time] of [5, generation === 'new' ? 1 : 9, 5].entries())
        insert.run(generation + i, time, 'info', 'needle', 'svc', 'one');
      insert.run('excluded', 10, 'info', 'needle', 'svc', 'other');
      insert.run('other', 11, 'info', 'needle', 'other', 'one');
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const storage of shards.splice(0)) await storage.disconnect();
  });
  it.each([undefined, 'needle'])('merges late arrivals and ties in both directions for %s', async (query) => {
    const expected = ['old1', 'new2', 'new0', 'old2', 'old0', 'new1'];
    for (const order of ['desc', 'asc'] as const) {
      const input = { ...scope, query, order, limit: 3 };
      const first = await searchShards(shards, input);
      expect(first).not.toHaveProperty('total');
      expect(first.pagination.nextOffset).toBe(3);
      const last = await searchShards(shards, { ...input, offset: 3, includeTotal: true });
      expect(last).toMatchObject({ total: 6, truncated: true, pagination: { hasMore: false, nextOffset: null } });
      expect([...first.results, ...last.results].map((r) => r.id)).toEqual(
        order === 'desc' ? expected : [...expected].reverse(),
      );
    }
  });
  it.each([undefined, 'needle'])('refills beyond the local page cap for %s', async (query) => {
    shards[1]
      .getSqliteClient()
      .exec(
        "WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<1002) INSERT INTO logs(id,timestamp,level,message,service,session_id,created_at) SELECT i,i+100,'info','needle','svc','one',0 FROM r",
      );
    const page = await searchShards(shards, { ...scope, query, offset: 1001, limit: 2, includeTotal: true });
    expect(page.total).toBe(1008);
    expect(page.results.map((r) => r.id)).toEqual(['1', 'old1']);
    expect(page.pagination.nextOffset).toBe(1003);
  });
  it('requires both bounds and distinguishes empty and skipped results', async () => {
    await expect(searchShards(shards, { ...scope, startTime: '' })).rejects.toThrow('requires');
    await expect(searchShards(shards, { ...scope, endTime: '' })).rejects.toThrow('requires');
    expect(await searchShards(shards, { ...scope, offset: 20 })).toMatchObject({
      truncated: true,
      results: [],
      window: { endTime: scope.endTime },
    });
    expect(await searchShards(shards, { ...scope, query: 'missing', offset: 20 })).toMatchObject({
      truncated: false,
      results: [],
    });
  });
  it('rejects relevance and stops between shards', async () => {
    await expect(searchShards(shards, { ...scope, query: 'needle', order: 'relevance' })).rejects.toThrow(
      'chronological',
    );
    const controller = new AbortController();
    const second = vi.spyOn(shards[1], 'getSqliteClient');
    const page = searchShards(shards, scope, controller.signal);
    controller.abort();
    await expect(page).rejects.toThrow();
    expect(second).not.toHaveBeenCalled();
  });
});
