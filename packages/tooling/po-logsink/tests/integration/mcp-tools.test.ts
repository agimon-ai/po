/**
 * MCP Tools Integration Tests
 *
 * Tests log-sink tool classes end-to-end with realistic log data.
 * Verifies CallToolResult format compliance and tool functionality.
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { vi, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Container, createContainer, LogStorageServiceTag } from '../../src/container/index.js';
import type { LogStorageService } from '../../src/services/LogStorageService.js';
import { AnalyzeErrorsTool } from '../../src/tools/AnalyzeErrorsTool.js';
import { ClearLogsTool } from '../../src/tools/ClearLogsTool.js';
import { GetLogStatsTool } from '../../src/tools/GetLogStatsTool.js';
import { GetServicesTool } from '../../src/tools/GetServicesTool.js';
import { GetTraceTimelineTool } from '../../src/tools/GetTraceTimelineTool.js';
import { QueryLogsTool } from '../../src/tools/QueryLogsTool.js';
import { SearchLogsTool } from '../../src/tools/SearchLogsTool.js';

function getTextContent(result: CallToolResult): string {
  const content = result.content[0];
  if (content?.type !== 'text') {
    throw new Error('Expected text content');
  }
  return content.text;
}

describe('MCP Tools Integration Tests', () => {
  let container: Container;
  let logStorageService: LogStorageService;
  let queryLogsTool: QueryLogsTool;
  let searchLogsTool: SearchLogsTool;
  let getTraceTimelineTool: GetTraceTimelineTool;
  let analyzeErrorsTool: AnalyzeErrorsTool;
  let getLogStatsTool: GetLogStatsTool;
  let getServicesTool: GetServicesTool;
  let clearLogsTool: ClearLogsTool;

  afterEach(() => {
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-15T11:00:00Z'));
    container = createContainer();
    logStorageService = container.get(LogStorageServiceTag);

    // Initialize in-memory database (auto-runs migrations)
    await logStorageService.initializeDatabase(':memory:', true);

    // Initialize all tools
    queryLogsTool = new QueryLogsTool(container);
    searchLogsTool = new SearchLogsTool(container);
    getTraceTimelineTool = new GetTraceTimelineTool(container);
    analyzeErrorsTool = new AnalyzeErrorsTool(container);
    getLogStatsTool = new GetLogStatsTool(container);
    getServicesTool = new GetServicesTool(container);
    clearLogsTool = new ClearLogsTool(container);

    // Insert test data for tools to work with
    const traceId = 'a1b2c3d4e5f6789012345678901234ab';
    await logStorageService.insertBatch([
      {
        timestamp: new Date('2026-01-15T10:00:00Z'),
        level: 'info',
        message: 'Request received',
        service: 'api-gateway',
        traceId,
        spanId: '1234567890abcdef',
        metadata: { method: 'GET', path: '/api/users' },
      },
      {
        timestamp: new Date('2026-01-15T10:00:01Z'),
        level: 'debug',
        message: 'Fetching user data',
        service: 'user-service',
        traceId,
        spanId: 'abcdef1234567890',
        parentSpanId: '1234567890abcdef',
      },
      {
        timestamp: new Date('2026-01-15T10:00:02Z'),
        level: 'error',
        message: 'Database connection failed',
        service: 'user-service',
        traceId,
        spanId: 'fedcba0987654321',
        parentSpanId: 'abcdef1234567890',
        errorType: 'DatabaseError',
        errorMessage: 'Connection timeout',
        errorStack: 'Error: Connection timeout\n  at Database.connect',
      },
      {
        timestamp: new Date('2026-01-15T10:00:03Z'),
        level: 'warn',
        message: 'Retrying database connection',
        service: 'user-service',
        traceId,
        spanId: '9876543210fedcba',
      },
      {
        timestamp: new Date('2026-01-15T10:01:00Z'),
        level: 'info',
        message: 'Another request received',
        service: 'api-gateway',
      },
      {
        timestamp: new Date('2026-01-15T10:02:00Z'),
        level: 'error',
        message: 'Validation error',
        service: 'api-gateway',
        errorType: 'ValidationError',
        errorMessage: 'Invalid email format',
      },
      {
        timestamp: new Date('2026-01-15T10:03:00Z'),
        level: 'info',
        message: 'Rendered sequence-opening-proof-primary preview',
        service: 'asset-review',
      },
      {
        timestamp: new Date('2026-01-15T10:04:00Z'),
        level: 'error',
        message: '[SPAN] nested failure',
        service: 'browse-tool-extension',
        signalType: 'span',
        durationMs: 25,
      },
    ]);
  });

  describe('query_logs Tool', () => {
    it('should return CallToolResult format', async () => {
      const result = await queryLogsTool.execute({});

      expect(result).toHaveProperty('content');
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content.length).toBeGreaterThan(0);
      expect(result.content[0]).toHaveProperty('type', 'text');
      expect(result.content[0]).toHaveProperty('text');
    });

    it('should query logs by level', async () => {
      const result = await queryLogsTool.execute({ level: 'error' });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Database connection failed');
      expect(text).toContain('Validation error');
    });

    it('should query logs by traceId', async () => {
      const result = await queryLogsTool.execute({
        traceId: 'a1b2c3d4e5f6789012345678901234ab',
      });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Request received');
      expect(text).toContain('Fetching user data');
      expect(text).toContain('Database connection failed');
    });

    it('should query logs by service', async () => {
      const result = await queryLogsTool.execute({ service: 'api-gateway' });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('api-gateway');
      expect(text).not.toContain('user-service');
    });
  });

  describe('search_logs Tool', () => {
    it('should return CallToolResult format', async () => {
      const result = await searchLogsTool.execute({ searchQuery: 'request', mode: 'fts' });

      expect(result).toHaveProperty('content');
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]).toHaveProperty('type', 'text');
    });

    it('should search logs by text query', async () => {
      const result = await searchLogsTool.execute({ searchQuery: 'database', mode: 'fts' });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Database connection failed');
      expect(text).toContain('Retrying database connection');
    });

    it('should filter logs without a text query', async () => {
      const result = await searchLogsTool.execute({ level: 'error' });

      expect(result.isError).toBeUndefined();
      const payload = JSON.parse(getTextContent(result));
      expect(payload.mode).toBe('filter');
      expect(payload.count).toBe(2);
      expect(payload.results.map((log: { message: string }) => log.message)).toEqual([
        'Validation error',
        'Database connection failed',
      ]);
    });

    it('should accept query as the full-text alias', async () => {
      const result = await searchLogsTool.execute({ query: 'timeout', mode: 'fts' });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Database connection failed');
      expect(text).toContain('"count": 1');
    });

    it('should combine full-text search with structured filters', async () => {
      const result = await searchLogsTool.execute({
        query: 'database',
        mode: 'fts',
        errorType: 'DatabaseError',
      });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Database connection failed');
      expect(text).not.toContain('Retrying database connection');
      expect(text).toContain('"count": 1');
    });

    it('should search in error messages', async () => {
      const result = await searchLogsTool.execute({ searchQuery: 'timeout', mode: 'fts' });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      // Search finds logs that match in message or error_message fields
      expect(text).toContain('Database connection failed');
      expect(text).toContain('"count": 1');
    });

    it('should safely search hyphenated identifiers as normal text', async () => {
      const result = await searchLogsTool.execute({
        searchQuery: 'sequence-opening-proof-primary',
        mode: 'fts',
      });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Rendered sequence-opening-proof-primary preview');
      expect(text).toContain('"count": 1');
    });

    it('should keep quoted hyphenated phrase search working', async () => {
      const result = await searchLogsTool.execute({
        searchQuery: '"sequence-opening-proof-primary"',
        mode: 'fts',
      });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Rendered sequence-opening-proof-primary preview');
      expect(text).toContain('"count": 1');
    });

    it('should match tokenized forms of hyphenated identifiers', async () => {
      const result = await searchLogsTool.execute({
        searchQuery: 'sequence opening proof primary',
        mode: 'fts',
      });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('Rendered sequence-opening-proof-primary preview');
      expect(text).toContain('"count": 1');
    });

    it('should preserve FTS boolean operators and prefix matching', async () => {
      const booleanResult = await searchLogsTool.execute({
        searchQuery: 'database OR timeout',
        mode: 'fts',
      });
      const prefixResult = await searchLogsTool.execute({
        searchQuery: 'datab*',
        mode: 'fts',
      });

      expect(booleanResult.isError).toBeUndefined();
      expect(getTextContent(booleanResult)).toContain('Database connection failed');
      expect(getTextContent(booleanResult)).toContain('Retrying database connection');
      expect(prefixResult.isError).toBeUndefined();
      expect(getTextContent(prefixResult)).toContain('Database connection failed');
      expect(getTextContent(prefixResult)).toContain('Retrying database connection');
    });
  });

  describe('get_trace_timeline Tool', () => {
    it('should return CallToolResult format', async () => {
      const result = await getTraceTimelineTool.execute({
        traceId: 'a1b2c3d4e5f6789012345678901234ab',
      });

      expect(result).toHaveProperty('content');
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]).toHaveProperty('type', 'text');
    });

    it('should return timeline ordered by timestamp', async () => {
      const result = await getTraceTimelineTool.execute({
        traceId: 'a1b2c3d4e5f6789012345678901234ab',
      });

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);

      // Check that logs appear in chronological order
      const requestIdx = text.indexOf('Request received');
      const fetchIdx = text.indexOf('Fetching user data');
      const errorIdx = text.indexOf('Database connection failed');

      expect(requestIdx).toBeGreaterThan(-1);
      expect(fetchIdx).toBeGreaterThan(requestIdx);
      expect(errorIdx).toBeGreaterThan(fetchIdx);
    });
  });

  describe('analyze_errors Tool', () => {
    it('should return CallToolResult format', async () => {
      const result = await analyzeErrorsTool.execute({});

      expect(result).toHaveProperty('content');
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]).toHaveProperty('type', 'text');
    });

    it('should analyze error patterns', async () => {
      const result = await analyzeErrorsTool.execute({});

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('DatabaseError');
      expect(text).toContain('ValidationError');
    });
  });

  describe('get_log_stats Tool', () => {
    it('should return CallToolResult format', async () => {
      const result = await getLogStatsTool.execute({});

      expect(result).toHaveProperty('content');
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]).toHaveProperty('type', 'text');
    });

    it('should return stats for all levels', async () => {
      const result = await getLogStatsTool.execute({});

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('info');
      expect(text).toContain('error');
    });

    it('should exclude spans from default counts while allowing explicit signal counts', async () => {
      const logsOnly = await getLogStatsTool.execute({ groupBy: 'signal' });
      const allSignals = await getLogStatsTool.execute({ groupBy: 'signal', signalType: 'all' });

      const logsPayload = JSON.parse(getTextContent(logsOnly));
      const allPayload = JSON.parse(getTextContent(allSignals));
      expect(logsPayload.totalEntries).toBe(7);
      expect(allPayload.totalEntries).toBe(8);
      expect(allPayload.statistics).toEqual(
        expect.arrayContaining([expect.objectContaining({ value: 'span', count: 1 })]),
      );
    });
  });

  describe('get_services Tool', () => {
    it('should return CallToolResult format', async () => {
      const result = await getServicesTool.execute({});

      expect(result).toHaveProperty('content');
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]).toHaveProperty('type', 'text');
    });

    it('should list all unique services', async () => {
      const result = await getServicesTool.execute({});

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('api-gateway');
      expect(text).toContain('user-service');
    });
  });

  describe('clear_logs Tool', () => {
    it('should return CallToolResult format', async () => {
      const result = await clearLogsTool.execute({});

      expect(result).toHaveProperty('content');
      expect(Array.isArray(result.content)).toBe(true);
      expect(result.content[0]).toHaveProperty('type', 'text');
    });

    it('should clear all logs', async () => {
      const result = await clearLogsTool.execute({});

      if (result.isError) {
        console.error('Clear logs error:', getTextContent(result));
        throw new Error(`Clear logs failed: ${getTextContent(result)}`);
      }

      expect(result.isError).toBeUndefined();
      const text = getTextContent(result);
      expect(text).toContain('6');

      // Verify logs are cleared
      const queryResult = await queryLogsTool.execute({});
      const queryText = getTextContent(queryResult);
      expect(queryText).toContain('0');
    });
  });
});
