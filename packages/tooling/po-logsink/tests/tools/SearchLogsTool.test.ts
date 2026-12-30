/**
 * SearchLogsTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Test input validation
 * - Verify ToolResult structure
 * - Check both success and error paths
 * - Mock external dependencies and services
 */

import { describe, expect, it, vi } from 'vitest';

import {
  type Container,
  LogQueryServiceTag,
  LogSearchServiceTag,
  SemanticSearchServiceTag,
} from '../../src/container/index.js';
import { SearchLogsTool } from '../../src/tools/SearchLogsTool';

describe('SearchLogsTool', () => {
  it('should be a class that can be imported', () => {
    expect(SearchLogsTool).toBeDefined();
    expect(typeof SearchLogsTool).toBe('function');
  });

  function fixture() {
    const searchService = {
      searchLogsPaginated: vi.fn().mockResolvedValue({
        results: [
          {
            id: '01',
            timestamp: new Date('2026-01-01T00:00:00.000Z'),
            level: 'error',
            message: 'fts result',
            traceId: null,
            spanId: null,
            parentSpanId: null,
            service: 'api',
            hostname: null,
            pid: null,
            metadata: null,
            errorType: null,
            errorMessage: null,
            errorStack: null,
            rank: 1,
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
      }),
    };
    const queryService = {
      queryLogs: vi.fn(),
    };
    const semanticSearchService = {
      isAvailable: vi.fn().mockResolvedValue(false),
      searchLogs: vi.fn(),
    };
    const container = {
      get: (token: unknown) => {
        if (token === LogQueryServiceTag) {
          return queryService;
        }

        if (token === LogSearchServiceTag) {
          return searchService;
        }

        if (token === SemanticSearchServiceTag) {
          return semanticSearchService;
        }

        throw new Error(`Unexpected token: ${String(token)}`);
      },
    } as unknown as Container;

    const tool = new SearchLogsTool(container);
    return { tool, searchService, semanticSearchService };
  }
  it('falls back to FTS when semantic search is unavailable', async () => {
    const { tool, searchService, semanticSearchService } = fixture();
    const result = await tool.execute({ searchQuery: 'error', mode: 'hybrid' });
    const content = result.content[0];
    if (content?.type !== 'text') {
      throw new Error('Expected text content');
    }
    const payload = JSON.parse(content.text);

    expect(semanticSearchService.isAvailable).toHaveBeenCalledTimes(1);
    expect(semanticSearchService.searchLogs).not.toHaveBeenCalled();
    expect(searchService.searchLogsPaginated).toHaveBeenCalledTimes(1);
    expect(payload.mode).toBe('fts');
    expect(payload.count).toBe(1);
    expect(payload.results[0].message).toBe('fts result');
  });
  it('defaults to FTS without probing embeddings', async () => {
    const { tool, searchService, semanticSearchService } = fixture();
    await tool.execute({ query: 'error' });
    expect(semanticSearchService.isAvailable).not.toHaveBeenCalled();
    expect(searchService.searchLogsPaginated).toHaveBeenCalledTimes(1);
    expect(semanticSearchService.searchLogs).not.toHaveBeenCalled();
  });
  it('rejects unsupported options before searching', async () => {
    const { tool, semanticSearchService } = fixture();
    for (const mode of ['hybrid', 'semantic']) {
      for (const options of [{ offset: 1 }, { includeTotal: true }, { order: 'asc' }])
        expect((await tool.execute({ query: 'error', mode, ...options })).isError).toBe(true);
    }
    expect(semanticSearchService.isAvailable).not.toHaveBeenCalled();
  });
  it('reports semantic top hits without claiming completeness', async () => {
    const { tool, semanticSearchService } = fixture();
    semanticSearchService.isAvailable.mockResolvedValue(true);
    semanticSearchService.searchLogs.mockResolvedValue([]);
    const result = await tool.execute({ query: 'error', mode: 'semantic' });
    const content = result.content[0];
    if (content?.type !== 'text') throw new Error('Expected text');
    const payload = JSON.parse(content.text);
    expect(payload).toMatchObject({ mode: 'semantic', paginationSupported: false, count: 0 });
    expect(payload).not.toHaveProperty('total');
    expect(payload).not.toHaveProperty('truncated');
  });
});
