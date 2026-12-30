/**
 * SemanticSearchService Tests
 */

import { describe, expect, it, vi } from 'vitest';

import { SemanticSearchService } from '../../src/services/SemanticSearchService.js';

describe('SemanticSearchService', () => {
  it('falls back to FTS when embeddings are unavailable', async () => {
    const storage = {
      ensureInitialized: vi.fn().mockResolvedValue(undefined),
      getSqliteClient: vi.fn(),
    } as any;
    const searchService = {
      searchLogsPaginated: vi.fn().mockResolvedValue({
        results: [
          {
            id: '01',
            timestamp: new Date('2026-01-01T00:00:00.000Z'),
            level: 'error',
            message: 'fallback result',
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
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            rank: 1,
          },
        ],
        total: 1,
      }),
    } as any;
    const embeddings = {
      isAvailable: vi.fn().mockResolvedValue(false),
      searchLogs: vi.fn(),
      embedText: vi.fn(),
      indexLogs: vi.fn(),
    } as any;

    const service = new SemanticSearchService(storage, searchService, embeddings);
    const result = await service.searchLogsPaginated('timeout', {}, 25);

    expect(storage.ensureInitialized).toHaveBeenCalledTimes(1);
    expect(embeddings.isAvailable).toHaveBeenCalledTimes(1);
    expect(searchService.searchLogsPaginated).toHaveBeenCalledWith(
      'timeout',
      { includeTotal: true, order: 'relevance' },
      25,
    );
    expect(result.total).toBe(1);
    expect(result.results[0].message).toBe('fallback result');
  });

  it('ranks semantic results in-process without sqlite vector extensions', async () => {
    const storage = {
      ensureInitialized: vi.fn().mockResolvedValue(undefined),
      getSqliteClient: vi.fn().mockReturnValue({
        prepare: vi.fn().mockReturnValue({
          get: vi.fn().mockReturnValue({ total: 2 }),
          all: vi.fn().mockReturnValue([
            {
              id: '01',
              timestamp: 1768471200,
              level: 'info',
              message: 'close match',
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
              createdAt: 1768471200,
              embedding: JSON.stringify([1, 0]),
            },
            {
              id: '02',
              timestamp: 1768471201,
              level: 'error',
              message: 'far match',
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
              createdAt: 1768471201,
              embedding: JSON.stringify([0, 1]),
            },
          ]),
        }),
      }),
    } as any;
    const searchService = {
      searchLogsPaginated: vi.fn(),
    } as any;
    const embeddings = {
      isAvailable: vi.fn().mockResolvedValue(true),
      searchLogs: vi.fn(),
      embedText: vi.fn().mockResolvedValue([1, 0]),
      indexLogs: vi.fn().mockResolvedValue(undefined),
    } as any;

    const service = new SemanticSearchService(storage, searchService, embeddings);
    vi.spyOn(service as any, 'indexMissingLogs').mockResolvedValue(0);

    const result = await service.searchLogsPaginated('timeout', {}, 25);

    expect(storage.ensureInitialized).toHaveBeenCalledTimes(1);
    expect(embeddings.isAvailable).toHaveBeenCalledTimes(1);
    expect(embeddings.embedText).toHaveBeenCalledWith('timeout');
    expect(result.total).toBe(2);
    expect(result.results[0].message).toBe('close match');
    expect(result.results[1].message).toBe('far match');
  });
});
