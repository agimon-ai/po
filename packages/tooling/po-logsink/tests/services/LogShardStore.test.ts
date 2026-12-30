import { mkdtemp, readdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { it, expect, vi } from 'vitest';

import { createAsyncLogQueryReader } from '../../src/api/queries';
import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { LogMetricsService } from '../../src/services/LogMetricsService';
import { LogQueryService } from '../../src/services/LogQueryService';
import { LogShardStore, type LogShardOptions } from '../../src/services/LogShardStore';
import { LogUsageService } from '../../src/services/LogUsageService';

const log = (message: string) => ({ message, level: 'info' as const, service: 'test', timestamp: new Date() });
async function fixture(done: (fn: () => Promise<void>) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'po-shards-'));
  const shardPath = (name: string) => join(dir, name);
  const base = createNodeLogStorageHost();
  const host = {
    ...base,
    openDatabase: vi.fn(base.openDatabase),
    shardPath,
    listShardFiles: () => readdir(dir),
    removeShardFile: (name: string) => rm(shardPath(name), { force: true }),
  };
  const stores: LogShardStore[] = [];
  done(async () => {
    for (const store of stores) await store.disconnect();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    host,
    open(options: LogShardOptions = {}) {
      const store = new LogShardStore(host, options);
      stores.push(store);
      return store;
    },
  };
}

it('serializes whole batches and opens only the recovered head unless history is requested', async ({
  onTestFinished,
}) => {
  const { host, open } = await fixture(onTestFinished);
  const store = open({ shardBytes: 1 });
  expect(await store.withHead(async (head) => head)).toBeUndefined();
  await Promise.all([store.insertBatch([log('a'), log('b')]), store.insertBatch([log('c')])]);
  await store.disconnect();
  const restarted = open();
  host.openDatabase.mockClear();
  await restarted.withHead(async (head) => expect((await head!.queryLogs()).map((row) => row.message)).toEqual(['c']));
  expect(host.openDatabase).toHaveBeenCalledTimes(1);
  await restarted.insertBatch([log('d')]);
  await restarted.withReaders(async (readers) => {
    expect(
      await Promise.all(readers.map(async (reader) => (await reader.queryLogs()).map((row) => row.message).sort())),
    ).toEqual([
      ['c', 'd'],
      ['a', 'b'],
    ]);
  });
});

it('pins readers through callback failure and evicts only closed owned files', async ({ onTestFinished }) => {
  const { host, open } = await fixture(onTestFinished);
  const legacy = host.shardPath('logs.sqlite');
  await writeFile(legacy, 'untouched');
  const orphan = 'po-raw-0000000000000000.sqlite-wal';
  await writeFile(host.shardPath(orphan), 'stale');
  const store = open({ totalBytes: 1 });
  await store.insertBatch([log('a')]);
  let pending: Promise<unknown> | undefined;
  await expect(
    store.withReaders(async (readers) => {
      pending = store.insertBatch([log('b')]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await readers[0].queryLogs())[0].message).toBe('a');
      expect(await host.listShardFiles()).not.toContain('po-raw-0000000000000002.sqlite');
      throw new Error('reader failed');
    }),
  ).rejects.toThrow('reader failed');
  await pending;
  expect(await host.listShardFiles()).not.toContain(orphan);
  expect((await host.listShardFiles()).filter((n) => n.startsWith('po-raw-0000000000000001'))).toEqual([]);
  expect(await readFile(legacy, 'utf8')).toBe('untouched');
});

it('counts active WAL against the total and removes the oldest shard first', async ({ onTestFinished }) => {
  const { host, open } = await fixture(onTestFinished);
  const store = open({ shardBytes: 1 });
  for (const message of ['a', 'b', 'c']) await store.insertBatch([log(message)]);
  const names = (await host.listShardFiles()).filter((n) => n.endsWith('.sqlite')).sort();
  await store.disconnect();
  const sizes = await Promise.all(names.map((n) => stat(host.shardPath(n))));
  const reopened = open({ totalBytes: sizes.reduce((sum, s) => sum + s.size, 0) + 32768 });
  await reopened.insertBatch([log('d')]);
  expect((await stat(host.shardPath(names[2] + '-wal'))).size).toBeGreaterThan(0);
  const files = await host.listShardFiles();
  expect(files).not.toContain(names[0]);
  expect(files).toContain(names[1]);
  expect(files).toContain(names[2]);
});

it('keeps aggregate counters across rotation and rolls back failures in either file', async ({ onTestFinished }) => {
  const { host, open } = await fixture(onTestFinished);
  const metricsPath = host.shardPath('metrics.sqlite');
  const store = open({ metricsPath, shardBytes: 1 });
  const event = { ...log('ordinary'), timestamp: new Date(0) };
  await store.insertBatch([event]);
  await store.insertBatch([event, event]);
  await store.disconnect();
  const report = await store.withMetrics((reader) => new LogMetricsService(reader).getMetrics());
  expect(report.totals.totalRecords).toBe(3);
  const db = host.openDatabase(metricsPath);
  try {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='logs'").get()).toBeUndefined();
    expect(db.prepare('SELECT records FROM log_metrics_15m').get()?.records).toBe(3);
    db.exec("CREATE TRIGGER fault BEFORE INSERT ON log_metrics_15m BEGIN SELECT RAISE(ABORT,'fold fault'); END");
  } finally {
    db.close();
  }
  const recovered = open({ metricsPath });
  await expect(recovered.insertBatch([log('rollback')])).rejects.toThrow('fold fault');
  await recovered.withHead(async (head) => {
    expect(await head!.queryLogs()).toHaveLength(2);
    expect(
      head!.getSqliteClient().prepare("SELECT name FROM sqlite_master WHERE name='log_metrics_15m'").get(),
    ).toBeUndefined();
  });
});

it('merges rotated stats and service edges once before pagination and keeps session filters raw', async ({
  onTestFinished,
}) => {
  const { host, open } = await fixture(onTestFinished);
  const store = open({ metricsPath: host.shardPath('metrics.sqlite'), shardBytes: 1 });
  const width = 900000;
  const event = (time: number, service: string, sessionId = 'mine') => ({
    ...log('event'),
    timestamp: new Date(time),
    service,
    sessionId,
  });
  await store.insertBatch([event(0, 'before'), event(1, 'a'), event(width, 'b'), event(2 * width, 'c', 'other')]);
  await store.insertBatch([event(1, 'a'), event(2 * width + 1, 'after')]);
  await store.withMetrics(async (reader) => {
    const history = vi.spyOn(reader, 'withHistory');
    const query = new LogQueryService(reader);
    expect(await query.getActiveServices()).toEqual(['a', 'after', 'b', 'before', 'c']);
    expect(await query.getStatistics(undefined, 'level')).toEqual([{ service: '', level: 'info', count: 6 }]);
    expect(history).not.toHaveBeenCalled();
    const scope = { startTime: new Date(1), endTime: new Date(2 * width) };
    expect(await query.getStatistics(undefined, 'both', 'all', scope)).toEqual([
      { service: 'a', level: 'info', count: 2 },
      { service: 'b', level: 'info', count: 1 },
      { service: 'c', level: 'info', count: 1 },
    ]);
    expect(await query.getActiveServices({ ...scope, offset: 1 }, 2)).toEqual(['b', 'c']);
    const mine = { ...scope, sessionId: 'mine' };
    expect(await query.getActiveServices(mine)).toEqual(['a', 'b']);
    expect(await query.getStatistics(undefined, 'level', 'all', mine)).toEqual([
      { service: '', level: 'info', count: 3 },
    ]);
  });
});

it('merges rotated usage edges with shared interiors once and keeps the session filter', async ({ onTestFinished }) => {
  const { host, open } = await fixture(onTestFinished);
  const store = open({ metricsPath: host.shardPath('metrics.sqlite'), shardBytes: 1 });
  const width = 900000;
  const event = (ms: number, sessionId = 'mine') => ({
    ...log('po_codemode.member_call'),
    timestamp: new Date(ms),
    sessionId,
    metadata: { operation: 'read', outcome: 'ok' },
  });
  await store.insertBatch([event(0), event(1), event(1, 'other'), event(width)]);
  await store.insertBatch([event(width, 'other'), event(width * 2), event(width * 2 + 1)]);
  await store.withMetrics(async (reader) => {
    const usage = new LogUsageService(reader);
    const history = vi.spyOn(reader, 'withHistory');
    const sessionId = 'mine';
    expect((await usage.getUsage({ sessionId })).items).toMatchObject([{ calls: 5, sessions: 1 }]);
    expect(history).not.toHaveBeenCalled();
    const report = await usage.getUsage({ sessionId, startTime: new Date(1), endTime: new Date(width * 2) });
    expect(history).toHaveBeenCalledTimes(1);
    expect(report.items).toMatchObject([{ calls: 3, sessions: 1, lastUsed: new Date(width * 2).toISOString() }]);
  });
});

it('refreshes a running query worker after rotation without widening searches', async ({ onTestFinished }) => {
  const { host, open } = await fixture(onTestFinished);
  const metricsPath = host.shardPath('metrics.sqlite');
  const store = open({ metricsPath, shardBytes: 1 });
  const reader = createAsyncLogQueryReader({
    workerFactory: (_, options) => new Worker(new URL('../../dist/api/queryWorker.mjs', import.meta.url), options),
    dbPath: host.shardPath('unused.db'),
    rotation: { shardDirectory: host.shardPath(''), metricsPath },
  });
  try {
    await store.insertBatch([log('before')]);
    expect((await reader.search({})).count).toBe(1);
    await store.insertBatch([log('after'), log('after')]);
    expect((await reader.search({})).count).toBe(2);
    expect((await reader.metrics({ period: 'all' })).totals.totalRecords).toBe(3);
  } finally {
    await reader.close();
  }
});
