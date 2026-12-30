/**
 * LogRetentionService
 *
 * Service for log retention and cleanup operations.
 * Handles TTL-based cleanup and manual clearing of logs.
 */

import { Context, Duration, Effect, References } from 'effect';

import type { LogStorageService } from './LogStorageService.js';

const standaloneRunEffect = Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'));

export interface DatabaseSizeRetentionConfig {
  maxBytes: number;
  targetBytes?: number;
  intervalMs: number;
  batchSize?: number;
}

export interface DatabaseSizeRetentionResult {
  sizeBeforeBytes: number | null;
  sizeAfterBytes: number | null;
  deletedEntries: number;
  iterations: number;
  trimmed: boolean;
}

export class LogRetentionService {
  private sizeRetentionTimer: ReturnType<typeof setInterval> | null = null;
  private sizeRetentionRunPromise: Promise<void> | null = null;

  constructor(
    private storage: LogStorageService,
    private logger: { warn(message: string): void } = console,
  ) {}

  /**
   * Clean up old logs based on retention period
   *
   * @param retentionDays - Number of days to retain logs
   * @returns Number of deleted logs
   */
  async cleanupOldLogs(retentionDays: number): Promise<number> {
    try {
      await this.storage.ensureInitialized();

      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

      return this.storage.deleteLogsThrough(cutoffDate.getTime());
    } catch (error) {
      throw new Error(`Failed to cleanup old logs: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Clear all logs from the database
   *
   * @returns Number of deleted logs
   */
  async clearAllLogs(): Promise<number> {
    try {
      return await this.storage.deleteAllLogs();
    } catch (error) {
      throw new Error(`Failed to clear all logs: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Clean up logs when the database exceeds a size threshold.
   */
  async cleanupOversizedDatabase(
    config: DatabaseSizeRetentionConfig,
    periodic = false,
  ): Promise<DatabaseSizeRetentionResult> {
    try {
      if (!Number.isFinite(config.maxBytes) || config.maxBytes <= 0) {
        throw new Error('maxBytes must be a positive number');
      }

      if (!Number.isFinite(config.intervalMs) || config.intervalMs <= 0) {
        throw new Error('intervalMs must be a positive number');
      }

      const batchSize = config.batchSize ?? 1000;
      const targetBytes = Math.min(config.targetBytes ?? Math.floor(config.maxBytes * 0.9), config.maxBytes);
      if (!Number.isFinite(targetBytes) || targetBytes <= 0) {
        throw new Error('targetBytes must be a positive number');
      }
      if (!Number.isInteger(batchSize) || batchSize <= 0) {
        throw new Error('batchSize must be a positive integer');
      }
      const sizeBeforeBytes = await this.storage.getDatabaseSizeBytes();
      if (sizeBeforeBytes === null || sizeBeforeBytes <= config.maxBytes) {
        return {
          sizeBeforeBytes,
          sizeAfterBytes: sizeBeforeBytes,
          deletedEntries: 0,
          iterations: 0,
          trimmed: false,
        };
      }

      let currentSize = await this.storage.getLiveDataBytes();
      let deletedEntries = 0;
      let iterations = 0;

      // Reuse free pages between scheduled runs; a large physical file is not a reason to trim again.
      const threshold = periodic && currentSize <= config.maxBytes ? config.maxBytes : targetBytes;
      while (currentSize > threshold) {
        if (periodic && iterations > 0) await standaloneRunEffect(Effect.sleep(Duration.millis(0)));
        const deleted = await this.storage.deleteOldestEntries(batchSize);
        if (deleted === 0) break;
        deletedEntries += deleted;
        iterations += 1;
        currentSize = await this.storage.getLiveDataBytes();
      }

      // Only explicit maintenance should rewrite the entire database.
      if (!periodic) await this.storage.compactDatabase();
      const sizeAfterBytes = await this.storage.getDatabaseSizeBytes();

      return {
        sizeBeforeBytes,
        sizeAfterBytes,
        deletedEntries,
        iterations,
        trimmed: deletedEntries > 0,
      };
    } catch (error) {
      throw new Error(
        `Failed to cleanup oversized database: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Start a periodic monitor that trims the database when it exceeds the threshold.
   */
  startSizeRetentionMonitor(config: DatabaseSizeRetentionConfig): () => void {
    this.stopSizeRetentionMonitor();

    const run = async () => {
      if (this.sizeRetentionRunPromise) {
        return;
      }

      this.sizeRetentionRunPromise = (async () => {
        try {
          await this.cleanupOversizedDatabase(config, true);
        } catch (error) {
          this.logger.warn(
            `Failed to run periodic database retention: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          this.sizeRetentionRunPromise = null;
        }
      })();

      await this.sizeRetentionRunPromise;
    };

    void run();
    this.sizeRetentionTimer = setInterval(() => {
      void run();
    }, config.intervalMs);
    this.sizeRetentionTimer.unref?.();

    return () => {
      this.stopSizeRetentionMonitor();
    };
  }

  /**
   * Stop the periodic size retention monitor.
   */
  stopSizeRetentionMonitor(): void {
    if (this.sizeRetentionTimer) {
      clearInterval(this.sizeRetentionTimer);
      this.sizeRetentionTimer = null;
    }
  }
}
