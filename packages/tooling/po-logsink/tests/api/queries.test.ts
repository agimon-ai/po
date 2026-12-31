import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Worker } from 'node:worker_threads';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createAsyncLogQueryReader,
  createLogQueryReader,
  resolveGlobalLogQueryDbPath,
  resolveLogStoreId,
  type LogQueryReader,
  type LogQueryWorkerRequest,
} from '../../src/api/queries.js';
import { LOG_QUERY_INPUT_SCHEMAS, normalizeLogSearch, parseLogQueryInput } from '../../src/api/queryContracts.js';
import { createNodeLogStorageHost } from '../../src/bin/nodeHost.js';
import { LogStorageService } from '../../src/services/LogStorageService.js';
const traceId = '0123456789abcdef0123456789abcdef';
const range = { startTime: '2026-01-15T00:00:00Z', endTime: '2026-01-16T00:00:00Z' };
const session = { ...range, sessionId: 'one' };

class FakeWorker extends EventEmitter {
  readonly posted: LogQueryWorkerRequest[] = [];
  readonly terminate = vi.fn(async () => 0);
  postMessage(message: LogQueryWorkerRequest): void {
    this.posted.push(message);
  }
}

describe('read-only log query reader', () => {
  let directory: string;
  let dbPath: string;
  let storage: LogStorageService;
  const readers: LogQueryReader[] = [];
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'po-query-reader-'));
    dbPath = join(directory, 'session.db');
    storage = new LogStorageService(createNodeLogStorageHost());
  });
  afterEach(async () => {
    await Promise.all(readers.splice(0).map((reader) => reader.close()));
    await storage.disconnect();
    await rm(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });
  const track = (reader: LogQueryReader): LogQueryReader => {
    readers.push(reader);
    return reader;
  };
  const seed = async (): Promise<void> => {
    await storage.initializeDatabase(dbPath);
    await storage.insertBatch([
      {
        timestamp: new Date('2026-01-15T10:00:00Z'),
        sessionId: 'one',
        traceId,
        service: 'session-one',
        level: 'info',
        message: 'po.tool_result failed needle',
        metadata: { success: false, tool_name: 'read', error: 'failure' },
      },
      {
        timestamp: new Date('2026-01-15T10:00:01Z'),
        sessionId: 'two',
        traceId,
        service: 'session-two',
        level: 'error',
        message: 'other session needle',
      },
      {
        timestamp: new Date('2026-01-14T10:00:00Z'),
        sessionId: 'one',
        traceId,
        service: 'outside-range',
        level: 'error',
        message: 'outside time needle',
      },
      {
        timestamp: new Date('2026-01-15T10:00:02Z'),
        sessionId: 'one',
        service: 'session-one',
        level: 'info',
        message: 'model_proxy.llm_usage',
        metadata: { 'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 5 },
      },
    ]);
  };

  it('reads live WAL records and scopes every operation without modifying database contents or schema', async () => {
    await seed();
    const sqlite = storage.getSqliteClient();
    const schemaBefore = sqlite.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
    const contentBefore = sqlite.prepare('SELECT * FROM logs ORDER BY id').all();
    const fileBefore = await readFile(dbPath);
    const reader = track(createLogQueryReader({ dbPath }));

    await expect(reader.status()).resolves.toEqual({ available: true });
    const found = await reader.search(session);
    expect(found.results).toHaveLength(2);
    expect(found.results.every((row) => row.sessionId === 'one')).toBe(true);
    expect(found.results[0].timestamp).toBe('2026-01-15T10:00:02.000Z');
    expect(found).not.toHaveProperty('total');
    const text = await reader.search({ ...session, query: 'needle', includeTotal: true });
    expect(text).toMatchObject({ mode: 'fts', total: 1, truncated: false });
    expect(text.results[0].service).toBe('session-one');
    await expect(reader.services(session)).resolves.toEqual({
      count: 1,
      truncated: false,
      services: ['session-one'],
      pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
    });
    await expect(reader.stats(session)).resolves.toMatchObject({
      totalEntries: 2,
      statistics: [{ service: 'session-one', count: 2 }],
    });
    const timeline = await reader.trace({ ...session, traceId });
    expect(timeline.timeline.map((row) => row.service)).toEqual(['session-one']);
    const issues = await reader.agentIssues({ ...session, scanLimit: 1 });
    expect(issues).toMatchObject({ scanned: 1, matchingLogs: 2, truncated: true, coveragePercent: 50 });
    const fullIssues = await reader.agentIssues(session);
    expect(fullIssues.issues[0]).toMatchObject({ traceId, occurrenceCount: 1, timestamp: '2026-01-15T10:00:00.000Z' });
    const metrics = await reader.metrics({ ...session, period: 'all', groupBy: 'session' });
    expect(metrics.totals).toMatchObject({ totalRecords: 2, totalTokens: 15 });
    expect(metrics.groups.map((group) => group.sessionId)).toEqual(['one']);

    const history = await reader.search(range);
    expect(history.results.map((row) => row.sessionId)).toEqual(['one', 'two', 'one']);
    await expect(reader.services(range)).resolves.toMatchObject({ services: ['session-one', 'session-two'] });
    await expect(reader.trace({ ...range, traceId, limit: 1 })).resolves.toMatchObject({ count: 1, truncated: true });
    await expect(reader.search({ ...range, includeTotal: true, limit: 1 })).resolves.toMatchObject({
      count: 1,
      total: 3,
      truncated: true,
    });
    await expect(reader.services({ ...range, limit: 1 })).resolves.toMatchObject({ count: 1, truncated: true });

    expect(sqlite.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()).toEqual(schemaBefore);
    expect(sqlite.prepare('SELECT * FROM logs ORDER BY id').all()).toEqual(contentBefore);
    expect(await readFile(dbPath)).toEqual(fileBefore);
    await expect(reader.close()).resolves.toBeUndefined();
    await expect(reader.search(session)).rejects.toThrow('closed');
  });

  it.each(['filter', 'fts'] as const)('pages %s search with tied rows and unchanged totals', async (mode) => {
    await seed();
    await storage.insertBatch(
      Array.from({ length: 3 }, () => ({
        timestamp: new Date('2026-01-15T10:00:00Z'),
        sessionId: 'one',
        service: 'tied',
        level: 'info' as const,
        message: 'needle',
      })),
    );
    const reader = track(createLogQueryReader({ dbPath }));
    for (const input of mode === 'fts'
      ? [{ ...session, query: 'needle' }]
      : [
          { ...session, order: 'asc' as const },
          { ...session, order: 'desc' as const },
        ]) {
      const full = await reader.search({ ...input, includeTotal: true });
      expect(full.total).toBe(full.count);
      expect(full.window).toEqual({
        startTime: new Date(range.startTime).toISOString(),
        endTime: new Date(range.endTime).toISOString(),
      });
      for (const offset of [0, 2, 4, 6]) {
        const page = await reader.search({ ...input, offset, limit: 2 });
        expect(page.results).toEqual(full.results.slice(offset, offset + 2));
        expect(page).not.toHaveProperty('total');
        expect(page.truncated).toBe(true);
        expect(page.window).toEqual(full.window);
        const counted = await reader.search({ ...input, offset, limit: 2, includeTotal: true });
        expect(counted).toEqual({ ...page, total: full.total });
        expect(page.count).toBe(page.results.length);
        expect(page.pagination).toEqual({
          offset,
          limit: 2,
          hasMore: offset + 2 < full.count,
          nextOffset: offset + 2 < full.count ? offset + 2 : null,
        });
      }
    }
  });

  it('pages scoped traces, service names and statistics without paging their aggregates', async () => {
    await seed();
    await storage.insertBatch(
      ['zulu', 'alpha', 'middle'].map((service) => ({
        timestamp: new Date('2026-01-15T10:00:00Z'),
        sessionId: 'one',
        traceId,
        service,
        level: 'info' as const,
        message: service,
      })),
    );
    const reader = track(createLogQueryReader({ dbPath }));
    const trace = await reader.trace({ ...session, traceId });
    const services = await reader.services(session);
    const stats = await reader.stats(session);
    expect(trace.timeline).toHaveLength(4);
    expect(services.services).toEqual(['alpha', 'middle', 'session-one', 'zulu']);
    expect(stats.totalEntries).toBe(5);
    for (const offset of [0, 2, 4, 9]) {
      const page = { offset, limit: 2, hasMore: offset + 2 < 4, nextOffset: offset + 2 < 4 ? offset + 2 : null };
      const tracePage = await reader.trace({ ...session, traceId, offset, limit: 2 });
      expect(tracePage.timeline).toEqual(trace.timeline.slice(offset, offset + 2));
      expect(tracePage.pagination).toEqual(page);
      const servicePage = await reader.services({ ...session, offset, limit: 2 });
      expect(servicePage.services).toEqual(services.services.slice(offset, offset + 2));
      expect(servicePage.pagination).toEqual(page);
      const statsPage = await reader.stats({ ...session, offset, limit: 2 });
      expect(statsPage.statistics).toEqual(stats.statistics.slice(offset, offset + 2));
      expect(statsPage.totalEntries).toBe(5);
      expect(statsPage.pagination).toEqual(page);
    }
  });

  it('pages deduplicated incidents within a fixed scan, preserving coverage and occurrence counts', async () => {
    await seed();
    await storage.insertBatch(
      ['alpha', 'bravo', 'bravo', 'charlie'].map((message) => ({
        timestamp: new Date('2026-01-15T11:00:00Z'),
        sessionId: 'one',
        traceId,
        service: 'issues',
        level: 'error' as const,
        message,
      })),
    );
    const reader = track(createLogQueryReader({ dbPath }));
    for (const scanLimit of [3, 100]) {
      const full = await reader.agentIssues({ ...session, scanLimit });
      expect(full.issues.find((issue) => issue.message === 'bravo')?.occurrenceCount).toBe(2);
      expect(full.truncated).toBe(scanLimit === 3);
      const { issues: _issues, pagination: _page, ...aggregates } = full;
      for (const offset of [0, 1, 2, 3, 4, 9]) {
        const { issues, pagination, ...pageAggregates } = await reader.agentIssues({
          ...session,
          scanLimit,
          offset,
          limit: 1,
        });
        expect(issues).toEqual(full.issues.slice(offset, offset + 1));
        expect(pageAggregates).toEqual(aggregates);
        expect(pagination).toEqual({
          offset,
          limit: 1,
          hasMore: offset + 1 < full.uniqueIncidents,
          nextOffset: offset + 1 < full.uniqueIncidents ? offset + 1 : null,
        });
      }
    }
  });

  it('independently pages metrics groups, tools and timeline while retaining full-scope totals', async () => {
    await storage.initializeDatabase(dbPath);
    for (const name of ['charlie', 'bravo', 'alpha']) {
      for (const hour of [10, 11, 12]) {
        const common = {
          timestamp: new Date(`2026-01-15T${hour}:00:00Z`),
          sessionId: name,
          service: 'metrics',
          level: 'info' as const,
        };
        await storage.insertBatch([
          { ...common, message: 'model_proxy.llm_usage', metadata: { 'gen_ai.usage.input_tokens': 10 } },
          {
            ...common,
            message: 'model_proxy.tool_token_sample',
            metadata: {
              'model_proxy.tool.name': name,
              'model_proxy.token_attribution': 'toolCallTurn',
              'gen_ai.usage.input_tokens': 5,
            },
          },
        ]);
      }
    }
    const reader = track(createLogQueryReader({ dbPath }));
    const input = { ...range, period: 'all' as const, bucket: 'hour' as const, groupBy: 'session' as const };
    const full = await reader.metrics(input);
    expect(full.groups.map((group) => group.key)).toEqual(['alpha', 'bravo', 'charlie']);
    expect(full.tools.rows.map((tool) => tool.toolName)).toEqual(['alpha', 'bravo', 'charlie']);
    expect(full.timeline).toHaveLength(3);
    const page = await reader.metrics({ ...input, limit: 1, offset: 1, toolLimit: 1, toolOffset: 2, timelineLimit: 1 });
    expect(page.groups).toEqual(full.groups.slice(1, 2));
    expect(page.tools.rows).toEqual(full.tools.rows.slice(2, 3));
    expect(page.timeline).toEqual(full.timeline.slice(0, 1));
    expect(page.totals).toEqual({ ...full.totals, returnedGroups: 1 });
    expect(page.tools).toEqual({ ...full.tools, rows: full.tools.rows.slice(2, 3), returnedTools: 1 });
    expect(page.pagination).toEqual({
      groups: { offset: 1, limit: 1, hasMore: true, nextOffset: 2 },
      tools: { offset: 2, limit: 1, hasMore: false, nextOffset: null },
      timeline: { offset: 0, limit: 1, hasMore: true, nextOffset: 1 },
    });
    const nextTimeline = await reader.metrics({ ...input, timelineLimit: 1, timelineOffset: 1 });
    expect(nextTimeline.timeline).toEqual(full.timeline.slice(1, 2));
    expect(nextTimeline.groups).toEqual(full.groups);
    expect(nextTimeline.tools).toEqual(full.tools);
    const empty = await reader.metrics({ ...input, offset: 10, toolOffset: 10, timelineOffset: 10 });
    expect(empty.groups).toEqual([]);
    expect(empty.tools.rows).toEqual([]);
    expect(empty.timeline).toEqual([]);
    expect(empty.totals).toEqual({ ...full.totals, returnedGroups: 0 });
    for (const pagination of Object.values(empty.pagination))
      expect(pagination).toMatchObject({ offset: 10, hasMore: false, nextOffset: null });
  });

  it('never creates a missing database or its parent and distinguishes missing from empty', async () => {
    const missingPath = join(directory, 'not-created', 'session.db');
    const reader = track(createLogQueryReader({ dbPath: missingPath }));
    await expect(reader.status()).resolves.toEqual({ available: false, reason: 'missing-database' });
    await expect(reader.search({})).rejects.toMatchObject({ code: 'missing-database' });
    await expect(stat(join(directory, 'not-created'))).rejects.toMatchObject({ code: 'ENOENT' });
    await storage.initializeDatabase(dbPath);
    const empty = track(createLogQueryReader({ dbPath }));
    await expect(empty.status()).resolves.toEqual({ available: true });
    await expect(empty.search({ includeTotal: true })).resolves.toMatchObject({ count: 0, total: 0, truncated: false });
    expect(resolveGlobalLogQueryDbPath(directory)).toBe(join(directory, '.po-logsink', 'global', 'session.db'));
    await expect(stat(join(directory, '.po-logsink'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('identifies one database file the same way for every reader and a copy differently', async () => {
    const copy = join(directory, 'copy.db');
    await writeFile(dbPath, 'same bytes');
    await writeFile(copy, 'same bytes');
    const id = await resolveLogStoreId(dbPath);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    await writeFile(dbPath, 'later bytes');
    expect(await resolveLogStoreId(dbPath)).toBe(id);
    expect(await resolveLogStoreId(copy)).not.toBe(id);
    expect(await resolveLogStoreId(join(directory, 'absent.db'))).toBeUndefined();
    await expect(resolveLogStoreId('relative.db')).rejects.toThrow('absolute path');
  });

  it('bounds default pages and exposes continuation for statistics and timeline buckets', async () => {
    await storage.initializeDatabase(dbPath);
    await storage.insertBatch(
      Array.from({ length: 101 }, (_, index) => ({
        timestamp: new Date(Date.UTC(2026, 0, 1, index)),
        sessionId: `session-${index}`,
        service: `service-${index}`,
        level: 'info' as const,
        message: 'model_proxy.tool_token_sample',
        metadata: {
          'model_proxy.tool.name': `tool-${index}`,
          'model_proxy.token_attribution': 'toolCallTurn',
          'gen_ai.usage.input_tokens': 5,
        },
      })),
    );
    const reader = track(createLogQueryReader({ dbPath }));
    const stats = await reader.stats({});
    expect(stats.statistics).toHaveLength(100);
    expect(stats.totalEntries).toBe(101);
    expect(stats.pagination).toEqual({ offset: 0, limit: 100, hasMore: true, nextOffset: 100 });
    const lastStats = await reader.stats({ offset: 100 });
    expect(lastStats.statistics).toHaveLength(1);
    expect(lastStats.totalEntries).toBe(101);
    expect(lastStats.pagination).toEqual({ offset: 100, limit: 100, hasMore: false, nextOffset: null });
    const metrics = await reader.metrics({ groupBy: 'session', bucket: 'hour', period: 'all' });
    expect(metrics.groups).toHaveLength(50);
    expect(metrics.tools.rows).toHaveLength(20);
    expect(metrics.timeline).toHaveLength(100);
    expect(metrics.totals.groupCount).toBe(101);
    expect(metrics.pagination).toEqual({
      groups: { offset: 0, limit: 50, hasMore: true, nextOffset: 50 },
      tools: { offset: 0, limit: 20, hasMore: true, nextOffset: 20 },
      timeline: { offset: 0, limit: 100, hasMore: true, nextOffset: 100 },
    });
    const lastTimeline = await reader.metrics({
      groupBy: 'session',
      bucket: 'hour',
      period: 'all',
      timelineOffset: 100,
    });
    expect(lastTimeline.timeline).toHaveLength(1);
    expect(lastTimeline.pagination.timeline).toEqual({ offset: 100, limit: 100, hasMore: false, nextOffset: null });
  });

  it('reports invalid storage as a query failure without repairing it', async () => {
    await writeFile(dbPath, 'not a database');
    const reader = track(createLogQueryReader({ dbPath }));
    await expect(reader.status()).rejects.toMatchObject({ code: 'query-error' });
    expect(await readFile(dbPath, 'utf8')).toBe('not a database');
  });

  it('uses the installed worker and preserves structured reports and missing-storage errors', async () => {
    await seed();
    const module = (await import(new URL('../../dist/index.mjs', import.meta.url).href)) as {
      createAsyncLogQueryReader: typeof createAsyncLogQueryReader;
    };
    const reader = track(module.createAsyncLogQueryReader({ dbPath }));
    await expect(reader.search({ ...session, query: 'needle', includeTotal: true })).resolves.toMatchObject({
      count: 1,
      total: 1,
    });
    await expect(reader.trace({ ...session, traceId })).resolves.toMatchObject({ count: 1, truncated: false });
    const next = await reader.search({ ...range, includeTotal: true, limit: 1, offset: 1 });
    expect(next).toMatchObject({
      count: 1,
      total: 3,
      pagination: { offset: 1, limit: 1, hasMore: true, nextOffset: 2 },
    });
    expect(next.results[0].sessionId).toBe('two');
    const missing = track(module.createAsyncLogQueryReader({ dbPath: join(directory, 'absent', 'session.db') }));
    await expect(missing.status()).resolves.toEqual({ available: false, reason: 'missing-database' });
    await expect(missing.metrics({})).rejects.toMatchObject({ code: 'missing-database' });
  }, 15_000);

  it('supports the built CJS reader from an ESM eval without inheriting incompatible worker flags', async () => {
    const entry = fileURLToPath(new URL('../../dist/index.cjs', import.meta.url));
    const script = `import { createRequire } from 'node:module';
      const { createAsyncLogQueryReader } = createRequire(import.meta.url)(${JSON.stringify(entry)});
      const reader = createAsyncLogQueryReader({ dbPath: ${JSON.stringify(join(directory, 'absent', 'session.db'))} });
      try { console.log(JSON.stringify(await reader.status())); } finally { await reader.close(); }`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], {
      timeout: 10_000,
    });
    expect(JSON.parse(stdout)).toEqual({ available: false, reason: 'missing-database' });
  }, 15_000);

  it('keeps optional filters, calendar dates, and strict query fields consistent', () => {
    const startTime = '2024-02-29T12:30+05:30';
    expect(parseLogQueryInput('search', { startTime, query: '  text ', service: undefined })).toEqual({
      startTime,
      query: 'text',
    });
    expect(() => parseLogQueryInput('search', { startTime: '2025-02-29T12:30Z' })).toThrow();
    expect(() => parseLogQueryInput('search', { unexpected: undefined })).toThrow();
    expect(LOG_QUERY_INPUT_SCHEMAS.search.properties).toMatchObject({
      traceId: { pattern: '^[a-fA-F0-9]{32}$' },
      query: { minLength: 1, maxLength: 4096 },
    });
  });

  it('validates all calls before worker creation and exposes matching strict JSON schemas', async () => {
    const factory = vi.fn(() => new FakeWorker() as unknown as Worker);
    const reader = track(createAsyncLogQueryReader({ dbPath, workerFactory: factory }));
    for (const input of [
      { limit: 0 },
      { limit: 1.5 },
      { limit: 1001 },
      { offset: -1 },
      { offset: 1.5 },
      { offset: Number.MAX_SAFE_INTEGER },
      { mode: 'hybrid' },
      { arbitraryPath: '/tmp/other' },
      { startTime: 'yesterday' },
      { order: 'relevance' },
      { mode: 'fts' },
      { query: ' ' },
      { includeTotal: 1 },
      { startTime: range.endTime, endTime: range.startTime },
    ]) {
      await expect(reader.search(input as never)).rejects.toThrow();
    }
    await expect(reader.trace({ traceId: 'bad' })).rejects.toThrow();
    await expect(reader.agentIssues({ scanLimit: 100001 })).rejects.toThrow();
    for (const method of ['agentIssues', 'trace', 'stats', 'services', 'metrics'] as const) {
      for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER]) {
        await expect(reader[method]({ ...(method === 'trace' ? { traceId } : {}), offset } as never)).rejects.toThrow();
      }
      expect(
        parseLogQueryInput(method, { ...(method === 'trace' ? { traceId } : {}), offset: 0, limit: 1000 }),
      ).toMatchObject({ offset: 0, limit: 1000 });
      expect(LOG_QUERY_INPUT_SCHEMAS[method].properties).toHaveProperty('offset');
    }
    for (const input of [{ toolOffset: -1 }, { timelineOffset: 0.5 }, { timelineLimit: 0 }, { timelineLimit: 1001 }]) {
      await expect(reader.metrics(input)).rejects.toThrow();
    }
    expect(factory).not.toHaveBeenCalled();
    expect(Object.keys(LOG_QUERY_INPUT_SCHEMAS).sort()).toEqual([
      'agentIssues',
      'metrics',
      'search',
      'services',
      'stats',
      'status',
      'trace',
      'usage',
    ]);
    expect(LOG_QUERY_INPUT_SCHEMAS.status).toMatchObject({ type: 'object', additionalProperties: false });
    expect(parseLogQueryInput('status', {})).toEqual({});
    expect(() => parseLogQueryInput('status', { unexpected: true })).toThrow();
    expect(LOG_QUERY_INPUT_SCHEMAS.search.additionalProperties).toBe(false);
    expect(parseLogQueryInput('search', { ...session, limit: 10 })).toEqual({ ...session, limit: 10 });
  });

  it('routes concurrent responses and terminates pending work on abort and disposal', async () => {
    const worker = new FakeWorker();
    const reader = track(createAsyncLogQueryReader({ dbPath, workerFactory: () => worker as unknown as Worker }));
    const first = reader.services(session);
    const second = reader.status();
    worker.emit('message', { id: 1, ok: true, result: { count: 1, truncated: false, services: ['session-one'] } });
    worker.emit('message', { id: 2, ok: true, result: { available: true } });
    await expect(second).resolves.toEqual({ available: true });
    await expect(first).resolves.toMatchObject({ services: ['session-one'] });
    const abort = new AbortController();
    const pending = reader.search(session, abort.signal);
    const rejected = expect(pending).rejects.toThrow('stop query');
    abort.abort(new Error('stop query'));
    await rejected;
    expect(Atomics.load(new Int32Array(worker.posted[2]!.abortBuffer), 0)).toBe(1);
    expect(worker.terminate).not.toHaveBeenCalled();
    const healthy = reader.status();
    expect(worker.posted).toHaveLength(3);
    worker.emit('message', { id: 3, ok: false, code: 'query-error', error: 'aborted' });
    worker.emit('message', { id: 4, ok: true, result: { available: true } });
    await expect(healthy).resolves.toEqual({ available: true });

    const otherWorker = new FakeWorker();
    const other = track(createAsyncLogQueryReader({ dbPath, workerFactory: () => otherWorker as unknown as Worker }));
    const otherPending = other.status();
    const closed = expect(otherPending).rejects.toThrow('closed');
    await other.close();
    await closed;
    expect(otherWorker.terminate).toHaveBeenCalledOnce();
  });

  it('honors shorter caller deadlines and flags active work on close', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const reader = track(createAsyncLogQueryReader({ dbPath, workerFactory: () => worker }));
    const signal = Object.assign(new AbortController().signal, { deadlineAt: Date.now() + 10 });
    const timeout = expect(reader.status(signal)).rejects.toThrow('timed out');
    expect(worker.posted[0]!.deadlineAt).toBe(signal.deadlineAt);
    await vi.advanceTimersByTimeAsync(10);
    await timeout;
    worker.emit('message', { id: 1, ok: false, code: 'query-error', error: 'timeout' });
    const closed = expect(reader.status()).rejects.toThrow('closed');
    await reader.close();
    await closed;
    expect(Atomics.load(new Int32Array(worker.posted[1]!.abortBuffer), 0)).toBe(1);
  });

  it('bounds a stuck worker and propagates worker failures', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const reader = track(createAsyncLogQueryReader({ dbPath, workerFactory: () => worker as unknown as Worker }));
    const pending = reader.status();
    const timeout = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_000);
    await timeout;
    expect(worker.terminate).toHaveBeenCalledOnce();
    const failureWorker = new FakeWorker();
    const failed = track(
      createAsyncLogQueryReader({ dbPath, workerFactory: () => failureWorker as unknown as Worker }),
    );
    const failure = failed.status();
    const rejected = expect(failure).rejects.toThrow('worker failed');
    failureWorker.emit('error', new Error('worker failed'));
    await rejected;
    expect(failureWorker.terminate).toHaveBeenCalledOnce();
  });

  it('quarantines only the timed-out worker and ignores stale messages', async () => {
    vi.useFakeTimers();
    const old = new FakeWorker();
    const replacement = new FakeWorker();
    const workers = [old, replacement];
    const reader = track(createAsyncLogQueryReader({ dbPath, workerFactory: () => workers.shift()! }));
    const timeout = expect(reader.status()).rejects.toThrow('timed out');
    expect(old.posted[0]!.deadlineAt).toBe(Date.now() + 25_000);
    await vi.advanceTimersByTimeAsync(15_000);
    const abort = new AbortController();
    const queued = expect(reader.status(abort.signal)).rejects.toThrow('queued');
    const healthy = reader.status();
    abort.abort(new Error('queued'));
    await queued;
    await vi.advanceTimersByTimeAsync(10_000);
    await timeout;
    expect(old.terminate).not.toHaveBeenCalled();
    expect(old.posted).toHaveLength(1);
    expect(Atomics.load(new Int32Array(old.posted[0]!.abortBuffer), 0)).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(old.terminate).toHaveBeenCalledOnce();
    old.emit('exit', 1);
    old.emit('message', { id: 3, ok: true, result: { available: false } });
    expect(replacement.posted[0]!.id).toBe(3);
    replacement.emit('message', { id: 3, ok: true, result: { available: true } });
    await expect(healthy).resolves.toEqual({ available: true });
  });

  it('caps quarantined workers until a termination completes', async () => {
    vi.useFakeTimers();
    const releases: (() => void)[] = [];
    const factory = vi.fn(() => {
      const worker = new FakeWorker();
      if (releases.length < 2)
        worker.terminate.mockReturnValue(new Promise<number>((resolve) => releases.push(() => resolve(1))));
      return worker;
    });
    const reader = track(createAsyncLogQueryReader({ dbPath, workerFactory: factory }));
    for (let i = 0; i < 3; i++) {
      const abort = new AbortController();
      const done = expect(reader.status(abort.signal)).rejects.toThrow('cancel');
      abort.abort(new Error('cancel'));
      await done;
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(factory).toHaveBeenCalledTimes(2);
    const healthy = reader.status();
    for (const release of releases) release();
    await vi.advanceTimersByTimeAsync(0);
    factory.mock.results[2]!.value.emit('message', { id: 4, ok: true, result: { available: true } });
    await expect(healthy).resolves.toEqual({ available: true });
  });

  it('cancels the timeout timer after abort, close, or timely response without extra termination', async () => {
    vi.useFakeTimers();
    const resolvedWorker = new FakeWorker();
    const resolvedReader = track(
      createAsyncLogQueryReader({ dbPath, workerFactory: () => resolvedWorker as unknown as Worker }),
    );
    const resolvedAbort = new AbortController();
    const resolved = resolvedReader.status(resolvedAbort.signal);
    await vi.advanceTimersByTimeAsync(24_999);
    resolvedWorker.emit('message', { id: 1, ok: true, result: { available: true } });
    await expect(resolved).resolves.toEqual({ available: true });
    resolvedAbort.abort(new Error('after resolution'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resolvedWorker.terminate).not.toHaveBeenCalled();
    const errQuery = resolvedReader.metrics({});
    resolvedWorker.emit('message', { id: 2, ok: false, code: 'missing-database', error: 'No db' });
    await expect(errQuery).rejects.toMatchObject({ code: 'missing-database', message: 'No db' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resolvedWorker.terminate).not.toHaveBeenCalled();

    const abortedWorker = new FakeWorker();
    const abortedReader = track(
      createAsyncLogQueryReader({ dbPath, workerFactory: () => abortedWorker as unknown as Worker }),
    );
    const abort = new AbortController();
    const abortedPending = abortedReader.status(abort.signal);
    const abortedRejection = expect(abortedPending).rejects.toThrow('cancelled early');
    await vi.advanceTimersByTimeAsync(5_000);
    abort.abort(new Error('cancelled early'));
    await abortedRejection;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(abortedWorker.terminate).toHaveBeenCalledOnce();

    const closedWorker = new FakeWorker();
    const closedReader = track(
      createAsyncLogQueryReader({ dbPath, workerFactory: () => closedWorker as unknown as Worker }),
    );
    const closedPending = closedReader.status();
    const closedRejection = expect(closedPending).rejects.toThrow('closed');
    await vi.advanceTimersByTimeAsync(10_000);
    await closedReader.close();
    await closedRejection;
    await vi.advanceTimersByTimeAsync(35_000);
    expect(closedWorker.terminate).toHaveBeenCalledOnce();
  });

  it('rejects pre-aborted signals without creating a worker or closing the reader', async () => {
    vi.useFakeTimers();
    const worker = new FakeWorker();
    const factory = vi.fn(() => worker as unknown as Worker);
    const reader = track(createAsyncLogQueryReader({ dbPath, workerFactory: factory }));
    const abort = new AbortController();
    abort.abort(new Error('already aborted'));
    await expect(reader.status(abort.signal)).rejects.toThrow('already aborted');
    await vi.advanceTimersByTimeAsync(35_000);
    expect(factory).not.toHaveBeenCalled();
    const next = reader.status();
    worker.emit('message', { id: 1, ok: true, result: { available: true } });
    await expect(next).resolves.toEqual({ available: true });
    expect(factory).toHaveBeenCalledOnce();
  });
});

describe('search normalization', () => {
  it('pins one rolling day and honors either or both explicit bounds', () => {
    const endTime = '2025-01-03T00:00:00.000Z';
    const startTime = '2025-01-02T00:00:00.000Z';
    const now = Date.parse(endTime);
    const expected = { startTime, endTime, limit: 100, offset: 0, order: 'desc', includeTotal: false };
    expect(normalizeLogSearch({}, now)).toEqual(expected);
    expect(normalizeLogSearch({ endTime: '2025-01-03T02:00:00+02:00' })).toEqual(expected);
    const earlier = '2024-12-01T00:00:00.000Z';
    expect(normalizeLogSearch({ startTime: earlier }, now)).toEqual({ ...expected, startTime: earlier });
    expect(
      normalizeLogSearch({ startTime: earlier, endTime, query: ' x ', order: 'relevance', includeTotal: true }),
    ).toEqual({ ...expected, startTime: earlier, query: 'x', order: 'relevance', includeTotal: true });
    expect(() => normalizeLogSearch({ startTime: endTime }, now - 1)).toThrow('startTime');
  });
});
