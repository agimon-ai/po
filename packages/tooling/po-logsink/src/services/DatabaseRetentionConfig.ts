/**
 * Database retention configuration helpers.
 */

import type { DatabaseSizeRetentionConfig } from './LogRetentionService.js';

export const DEFAULT_DATABASE_MAX_BYTES = 3_000_000_000;
export const DEFAULT_DATABASE_TARGET_RATIO = 0.95;
export const DEFAULT_DATABASE_RETENTION_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_DATABASE_RETENTION_BATCH_SIZE = 1000;

interface RetentionConfigInput {
  dbMaxBytes?: string;
  dbTargetBytes?: string;
  dbRetentionIntervalMs?: string;
  dbRetentionBatchSize?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

function parsePositiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid database retention value: ${value}`);
  }

  return parsed;
}

export function resolveDatabaseRetentionConfig(input: RetentionConfigInput = {}): DatabaseSizeRetentionConfig {
  const env = input.env ?? {};
  const override = input.dbMaxBytes ?? env.LOG_SINK_DB_MAX_BYTES;
  const maxBytes = parsePositiveInteger(override, DEFAULT_DATABASE_MAX_BYTES);
  const targetBytesRaw = parsePositiveInteger(
    input.dbTargetBytes ?? env.LOG_SINK_DB_TARGET_BYTES,
    Math.floor(maxBytes * (override ? 0.9 : DEFAULT_DATABASE_TARGET_RATIO)),
  );
  const targetBytes = Math.min(targetBytesRaw, maxBytes);
  const intervalMs = parsePositiveInteger(
    input.dbRetentionIntervalMs ?? env.LOG_SINK_DB_RETENTION_INTERVAL_MS,
    DEFAULT_DATABASE_RETENTION_INTERVAL_MS,
  );
  const batchSize = parsePositiveInteger(
    input.dbRetentionBatchSize ?? env.LOG_SINK_DB_RETENTION_BATCH_SIZE,
    DEFAULT_DATABASE_RETENTION_BATCH_SIZE,
  );

  return {
    maxBytes,
    targetBytes,
    intervalMs,
    batchSize,
  };
}
