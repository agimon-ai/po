/**
 * LogRetentionService Tests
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

import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveDatabaseRetentionConfig } from '../../src/services/DatabaseRetentionConfig.js';
import { LogRetentionService } from '../../src/services/LogRetentionService';

describe('LogRetentionService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should be a class that can be imported', () => {
    expect(LogRetentionService).toBeDefined();
    expect(typeof LogRetentionService).toBe('function');
  });

  it('should have required methods defined on prototype', () => {
    expect(LogRetentionService.prototype.cleanupOldLogs).toBeDefined();
    expect(LogRetentionService.prototype.clearAllLogs).toBeDefined();
    expect(LogRetentionService.prototype.cleanupOversizedDatabase).toBeDefined();
    expect(LogRetentionService.prototype.startSizeRetentionMonitor).toBeDefined();
    expect(LogRetentionService.prototype.stopSizeRetentionMonitor).toBeDefined();
  });

  it('uses a millisecond cutoff when deleting expired logs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T00:00:00.500Z'));
    const run = vi.fn(() => 1);
    const storage = { ensureInitialized: vi.fn(), deleteLogsThrough: run };
    const service = new LogRetentionService(storage as any);
    await service.cleanupOldLogs(7);

    expect(run).toHaveBeenCalledWith(new Date('2026-01-08T00:00:00.500Z').getTime());
  });

  it('should skip size cleanup when the database is already under the limit', async () => {
    const storage = {
      getDatabaseSizeBytes: vi.fn().mockResolvedValue(128),
      deleteOldestEntries: vi.fn(),
      compactDatabase: vi.fn(),
    };

    const service = new LogRetentionService(storage as any);
    const result = await service.cleanupOversizedDatabase({
      maxBytes: 256,
      targetBytes: 192,
      intervalMs: 1000,
      batchSize: 10,
    });

    expect(result).toEqual({
      sizeBeforeBytes: 128,
      sizeAfterBytes: 128,
      deletedEntries: 0,
      iterations: 0,
      trimmed: false,
    });
    expect(storage.deleteOldestEntries).not.toHaveBeenCalled();
    expect(storage.compactDatabase).not.toHaveBeenCalled();
  });

  it('deletes oldest entries in batches but compacts only once', async () => {
    const storage = {
      getDatabaseSizeBytes: vi.fn().mockResolvedValueOnce(512).mockResolvedValueOnce(180),
      getLiveDataBytes: vi.fn().mockResolvedValueOnce(500).mockResolvedValueOnce(300).mockResolvedValueOnce(180),
      deleteOldestEntries: vi.fn().mockResolvedValue(5),
      compactDatabase: vi.fn().mockResolvedValue(undefined),
    };

    const service = new LogRetentionService(storage as any);
    const result = await service.cleanupOversizedDatabase({
      maxBytes: 256,
      targetBytes: 200,
      intervalMs: 1000,
      batchSize: 5,
    });

    expect(storage.deleteOldestEntries).toHaveBeenCalledTimes(2);
    expect(storage.deleteOldestEntries).toHaveBeenCalledWith(5);
    expect(storage.compactDatabase).toHaveBeenCalledTimes(1);
    expect(result.deletedEntries).toBe(10);
    expect(result.iterations).toBe(2);
    expect(result.trimmed).toBe(true);
    expect(result.sizeBeforeBytes).toBe(512);
    expect(result.sizeAfterBytes).toBe(180);
  });

  it('reclaims freed pages without deleting rows when live data already fits', async () => {
    const storage = {
      getDatabaseSizeBytes: vi.fn().mockResolvedValueOnce(512).mockResolvedValueOnce(180),
      getLiveDataBytes: vi.fn().mockResolvedValue(180),
      deleteOldestEntries: vi.fn(),
      compactDatabase: vi.fn().mockResolvedValue(undefined),
    };
    const result = await new LogRetentionService(storage as any).cleanupOversizedDatabase({
      maxBytes: 256,
      targetBytes: 200,
      intervalMs: 1000,
    });
    expect(storage.deleteOldestEntries).not.toHaveBeenCalled();
    expect(storage.compactDatabase).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      sizeBeforeBytes: 512,
      sizeAfterBytes: 180,
      deletedEntries: 0,
      iterations: 0,
      trimmed: false,
    });
  });

  it('stops when no rows remain even if the schema exceeds the target', async () => {
    const storage = {
      getDatabaseSizeBytes: vi.fn().mockResolvedValue(512),
      getLiveDataBytes: vi.fn().mockResolvedValue(512),
      deleteOldestEntries: vi.fn().mockResolvedValue(0),
      compactDatabase: vi.fn().mockResolvedValue(undefined),
    };
    const result = await new LogRetentionService(storage as any).cleanupOversizedDatabase({
      maxBytes: 256,
      targetBytes: 200,
      intervalMs: 1000,
    });
    expect(storage.deleteOldestEntries).toHaveBeenCalledTimes(1);
    expect(storage.compactDatabase).toHaveBeenCalledTimes(1);
    expect(result.deletedEntries).toBe(0);
    expect(result.iterations).toBe(0);
  });

  it.each([{ targetBytes: -1 }, { batchSize: 0 }, { batchSize: 1.5 }])(
    'rejects invalid retention settings: %j',
    async (options) => {
      const storage = { getDatabaseSizeBytes: vi.fn() };
      await expect(
        new LogRetentionService(storage as any).cleanupOversizedDatabase({
          maxBytes: 256,
          intervalMs: 1000,
          ...options,
        }),
      ).rejects.toThrow();
      expect(storage.getDatabaseSizeBytes).not.toHaveBeenCalled();
    },
  );
});

it('targets two typical days of logs without altering explicit retention budgets', () => {
  expect(resolveDatabaseRetentionConfig()).toMatchObject({ maxBytes: 3_000_000_000, targetBytes: 2_850_000_000 });
  expect(resolveDatabaseRetentionConfig({ env: { LOG_SINK_DB_MAX_BYTES: '1000' } })).toMatchObject({
    maxBytes: 1000,
    targetBytes: 900,
  });
  expect(resolveDatabaseRetentionConfig({ dbMaxBytes: '1000', dbTargetBytes: '750' })).toMatchObject({
    maxBytes: 1000,
    targetBytes: 750,
  });
});
