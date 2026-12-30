import { readFileSync } from 'node:fs';

import { it, expect, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { LogMetricsService } from '../../src/services/LogMetricsService';
import { LogQueryService } from '../../src/services/LogQueryService';
import { LogSearchService } from '../../src/services/LogSearchService';
import { LogStorageService } from '../../src/services/LogStorageService';
import { LogUsageService } from '../../src/services/LogUsageService';
import { baselineLogs } from './fixture';

it('preserves exact retained raw outputs including late arrivals and local timelines', async () => {
  const storage = new LogStorageService(createNodeLogStorageHost());
  try {
    await storage.initializeDatabase(':memory:', true);
    expect(
      storage
        .getSqliteClient()
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%rollup%'")
        .all(),
    ).toEqual([]);
    const logs = baselineLogs();
    await storage.insertBatch(logs.slice(0, -2));
    await storage.insertBatch(logs.slice(-2));
    expect(await storage.deleteOldestEntries(1)).toBe(1);
    const query = new LogQueryService(storage);
    const usage = new LogUsageService(storage);
    const metrics = new LogMetricsService(storage);
    vi.stubEnv('TZ', 'UTC');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-09T00:00:00Z'));
    const report = await metrics.getMetrics({}, { bucket: 'hour' });
    const auxiliary = await usage.getAuxiliaryUsage();
    expect(auxiliary.reconciliation.deduplicatedAuthoritativeRecords).toBe(1);
    const outputs = {
      structured: await query.queryLogs({ limit: 4, order: 'desc', includeTotal: true }),
      fts: await new LogSearchService(storage).searchLogsPaginated('resources', {
        order: 'relevance',
        includeTotal: true,
      }),
      stats: await query.getStatistics(undefined, 'both', 'all'),
      services: await query.getActiveServices(),
      metrics: report,
      usage: await usage.getUsage(),
      auxiliary,
    };
    const expected = JSON.parse(readFileSync(new URL('./raw.json', import.meta.url), 'utf8'));
    const { structured, fts, ...reports } = outputs;
    expect(
      JSON.parse(
        JSON.stringify({
          ...reports,
          structured: { logs: structured.logs, total: structured.total },
          fts: { results: fts.results.map(({ snippet: _snippet, ...result }) => result), total: fts.total },
        }),
      ),
    ).toStrictEqual(expected);
    const folded = new LogStorageService({ ...createNodeLogStorageHost(), rollups: { read: true } });
    try {
      await folded.initializeDatabase(':memory:', true);
      await folded.insertBatch(logs.slice(0, -2));
      for (const row of logs.slice(-2)) await folded.insertLog(row);
      await folded.deleteOldestEntries(1);
      const foldedQuery = new LogQueryService(folded);
      expect(await foldedQuery.getStatistics(undefined, 'both', 'all')).toStrictEqual(outputs.stats);
      expect(await foldedQuery.getActiveServices()).toStrictEqual(outputs.services);
      expect(await new LogUsageService(folded).getUsage()).toStrictEqual(outputs.usage);
      const compact = new LogMetricsService(folded);
      expect(await compact.getMetrics({}, { bucket: 'hour' })).toStrictEqual(report);
      for (const zone of ['America/New_York', 'Asia/Kolkata', 'Asia/Kathmandu']) {
        vi.stubEnv('TZ', zone);
        const { timeline } = await metrics.getMetrics({}, { bucket: 'hour' });
        expect((await compact.getMetrics({}, { bucket: 'hour' })).timeline).toStrictEqual(timeline);
        expect(
          timeline.map(({ bucketStart, label, totalRecords }) => ({ bucketStart, label, totalRecords })),
        ).toMatchSnapshot(zone);
      }
    } finally {
      await folded.disconnect();
    }
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await storage.disconnect();
  }
});
