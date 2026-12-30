/**
 * LogSearchService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import { afterEach, beforeEach, vi, describe, expect, it } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost.js';
import { LogSearchService } from '../../src/services/LogSearchService';
import { LogStorageService } from '../../src/services/LogStorageService.js';

describe('LogSearchService', () => {
  it('should be a class that can be imported', () => {
    expect(LogSearchService).toBeDefined();
    expect(typeof LogSearchService).toBe('function');
  });

  it('should have required methods defined on prototype', () => {
    expect(LogSearchService.prototype.searchLogs).toBeDefined();
  });
});

describe('bounded FTS', () => {
  let storage: LogStorageService;
  let search: LogSearchService;
  const window = { startTime: new Date(60000), endTime: new Date(600000) };
  beforeEach(async () => {
    storage = new LogStorageService({ ...createNodeLogStorageHost(), rollups: { read: true } });
    await storage.initializeDatabase(':memory:', true);
    search = new LogSearchService(storage);
    storage.getSqliteClient().exec(`WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<500)
 INSERT INTO logs(id,timestamp,level,message,service,session_id,created_at)
 SELECT i,(i*37%12)*60000,'info',CASE WHEN i%11=0 THEN 'needle needle needle' ELSE 'needle other' END,'svc','one',0 FROM r`);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await storage.disconnect();
  });
  it.each(['desc', 'asc', 'relevance'] as const)('matches unrestricted reference ordering %s', async (order) => {
    const db = storage.getSqliteClient();
    const sort =
      order === 'relevance'
        ? 'logs_search.rank,logs.timestamp,logs.rowid'
        : 'logs.timestamp ' + order + ',logs.rowid ' + order;
    const reference = db
      .prepare(
        `SELECT logs.id,logs_search.rank,snippet(logs_search,-1,'<mark>','</mark>','...',24) AS snippet FROM logs_search JOIN logs ON logs.rowid=logs_search.rowid WHERE logs_search MATCH 'needle' AND timestamp BETWEEN 60000 AND 600000 ORDER BY ${sort}`,
      )
      .all();
    const prepare = vi.spyOn(db, 'prepare');
    const page = await search.searchLogsPaginated('needle', { ...window, order, includeTotal: true, offset: 17 }, 23);
    expect(page.total).toBe(reference.length);
    expect(page.results.map(({ id, rank, snippet }) => ({ id, rank, snippet }))).toEqual(
      reference.slice(17, 40).map((row) => (order === 'relevance' ? row : { ...row, rank: undefined })),
    );
    if (order !== 'relevance') expect(prepare.mock.calls.some(([sql]) => sql.includes('logs_search.rank'))).toBe(false);
    expect(page.results[0].snippet).toContain('<mark>needle</mark>');
    expect(page.pagination.nextOffset).toBe(40);
    const sql = prepare.mock.calls.find(([sql]) => sql.includes('po_fts_step'))![0];
    const args = ['needle', 100, 60000, 600000];
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(...args)
      .map((r) => r.detail)
      .join(' ');
    expect(plan).toContain(order === 'asc' ? '64:M3>' : '192:M3<');
    expect(plan).not.toContain('TEMP B-TREE');
    const ops = db.prepare('EXPLAIN ' + sql).all(...args);
    const step = ops.findIndex((r) => String(r.p4).includes('po_fts_step'));
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThan(ops.findIndex((r) => r.opcode === 'SeekRowid'));
  });
  it('skips empty scopes and distinguishes offset past end', async () => {
    const prepare = vi.spyOn(storage.getSqliteClient(), 'prepare');
    const empty = await search.searchLogsPaginated('needle', { ...window, sessionId: 'missing', offset: 1 });
    expect(empty.truncated).toBe(false);
    expect(prepare.mock.calls.some(([sql]) => sql.includes('logs_search'))).toBe(false);
    const past = await search.searchLogsPaginated('needle', { ...window, service: 'svc', offset: 500 });
    expect(past.truncated).toBe(true);
    expect(past).not.toHaveProperty('total');
  });
  it('uses clean minute envelopes without counts and falls back when invalid', async () => {
    const db = storage.getSqliteClient();
    db.exec(
      'INSERT INTO log_time_rowid_buckets SELECT timestamp,min(rowid),max(rowid),count(*) FROM logs GROUP BY timestamp; UPDATE log_rollup_coverage SET dirty=0,complete=1,fold_version=1 WHERE granularity=1',
    );
    const prepare = vi.spyOn(db, 'prepare');
    const fast = await search.searchLogsPaginated('needle', window, 5);
    expect(prepare.mock.calls.some(([sql]) => /count\s*\(/i.test(sql))).toBe(false);
    expect(fast.results).toHaveLength(5);
    db.exec('UPDATE log_rollup_state SET rowid_bounds_valid=0; DELETE FROM log_time_rowid_buckets');
    expect(await search.searchLogsPaginated('needle', window, 5)).toEqual(fast);
  });
});
