import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { it, expect, vi } from 'vitest';

import { createNodeLogShardHost, createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { LogMetricsService } from '../../src/services/LogMetricsService';
import { LogQueryService } from '../../src/services/LogQueryService';
import { LogSearchService } from '../../src/services/LogSearchService';
import { LogShardStore } from '../../src/services/LogShardStore';
import { LogStorageService } from '../../src/services/LogStorageService';
import { LogUsageService } from '../../src/services/LogUsageService';

function summary(values: number[]) {
  values.sort((a, b) => a - b);
  const quantile = (p: number) => Number(values[Math.ceil(values.length * p) - 1]?.toFixed(3));
  return { median: quantile(0.5), p95: quantile(0.95) };
}

it.runIf(process.env.PO_LOG_BENCH === 'full' || process.env.PO_LOG_BENCH === 'smoke')(
  'profiles disposable raw reads and writes',
  async () => {
    const rows = process.env.PO_LOG_BENCH === 'full' ? 2_000_000 : 4000;
    const dir = mkdtempSync(join(tmpdir(), 'po-benchmark-'));
    const path = join(dir, 'synthetic.sqlite');
    const storage = new LogStorageService({ ...createNodeLogStorageHost(), rollups: { read: true } });
    try {
      await storage.initializeDatabase(path);
      const db = storage.getSqliteClient();
      const locks: number[] = [];
      let acquired = 0;
      const execute = db.exec.bind(db);
      db.exec = (sql) => {
        execute(sql);
        if (sql === 'BEGIN IMMEDIATE') acquired = performance.now();
        if (sql === 'COMMIT') locks.push(performance.now() - acquired);
      };
      const rates: number[] = [];
      const times: number[] = [];
      for (let start = 0; start < rows; start += 2000) {
        const batch = syntheticBatch(start);
        const before = performance.now();
        await storage.insertBatch(batch);
        const ms = performance.now() - before;
        rates.push((batch.length * 1000) / ms);
        times.push(ms);
      }
      expect(db.prepare('SELECT COUNT(*) AS n FROM logs').get()).toMatchObject({ n: rows });
      console.log({
        rows,
        node: process.version,
        recordsPerSecond: summary(rates),
        lockMs: summary(locks),
        batchMs: summary(times),
        liveBytes: await storage.getLiveDataBytes(),
        rollupBytes: db.prepare("SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name GLOB 'log_*'").get()?.bytes,
        walBytes: statSync(path + '-wal').size,
      });
      db.exec = execute;
      const endTime = new Date(Date.UTC(2026, 0, 1) + (rows / 2) * 1000 - 1);
      const query = new LogQueryService(storage);
      const search = new LogSearchService(storage);
      const prepare = vi.spyOn(db, 'prepare');
      const exec = vi.spyOn(db, 'exec');
      async function measure(label: string, read: () => Promise<unknown>) {
        const latency: number[] = [];
        const statements: number[] = [];
        const counts: number[] = [];
        for (let i = 0; i < 5; i++) {
          prepare.mockClear();
          exec.mockClear();
          const before = performance.now();
          await read();
          latency.push(performance.now() - before);
          statements.push(prepare.mock.calls.length + exec.mock.calls.length);
          counts.push(prepare.mock.calls.filter(([sql]) => /count\s*\(\*/i.test(sql)).length);
        }
        console.log(
          label,
          JSON.stringify({ ms: summary(latency), sqlCalls: summary(statements), counts: summary(counts) }),
        );
      }
      await measure('structured', () => query.queryLogs({ order: 'desc', limit: 25, endTime }));
      for (const text of ['po', 'resources', 'error', 'absentterm'])
        await measure(text, () => search.searchLogsPaginated(text, { endTime }, 25));
      await measure('missing-session', () => search.searchLogsPaginated('po', { sessionId: 'absent', endTime }, 25));
      const reference = new Map<string, unknown>();
      async function report(label: string, read: () => Promise<unknown>) {
        let last: unknown;
        await measure(label, async () => {
          last = await read();
        });
        // Compare one full result per mode without charging assertions to the sample.
        const stable = JSON.parse(JSON.stringify(last, (key, value) => (key === 'generatedAt' ? undefined : value)));
        if (reference.has(label)) expect(stable).toStrictEqual(reference.get(label));
        else reference.set(label, stable);
      }
      for (const mode of ['covered', 'mixed', 'raw']) {
        if (mode === 'mixed')
          db.exec('UPDATE log_rollup_coverage SET dirty=1 WHERE granularity=15 AND bucket_start%9000000=0');
        if (mode === 'raw') db.exec('UPDATE log_rollup_coverage SET dirty=1 WHERE granularity=15');
        console.log(mode);
        await report('stats', () => query.getStatistics());
        await report('services', () => query.getActiveServices());
        await report('metrics', () => new LogMetricsService(storage).getMetrics());
        await report('usage', () => new LogUsageService(storage).getUsage());
      }
    } finally {
      vi.restoreAllMocks();
      await storage.disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  3600000,
);

it.runIf(process.env.PO_LOG_BENCH === 'backfill')(
  'benchmarks recent-first backfill with interleaved writes',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'po-backfill-'));
    const path = join(dir, 'synthetic.sqlite');
    const legacy = new LogStorageService(createNodeLogStorageHost());
    const storage = new LogStorageService({ ...createNodeLogStorageHost(), rollups: { read: true } });
    try {
      await legacy.initializeDatabase(path);
      const db = legacy.getSqliteClient();
      db.exec(`WITH RECURSIVE series(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM series WHERE i<1999999)
 INSERT INTO logs(id,timestamp,level,service,message,created_at) SELECT i,i*10,'info','test','backfill',i*10 FROM series`);
      await legacy.disconnect();
      await storage.initializeDatabase(path);
      const writer = storage.getSqliteClient();
      const state = writer.prepare('SELECT backfill_complete FROM log_rollup_state');
      const batch = Array.from({ length: 100 }, () => ({
        message: 'foreground',
        service: 'test',
        level: 'info' as const,
        timestamp: new Date(25000000),
      }));
      const rates: number[] = [];
      const baseline: number[] = [];
      const write = async (samples: number[]) => {
        const before = performance.now();
        await storage.insertBatch(batch);
        samples.push(performance.now() - before);
      };
      for (let i = 0; i < 10; i++) await write(baseline);
      const start = performance.now();
      let next = start + 3000;
      while (!state.get()?.backfill_complete) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (performance.now() > next) {
          await write(rates);
          next = performance.now() + 3000;
        }
        if (performance.now() - start > 600000) throw new Error('Backfill did not finish');
      }
      const elapsedMs = performance.now() - start;
      expect(
        writer.prepare('SELECT SUM(records) n FROM log_stats_15m WHERE bucket_start<25000000-900000').get()?.n,
      ).toBe(2000000);
      console.log({
        elapsedMs,
        rowsPerSecond: 2000000000 / elapsedMs,
        baselineWriteMs: summary(baseline),
        concurrentWriteMs: summary(rates),
        writes: rates.length,
      });
    } finally {
      await legacy.disconnect();
      await storage.disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  900000,
);

function syntheticBatch(start: number) {
  const batch = Array.from({ length: 2000 }, (_, offset) => {
    const i = start + offset;
    return {
      id: String(i),
      timestamp: new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 2) * 1000),
      level: i % 100 === 0 ? ('error' as const) : ('info' as const),
      service: 'service-' + (i % 8),
      sessionId: 'session-' + (i % 500),
      signalType: i % 17 === 1 ? ('span' as const) : ('log' as const),
      message:
        i % 100 === 0 ? 'po error' : i % 10 === 0 ? 'po resources' : i % 37 === 0 ? 'po.tool_result' : 'po event',
      metadata: i % 37 === 0 ? { 'tool.name': 'exec' } : undefined,
    };
  });
  return batch;
}
it.runIf(process.env.PO_LOG_BENCH === 'rotation')(
  'profiles physical rotation and shared metrics across 2M events',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'po-rotation-'));
    const metricsPath = join(dir, 'metrics.sqlite');
    const host = createNodeLogShardHost(dir);
    const store = new LogShardStore(host, { metricsPath, shardBytes: 250_000_000 });
    try {
      const rates: number[] = [];
      for (let start = 0; start < 2_000_000; start += 2000) {
        const batch = syntheticBatch(start);
        const before = performance.now();
        await store.insertBatch(batch);
        rates.push(2000000 / (performance.now() - before));
      }
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const before = performance.now();
        const report = await store.withMetrics((reader) => new LogMetricsService(reader).getMetrics());
        times.push(performance.now() - before);
        expect(report.totals.totalRecords).toBe(2000000);
      }
      const names = (await host.listShardFiles())
        .filter((n) => n.startsWith('po-raw-') && n.endsWith('.sqlite'))
        .sort();
      expect(names.length).toBeGreaterThan(1);
      const sizes = names.map((n) => statSync(host.shardPath(n)).size);
      console.log({
        rawBytes: sizes,
        metricsBytes: statSync(metricsPath).size,
        recordsPerSecond: summary(rates),
        metricsMs: summary(times),
      });
    } finally {
      await store.disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  900000,
);
