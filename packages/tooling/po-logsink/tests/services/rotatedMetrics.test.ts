import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { LogMetricsService } from '../../src/services/LogMetricsService';
import { LogShardStore } from '../../src/services/LogShardStore';

async function fixture(done: (fn: () => Promise<void>) => void, totalBytes?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'po-rotated-metrics-'));
  const shardPath = (name: string) => join(dir, name);
  const store = new LogShardStore(
    {
      ...createNodeLogStorageHost(),
      shardPath,
      listShardFiles: () => readdir(dir),
      removeShardFile: (name: string) => rm(shardPath(name), { force: true }),
    },
    { metricsPath: shardPath('metrics.sqlite'), shardBytes: 1, totalBytes },
  );
  done(async () => {
    await store.disconnect();
    await rm(dir, { recursive: true, force: true });
  });
  return store;
}
const event = (ms: number) => ({
  timestamp: new Date(ms),
  level: 'info' as const,
  message: 'ordinary',
  service: 'test',
  workflowRunKey: 'key',
  sessionId: 'one',
});
const bounds = (start: number, end: number) => ({ startTime: new Date(start), endTime: new Date(end) });

it('merges inclusive partial edges in timestamp order and resolves workflow identity across shared buckets', async ({
  onTestFinished,
}) => {
  const store = await fixture(onTestFinished);
  const canonical = (ms: number, workflowName: string) => ({
    ...event(ms),
    message: 'workflow.run.started',
    workflowRunId: 'run',
    workflowName,
  });
  await store.insertBatch([event(0), event(1), event(900000), canonical(1800002, 'last')]);
  await store.insertBatch([event(1799999), canonical(1800001, 'early'), event(1800003)]);
  await store.withMetrics(async (storage) => {
    const metrics = new LogMetricsService(storage);
    const history = vi.spyOn(storage, 'withHistory');
    expect((await metrics.getMetrics(bounds(900000, 1799999))).totals.totalRecords).toBe(2);
    expect(history).not.toHaveBeenCalled();
    const mixed = await metrics.getMetrics(bounds(1, 1800002));
    expect(mixed.totals.totalRecords).toBe(5);
    expect(mixed.groups).toMatchObject([{ workflowRunId: 'run', workflowName: 'last' }]);
    expect(history).toHaveBeenCalledTimes(1);
    expect((await metrics.getMetrics({ ...bounds(0, 1799999), sessionId: 'one' })).totals.totalRecords).toBe(4);
  });
});

it('retains full buckets after eviction but rejects incomplete raw slices', async ({ onTestFinished }) => {
  const store = await fixture(onTestFinished, 1);
  await store.insertBatch([event(1)]);
  await store.insertBatch([event(2)]);
  await store.withMetrics(async (storage) => {
    const metrics = new LogMetricsService(storage);
    expect((await metrics.getMetrics(bounds(0, 899999))).totals.totalRecords).toBe(2);
    await expect(metrics.getMetrics(bounds(1, 2))).rejects.toThrow('Incomplete raw history');
  });
});
