import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost.js';
import { LogStorageService } from '../../src/services/LogStorageService.js';
import { MetricPointService, type MetricPointInput } from '../../src/services/MetricPointService.js';

const BASE_TIME = new Date('2026-08-12T20:00:00.000Z');
const storageHost = createNodeLogStorageHost();

function processPoint(overrides: Partial<MetricPointInput>): MetricPointInput {
  return {
    timestamp: BASE_TIME,
    service: 'host',
    metric: 'process.cpu.percent',
    value: 1,
    unit: 'percent',
    pid: 100,
    attributes: { command: 'node worker.js', processStartedAt: 'Wed 12 Aug 19:00:00 2026' },
    ...overrides,
  };
}

describe('MetricPointService', () => {
  let storage: LogStorageService;
  let service: MetricPointService;

  beforeEach(async () => {
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    service = new MetricPointService(storage);
  });

  afterEach(async () => {
    await storage.disconnect();
  });

  it('applies the top limit independently to each metric', async () => {
    await service.record([
      processPoint({ pid: 1, metric: 'process.cpu.percent', value: 90 }),
      processPoint({ pid: 2, metric: 'process.cpu.percent', value: 80 }),
      processPoint({ pid: 1, metric: 'process.memory.rss', value: 1_000, unit: 'bytes' }),
      processPoint({ pid: 2, metric: 'process.memory.rss', value: 2_000, unit: 'bytes' }),
    ]);

    const rows = await service.summarize({
      metrics: ['process.cpu.percent', 'process.memory.rss'],
      limit: 1,
    });

    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.metric === 'process.cpu.percent')?.pid).toBe(1);
    expect(rows.find((row) => row.metric === 'process.memory.rss')?.pid).toBe(2);
  });

  it('keeps recycled process instances separate when a pid is reused', async () => {
    await service.record([
      processPoint({
        pid: 42,
        value: 90,
        attributes: { command: 'node old.js', processStartedAt: 'Wed 12 Aug 18:00:00 2026' },
      }),
      processPoint({
        timestamp: new Date(BASE_TIME.getTime() + 1_000),
        pid: 42,
        value: 10,
        attributes: { command: 'node new.js', processStartedAt: 'Wed 12 Aug 19:00:00 2026' },
      }),
    ]);

    const rows = await service.summarize({ metrics: ['process.cpu.percent'], limit: 10 });

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.attributes?.processStartedAt)).toEqual([
      'Wed 12 Aug 18:00:00 2026',
      'Wed 12 Aug 19:00:00 2026',
    ]);
  });

  it('chooses latest values only from inside the requested window', async () => {
    await service.record([
      processPoint({ timestamp: new Date(BASE_TIME.getTime() - 60_000), value: 99 }),
      processPoint({ timestamp: BASE_TIME, value: 5 }),
    ]);

    const [row] = await service.summarize({
      since: new Date(BASE_TIME.getTime() - 1_000),
      metrics: ['process.cpu.percent'],
    });

    expect(row?.max).toBe(5);
    expect(row?.latest).toBe(5);
    expect(row?.samples).toBe(1);
  });

  it('can exclude host process metrics from runtime summaries', async () => {
    await service.record([
      processPoint({}),
      {
        timestamp: BASE_TIME,
        service: 'api',
        metric: 'runtime.event_loop.delay',
        value: 12,
        unit: 'milliseconds',
      },
    ]);

    const rows = await service.summarize({
      excludeMetrics: ['process.cpu.percent', 'process.memory.rss'],
    });

    expect(rows.map((row) => row.metric)).toEqual(['runtime.event_loop.delay']);
  });
});
