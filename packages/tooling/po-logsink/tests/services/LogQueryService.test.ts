/**
 * LogQueryService Tests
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

import { describe, expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import { type Container } from '../../src/container/index.js';
import { LogQueryService } from '../../src/services/LogQueryService';
import { LogStorageService } from '../../src/services/LogStorageService';
import { GetTraceTimelineTool } from '../../src/tools/GetTraceTimelineTool';

const storageHost = createNodeLogStorageHost();

describe('LogQueryService', () => {
  it('should be a class that can be imported', () => {
    expect(LogQueryService).toBeDefined();
    expect(typeof LogQueryService).toBe('function');
  });

  it('should have required methods defined on prototype', () => {
    expect(LogQueryService.prototype.filterByLevel).toBeDefined();
    expect(LogQueryService.prototype.filterByTrace).toBeDefined();
    expect(LogQueryService.prototype.filterByTimeRange).toBeDefined();
    expect(LogQueryService.prototype.getTraceTimeline).toBeDefined();
    expect(LogQueryService.prototype.getStatistics).toBeDefined();
    expect(LogQueryService.prototype.queryLogs).toBeDefined();
  });

  it('uses bounded chronological indexes without counts or temporary sorting', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    const query = new LogQueryService(storage);
    const db = storage.getSqliteClient();
    const prepare = vi.spyOn(db, 'prepare');
    const endTime = new Date('2026-01-02T00:00:00Z');
    for (const [filters, index, values] of [
      [{}, 'logs_timestamp_idx', []],
      [{ sessionId: 'one' }, 'logs_session_time_idx', ['one']],
      [{ service: 'po' }, 'logs_service_time_idx', ['po']],
    ] as const) {
      prepare.mockClear();
      const page = await query.queryLogs({ ...filters, endTime });
      expect(page).not.toHaveProperty('total');
      expect(page.window.startTime).toBe('2026-01-01T00:00:00.000Z');
      expect(prepare).toHaveBeenCalledTimes(1);
      const sql = prepare.mock.calls[0][0];
      expect(sql).not.toMatch(/count/i);
      const plan = db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all(...values, Date.parse(page.window.startTime), endTime.getTime(), 101, 0);
      expect(plan.map((row) => row.detail)).toEqual([expect.stringContaining('SEARCH logs USING INDEX ' + index)]);
    }
    prepare.mockRestore();
    await expect(query.queryLogs({ endTime, offset: 1 })).resolves.toMatchObject({ truncated: false });
    await storage.disconnect();
  });

  it('orders same-millisecond trace roots before children and exposes signal/error fields', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    const traceId = 'a1b2c3d4e5f6789012345678901234ab';
    const timestamp = new Date('2026-01-01T00:00:00.250Z');
    await storage.insertBatch([
      {
        timestamp,
        traceId,
        spanId: 'ffffffffffffffff',
        parentSpanId: '1234567890abcdef',
        level: 'error',
        message: 'first child',
        service: 'po',
        signalType: 'span',
        errorType: 'AbortError',
        errorMessage: 'request aborted',
        durationMs: 5,
      },
      {
        timestamp,
        traceId,
        spanId: '0000000000000001',
        parentSpanId: '1234567890abcdef',
        level: 'info',
        message: 'second child',
        service: 'po',
        signalType: 'log',
      },
      {
        timestamp,
        traceId,
        spanId: '1234567890abcdef',
        level: 'info',
        message: 'root',
        service: 'po',
        signalType: 'span',
      },
      {
        timestamp: new Date(timestamp.getTime() + 1),
        traceId,
        level: 'info',
        message: 'later root',
        service: 'po',
        signalType: 'span',
      },
    ]);

    try {
      const service = new LogQueryService(storage);
      const rows = await service.filterByTrace(traceId);
      expect(rows.map((row) => row.message)).toEqual(['root', 'first child', 'second child', 'later root']);
      const timeline = await service.getTraceTimeline(traceId);
      expect(timeline[1]).toMatchObject({
        signalType: 'span',
        errorType: 'AbortError',
        errorMessage: 'request aborted',
        duration: 5,
      });
      expect(timeline[2]).toMatchObject({ signalType: 'log', errorType: null, errorMessage: null });

      const container = { get: () => service } as unknown as Container;
      const result = await new GetTraceTimelineTool(container).execute({ traceId });
      expect(result.isError).not.toBe(true);
      const content = result.content[0];
      expect(content.type).toBe('text');
      if (content.type !== 'text') throw new Error('Expected timeline text content');
      const output = JSON.parse(content.text);
      expect(output.timeline.map((entry: { message: string }) => entry.message)).toEqual([
        'root',
        'first child',
        'second child',
        'later root',
      ]);
      expect(output.timeline[1]).toMatchObject({
        signalType: 'span',
        errorType: 'AbortError',
        errorMessage: 'request aborted',
      });
      expect(output.timeline[2]).toMatchObject({ signalType: 'log', errorType: null, errorMessage: null });
    } finally {
      await storage.disconnect();
    }
  });

  it('filters a millisecond timestamp range without losing precision', async () => {
    const storage = new LogStorageService(storageHost);
    await storage.initializeDatabase(':memory:', true);
    await storage.insertBatch([
      {
        timestamp: new Date('2026-01-01T00:00:00.250Z'),
        level: 'info',
        message: 'inside',
        service: 'test',
      },
      {
        timestamp: new Date('2026-01-01T00:00:01.250Z'),
        level: 'info',
        message: 'outside',
        service: 'test',
      },
    ]);

    const service = new LogQueryService(storage);
    const rows = await service.filterByTimeRange(
      new Date('2026-01-01T00:00:00.200Z'),
      new Date('2026-01-01T00:00:00.300Z'),
    );

    expect(rows.map((row) => row.message)).toEqual(['inside']);
    await storage.disconnect();
  });
});
