import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Layer } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { createNodeLogSinkHost, createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { createContainer, LogSinkHostTag, LogStorageServiceTag } from '../../src/container/index';
import { LogMetricsService } from '../../src/services/LogMetricsService';
import { LogRetentionService } from '../../src/services/LogRetentionService';
import { initializeRollups, probeRollups } from '../../src/services/LogRollupService';
import { reportSegments } from '../../src/services/LogRollupService.js';
import { LogStorageService } from '../../src/services/LogStorageService';

const storageHost = createNodeLogStorageHost();

describe('LogStorageService', () => {
  let storage: LogStorageService;
  let reader: LogStorageService | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    await reader?.disconnect();
    await storage?.disconnect();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    reader = undefined;
    tempDir = undefined;
  });

  const enabled = { ...storageHost, rollups: { read: true } };

  it('bounds repeated stats, metrics and weighted tool samples across many sessions', async () => {
    storage = new LogStorageService(enabled);
    await storage.initializeDatabase('', true);
    const db = storage.getSqliteClient();
    const event = {
      level: 'info' as const,
      service: 'test',
      message: 'model_proxy.tool_token_sample',
      metadata: {
        'model_proxy.tool.name': 'Read',
        'model_proxy.token_attribution': 'toolCallTurn',
        'gen_ai.usage.input_tokens': 20,
        'gen_ai.usage.output_tokens': 4,
      },
      timestamp: new Date(2),
    };
    await storage.insertBatch(Array.from({ length: 1024 }, (_, i) => ({ ...event, sessionId: 'session-' + i })));
    await storage.insertBatch(['first', 'tied'].map((sessionId) => ({ ...event, sessionId, timestamp: new Date(1) })));
    expect(db.prepare('SELECT records FROM log_stats_15m').all()).toEqual([{ records: 1026 }]);
    expect(db.prepare('SELECT records,session_id FROM log_metrics_15m').all()).toEqual([
      { records: 1026, session_id: 'first' },
    ]);
    expect(db.prepare('SELECT samples FROM log_tool_samples_15m').all()).toEqual([{ samples: 1026 }]);
    const metrics = new LogMetricsService(storage);
    const compact = await metrics.getMetrics();
    expect(compact.tools.rows[0]?.toolCallTurn.samples).toBe(1026);
    expect((await metrics.getMetrics({ sessionId: 'session-42' })).tools.rows[0]?.toolCallTurn.samples).toBe(1);
    db.exec('UPDATE log_rollup_coverage SET dirty=1');
    expect(compact).toEqual({ ...(await metrics.getMetrics()), generatedAt: compact.generatedAt });
  });

  it('folds batch and single writes, rolls back failures and rebuilds tied cutoff buckets', async () => {
    storage = new LogStorageService(enabled);
    await storage.initializeDatabase('', true);
    const db = storage.getSqliteClient();
    const event = {
      level: 'info' as const,
      service: 'test',
      message: 'po_codemode.member_call',
      metadata: { operation: 'search', outcome: 'ok', warning_count: 2 },
      timestamp: new Date(1),
    };
    await storage.insertBatch([
      { ...event, id: 'a' },
      { ...event, id: 'b' },
    ]);
    await storage.insertLog({ ...event, id: 'c', timestamp: new Date(2) });
    expect(db.prepare('SELECT * FROM log_usage_15m').get()).toMatchObject({ calls: 3, recovered: 3, warnings: 6 });
    expect(db.prepare('SELECT * FROM log_metrics_15m').get()).toMatchObject({
      records: 3,
      first_ms: 1,
      last_ms: 2,
      first_rowid: 1,
      last_rowid: 3,
    });
    expect(db.prepare('SELECT * FROM log_time_rowid_buckets').get()).toMatchObject({
      min_rowid: 1,
      max_rowid: 3,
      row_count: 3,
    });
    await expect(storage.insertBatch([event, { ...event, id: 'a' }])).rejects.toThrow();
    db.exec("CREATE TRIGGER fail_fold BEFORE INSERT ON log_stats_15m BEGIN SELECT RAISE(ABORT,'fold fault'); END");
    await expect(storage.insertLog({ ...event, message: 'rollbackneedle' })).rejects.toThrow('fold fault');
    expect(db.prepare("SELECT rowid FROM logs_search WHERE logs_search MATCH 'rollbackneedle'").all()).toEqual([]);
    expect(db.prepare('SELECT records FROM log_stats_15m').get()?.records).toBe(3);
    expect(db.prepare('SELECT dirty FROM log_rollup_coverage').all()).toEqual([{ dirty: 0 }, { dirty: 0 }]);
    db.exec('DROP TRIGGER fail_fold');
    expect(await storage.deleteOldestEntries(1)).toBe(2);
    expect(db.prepare('SELECT * FROM log_time_rowid_buckets').get()).toMatchObject({
      min_rowid: 3,
      max_rowid: 3,
      row_count: 1,
    });
    expect(db.prepare('SELECT records FROM log_stats_15m').get()?.records).toBe(1);
    db.exec("UPDATE logs SET level='error'");
    await storage.insertLog(event);
    expect(db.prepare('SELECT dirty FROM log_rollup_coverage').all()).toEqual([{ dirty: 1 }, { dirty: 1 }]);
    await storage.deleteAllLogs();
    for (const table of [
      'log_stats_15m',
      'log_time_rowid_buckets',
      'log_metrics_15m',
      'log_usage_15m',
      'log_rollup_coverage',
    ])
      expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
    expect(db.prepare('SELECT * FROM log_rollup_state').get()?.backfill_complete).toBe(1);
  });

  it('partitions inclusive boundaries and excludes every stale bucket', async () => {
    storage = new LogStorageService(enabled);
    await storage.initializeDatabase('', true);
    const db = storage.getSqliteClient();
    const width = 900000;
    await storage.insertBatch(
      Array.from({ length: 7 }, (_, i) => ({
        level: 'info' as const,
        message: 'test',
        service: 's',
        timestamp: new Date(i * width),
      })),
    );
    db.exec(
      'UPDATE log_rollup_coverage SET dirty=1 WHERE bucket_start=2700000;UPDATE log_rollup_coverage SET fold_version=0 WHERE bucket_start=3600000',
    );
    const filters = { startTime: new Date(1), endTime: new Date(6 * width) };
    expect(reportSegments(storage, filters)).toEqual([
      { kind: 'raw', start: 1, end: width - 1 },
      { kind: 'rollup', start: width, end: 3 * width - 1 },
      { kind: 'raw', start: 3 * width, end: 5 * width - 1 },
      { kind: 'rollup', start: 5 * width, end: 6 * width - 1 },
      { kind: 'raw', start: 6 * width, end: 6 * width },
    ]);
    db.exec('UPDATE log_rollup_state SET schema_version=999');
    expect(reportSegments(storage, filters)).toEqual([{ kind: 'raw', start: 1, end: 6 * width }]);
  });
  it('only migrates opted-in writers and preserves a resumed cursor across opens', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'rollup-'));
    const path = join(tempDir, 'logs.db');
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(path);
    await storage.insertBatch([{ level: 'info', service: 'a', message: 'old', timestamp: new Date(900001) }]);
    reader = new LogStorageService(enabled);
    await reader.openReadOnlyDatabase(path);
    expect(reader.canReadRollups()).toBe(false);
    const db = storage.getSqliteClient();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'log_rollup_%'").all()).toEqual([]);
    await reader.disconnect();
    await reader.initializeDatabase(path);
    expect(reader.canReadRollups()).toBe(true);
    const state = db.prepare('SELECT * FROM log_rollup_state');
    expect(state.get()).toMatchObject({
      backfill_complete: 0,
      backfill_1m_before_ms: 960000,
      backfill_15m_before_ms: 1800000,
    });
    expect(
      JSON.stringify(
        db.prepare('EXPLAIN QUERY PLAN SELECT MAX(timestamp) FROM logs INDEXED BY logs_timestamp_idx').all(),
      ),
    ).toContain('SEARCH logs USING COVERING INDEX');
    db.exec('UPDATE log_rollup_state SET backfill_1m_before_ms=42');
    await reader.disconnect();
    await reader.openReadOnlyDatabase(path);
    expect(reader.canReadRollups()).toBe(true);
    expect(initializeRollups(db)).toBe(true);
    expect(state.get()?.backfill_1m_before_ms).toBe(42);
    db.exec('UPDATE log_rollup_state SET schema_version=99');
    expect(initializeRollups(db)).toBe(false);
    expect(probeRollups(db)).toBe(false);
    expect(state.get()?.schema_version).toBe(99);
    await expect(storage.compactDatabase()).rejects.toThrow('incompatible');
  });

  it('rolls back interrupted DDL before retrying on a legacy connection', () => {
    const db = storageHost.openDatabase(':memory:', {});
    try {
      db.exec('CREATE TABLE logs(timestamp INTEGER NOT NULL)');
      expect(() => initializeRollups(db)).toThrow('logs_timestamp_idx');
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%rollup%'").all()).toEqual([]);
      db.exec('CREATE INDEX logs_timestamp_idx ON logs(timestamp)');
      expect(initializeRollups(db)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('tracks both sides of legacy mutations and invalidates stale or interrupted folds', async () => {
    storage = new LogStorageService({ ...storageHost, rollups: {} });
    await storage.initializeDatabase('', true);
    expect(storage.canReadRollups()).toBe(false);
    const db = storage.getSqliteClient();
    expect(db.prepare('SELECT backfill_complete FROM log_rollup_state').get()?.backfill_complete).toBe(1);
    db.exec("INSERT INTO logs(id,timestamp,level,message,service,created_at) VALUES('a',-1,'info','entry','a',1)");
    db.exec(
      'UPDATE log_rollup_coverage SET complete=1,dirty=0,fold_version=1; UPDATE logs SET timestamp=0; DELETE FROM logs',
    );
    const coverage = db.prepare(
      'SELECT bucket_start,dirty,mutation_count FROM log_rollup_coverage ORDER BY granularity,bucket_start',
    );
    expect(coverage.all()).toEqual(
      [-60000, 0, -900000, 0].map((bucket_start) => ({ bucket_start, dirty: 1, mutation_count: 2 })),
    );
    db.exec('UPDATE log_rollup_state SET fold_version=0');
    expect(probeRollups(db)).toBe(false);
    expect(initializeRollups(db)).toBe(true);
    expect(coverage.all()).toEqual([]);
    db.exec('DROP TRIGGER logs_rollup_ai; DROP TABLE log_metrics_15m');
    expect(probeRollups(db)).toBe(false);
    expect(initializeRollups(db)).toBe(true);
    expect(probeRollups(db)).toBe(true);
  });

  it('rebuilds FTS and rowid bounds after compaction and fails closed on interrupted repair', async () => {
    storage = new LogStorageService(enabled);
    await storage.initializeDatabase('', true);
    const db = storage.getSqliteClient();
    await storage.insertBatch(
      ['removed', 'survivor'].map((message) => ({
        level: 'info' as const,
        message,
        service: 'a',
        timestamp: new Date(1),
      })),
    );
    db.exec("DELETE FROM logs WHERE message='removed'; INSERT INTO logs_search(logs_search) VALUES('delete-all')");
    db.exec(
      "CREATE TRIGGER interrupt BEFORE INSERT ON log_time_rowid_buckets BEGIN SELECT RAISE(ABORT,'interrupt'); END",
    );
    await expect(storage.compactDatabase()).rejects.toThrow('interrupt');
    const valid = db.prepare('SELECT rowid_bounds_valid FROM log_rollup_state');
    expect(valid.get()?.rowid_bounds_valid).toBe(0);
    db.exec('DROP TRIGGER interrupt');
    await storage.compactDatabase();
    expect(valid.get()?.rowid_bounds_valid).toBe(1);
    const id = db.prepare("SELECT rowid FROM logs_search WHERE logs_search MATCH 'survivor'").get()?.rowid;
    expect(id).toBe(db.prepare('SELECT rowid FROM logs').get()?.rowid);
    expect(db.prepare('SELECT * FROM log_time_rowid_buckets').get()).toEqual({
      bucket_start: 0,
      min_rowid: id,
      max_rowid: id,
      row_count: 1,
    });
  });

  it('serves ordered reads from covering time indexes and reports on a read-only connection', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'logs-read-'));
    const path = join(tempDir, 'logs.db');
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(path);
    await storage.insertBatch([{ level: 'info', message: 'entry', service: 'test', sessionId: 'one' }]);
    reader = new LogStorageService(storageHost);
    await reader.openReadOnlyDatabase(path);
    const db = reader.getSqliteClient();
    for (const column of ['session_id', 'service']) {
      const plan = db
        .prepare(
          'EXPLAIN QUERY PLAN SELECT timestamp FROM logs WHERE ' + column + '=? ORDER BY timestamp DESC LIMIT 10',
        )
        .all('one');
      expect(JSON.stringify(plan)).toContain('COVERING INDEX');
      expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
    }
    const metrics = new LogMetricsService(reader);
    for (let i = 0; i < 2; i++) expect((await metrics.getMetrics()).totals.totalRecords).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_temp_master WHERE name='report_samples'").get()).toBeUndefined();
  });

  it('reuses freed pages during periodic cleanup instead of rewriting the file', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'logs-periodic-'));
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(join(tempDir, 'logs.db'));
    const initial = await storage.getLiveDataBytes();
    await storage.insertBatch(
      Array.from({ length: 100 }, (_, i) => ({
        level: 'info' as const,
        message: 'entry',
        service: 'test',
        timestamp: new Date(1000 + i),
        metadata: { payload: 'x'.repeat(8192) },
      })),
    );
    const retention = new LogRetentionService(storage);
    const config = {
      maxBytes: initial + 512 * 1024,
      targetBytes: initial + 384 * 1024,
      intervalMs: 1000,
      batchSize: 10,
    };
    const first = await retention.cleanupOversizedDatabase(config, true);
    expect(first.iterations).toBeGreaterThan(1);
    expect(await storage.getLiveDataBytes()).toBeLessThanOrEqual(config.targetBytes);
    expect((await retention.cleanupOversizedDatabase(config, true)).deletedEntries).toBe(0);
  });
  it('waits briefly for concurrent file database writers', async () => {
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    const row = storage.getSqliteClient().prepare('PRAGMA busy_timeout').get() as { timeout: number };
    expect(row.timeout).toBe(5_000);
  });

  it('keeps external-content FTS in sync after updates and deletes', async () => {
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      { id: 'deleted', level: 'info', service: 'test', message: 'ghostdelete' },
      { id: 'updated', level: 'error', service: 'test', message: 'ghostupdate', errorMessage: 'ghosterror' },
      { id: 'kept', level: 'info', service: 'test', message: 'retained' },
    ]);
    const sqlite = storage.getSqliteClient();
    sqlite.exec("DELETE FROM logs WHERE id = 'deleted'");
    sqlite.exec(
      "UPDATE logs SET id = 'renamed', message = 'replacement', error_message = 'newerror' WHERE id = 'updated'",
    );

    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM logs_search_docsize').get()).toEqual({ count: 2 });
    expect(() => sqlite.exec("INSERT INTO logs_search(logs_search, rank) VALUES('integrity-check', 1)")).not.toThrow();
    expect(
      sqlite
        .prepare("SELECT rowid FROM logs_search WHERE logs_search MATCH 'ghostdelete OR ghostupdate OR ghosterror'")
        .all(),
    ).toEqual([]);
    expect(
      sqlite.prepare("SELECT id FROM logs_search WHERE logs_search MATCH 'replacement AND newerror'").all(),
    ).toEqual([{ id: 'renamed' }]);
  });

  it('opens an initialized database without waiting for another writer', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'po-logsink-storage-'));
    const dbPath = join(tempDir, 'session.db');
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(dbPath);
    const sqlite = storage.getSqliteClient();
    sqlite.exec('BEGIN IMMEDIATE');
    reader = new LogStorageService(storageHost);
    try {
      await reader.initializeDatabase(dbPath);
      expect(await reader.queryLogs()).toEqual([]);
    } finally {
      sqlite.exec('ROLLBACK');
    }
  }, 10_000);

  it('truncates the WAL after compaction', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'po-logsink-storage-'));
    const dbPath = join(tempDir, 'session.db');
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(dbPath);
    const sqlite = storage.getSqliteClient();
    sqlite.exec('PRAGMA wal_autocheckpoint = 0');
    await storage.insertBatch(
      Array.from({ length: 500 }, (_, i) => ({
        id: `log-${i}`,
        level: 'info',
        service: 'test',
        message: `entry ${i} ${'payload '.repeat(128)}`,
      })),
    );
    sqlite.exec('DELETE FROM logs');
    await storage.compactDatabase();
    expect((await stat(`${dbPath}-wal`)).size).toBe(0);
  });

  it('evicts by one age cutoff across logs and metric points, including timestamp ties', async () => {
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    const baseTime = 1_700_000_000_000;
    await storage.insertBatch(
      Array.from({ length: 10 }, (_, i) => ({
        id: `log-${i}`,
        timestamp: new Date(baseTime + i),
        level: 'info',
        service: 'test',
        message: `entry ${i}`,
      })),
    );
    const sqlite = storage.getSqliteClient();
    const insert = sqlite.prepare(
      'INSERT INTO metric_points (id, timestamp, service, metric, value) VALUES (?, ?, ?, ?, ?)',
    );
    for (let i = 0; i < 1000; i++) insert.run(`metric-${i}`, baseTime + 100 + i, 'test', 'count', 1);
    expect(await storage.deleteOldestEntries(5)).toBe(5);
    expect(sqlite.prepare('SELECT id FROM logs ORDER BY timestamp').all()).toEqual(
      Array.from({ length: 5 }, (_, i) => ({ id: `log-${i + 5}` })),
    );
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM metric_points').get()).toEqual({ count: 1000 });

    insert.run('tied', baseTime + 5, 'test', 'count', 1);
    expect(await storage.deleteOldestEntries(1)).toBe(2);
    expect(await storage.deleteOldestEntries(10_000)).toBe(1004);
    expect(await storage.deleteOldestEntries(5)).toBe(0);
    expect(await storage.deleteOldestEntries(0)).toBe(0);
    expect(await storage.deleteOldestEntries(1.5)).toBe(0);
    const pageSize = sqlite.prepare('PRAGMA page_size').get() as { page_size: number };
    const pages = sqlite.prepare('PRAGMA page_count').get() as { page_count: number };
    const free = sqlite.prepare('PRAGMA freelist_count').get() as { freelist_count: number };
    expect(await storage.getLiveDataBytes()).toBe((pages.page_count - free.freelist_count) * pageSize.page_size);
    expect(() => sqlite.exec("INSERT INTO logs_search(logs_search, rank) VALUES('integrity-check', 1)")).not.toThrow();
  });

  it('keeps newer logs when older metric points dominate a real file database', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'po-logsink-storage-'));
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(join(tempDir, 'session.db'));
    const baseTime = 1_700_000_000_000;
    await storage.insertBatch(
      Array.from({ length: 100 }, (_, i) => ({
        id: `log-${i}`,
        timestamp: new Date(baseTime + 2000 + i),
        level: 'info',
        service: 'test',
        message: `entry ${i}`,
      })),
    );
    const targetBytes = (await storage.getLiveDataBytes()) + 64 * 1024;
    const sqlite = storage.getSqliteClient();
    const insert = sqlite.prepare(
      'INSERT INTO metric_points (id, timestamp, service, metric, value, attributes) VALUES (?, ?, ?, ?, ?, ?)',
    );
    sqlite.exec('BEGIN');
    for (let i = 0; i < 1000; i++)
      insert.run(`metric-${i}`, baseTime + i, 'test', 'count', 1, JSON.stringify({ payload: 'x'.repeat(512) }));
    sqlite.exec('COMMIT');

    const result = await new LogRetentionService(storage).cleanupOversizedDatabase({
      maxBytes: targetBytes + 64 * 1024,
      targetBytes,
      batchSize: 50,
      intervalMs: 1000,
    });
    expect(result.deletedEntries).toBeGreaterThan(0);
    expect(result.iterations).toBeGreaterThan(1);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM logs').get()).toEqual({ count: 100 });
    const remaining = sqlite.prepare('SELECT COUNT(*) AS count FROM metric_points').get() as { count: number };
    expect(remaining.count).toBeGreaterThan(0);
    expect(remaining.count).toBeLessThan(1000);
    expect(await storage.getLiveDataBytes()).toBeLessThanOrEqual(targetBytes);
    expect(() => sqlite.exec("INSERT INTO logs_search(logs_search, rank) VALUES('integrity-check', 1)")).not.toThrow();
  });

  it('rolls back both tables if a retention batch fails', async () => {
    storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertLog({ level: 'info', service: 'test', message: 'retained' });
    const sqlite = storage.getSqliteClient();
    sqlite.exec(`
      INSERT INTO metric_points (id, timestamp, service, metric, value) VALUES ('point', 1700000000000, 'test', 'count', 1);
      CREATE TRIGGER fail_retention BEFORE DELETE ON metric_points BEGIN
        SELECT RAISE(ABORT, 'test failure');
      END;
    `);
    await expect(storage.deleteOldestEntries(2)).rejects.toThrow('test failure');
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM logs').get()).toEqual({ count: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM metric_points').get()).toEqual({ count: 1 });
    expect(() => sqlite.exec("INSERT INTO logs_search(logs_search, rank) VALUES('integrity-check', 1)")).not.toThrow();
  });

  it('fails fast when no LogStorageHost is provided', async () => {
    storage = new LogStorageService();
    await expect(storage.initializeDatabase(':memory:', true)).rejects.toThrow(
      'LogStorageService requires a LogStorageHost',
    );
    await expect(storage.openReadOnlyDatabase('/nonexistent.db')).rejects.toThrow(
      'LogStorageService requires a LogStorageHost',
    );
  });

  it('wires LogStorageHost via LogSinkHostTag in createContainer', async () => {
    const container = createContainer(Layer.succeed(LogSinkHostTag, createNodeLogSinkHost()));
    storage = container.get(LogStorageServiceTag);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertLog({ level: 'info', service: 'test', message: 'via container host' });
    expect(await storage.queryLogs()).toHaveLength(1);
  });
});
