import type { JsonObject } from '@agimon-ai/po-contract/json';

import type { EphemeralForkUsage } from '../../types/ephemeralFork';

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Keeps only finite, non-negative numeric usage fields.
 * Returns `undefined` when no valid field is present so absent usage stays unavailable.
 */
export function sanitizeEphemeralForkUsage(usage: EphemeralForkUsage | undefined): EphemeralForkUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const inputTokens = finiteNonNegative(usage.inputTokens);
  const outputTokens = finiteNonNegative(usage.outputTokens);
  const cacheReadTokens = finiteNonNegative(usage.cacheReadTokens);
  const cacheWriteTokens = finiteNonNegative(usage.cacheWriteTokens);
  const totalTokens = finiteNonNegative(usage.totalTokens);
  const cost = finiteNonNegative(usage.cost);
  const cleaned: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
    cost?: number;
  } = {};
  if (inputTokens !== undefined) cleaned.inputTokens = inputTokens;
  if (outputTokens !== undefined) cleaned.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) cleaned.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) cleaned.cacheWriteTokens = cacheWriteTokens;
  if (totalTokens !== undefined) cleaned.totalTokens = totalTokens;
  if (cost !== undefined) cleaned.cost = cost;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/**
 * Adds a sanitized usage delta into an existing aggregate without fabricating missing fields.
 * Returns `undefined` when neither input contains any valid field.
 */
export function addEphemeralForkUsage(
  base: EphemeralForkUsage | undefined,
  delta: EphemeralForkUsage | undefined,
): EphemeralForkUsage | undefined {
  const left = sanitizeEphemeralForkUsage(base);
  const right = sanitizeEphemeralForkUsage(delta);
  if (!left) return right;
  if (!right) return left;

  const sumField = (a: number | undefined, b: number | undefined): number | undefined => {
    if (a === undefined) return b;
    if (b === undefined) return a;
    const sum = a + b;
    return Number.isFinite(sum) && sum >= 0 ? sum : undefined;
  };

  const merged: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
    cost?: number;
  } = {};
  const inputTokens = sumField(left.inputTokens, right.inputTokens);
  const outputTokens = sumField(left.outputTokens, right.outputTokens);
  const cacheReadTokens = sumField(left.cacheReadTokens, right.cacheReadTokens);
  const cacheWriteTokens = sumField(left.cacheWriteTokens, right.cacheWriteTokens);
  const totalTokens = sumField(left.totalTokens, right.totalTokens);
  const cost = sumField(left.cost, right.cost);

  if (inputTokens !== undefined) merged.inputTokens = inputTokens;
  if (outputTokens !== undefined) merged.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) merged.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) merged.cacheWriteTokens = cacheWriteTokens;
  if (totalTokens !== undefined) merged.totalTokens = totalTokens;
  if (cost !== undefined) merged.cost = cost;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extracts an explicit evaluation correlation identifier from fork metadata.
 * Never falls back to session identifiers.
 */
export function extractEvaluationCorrelationId(metadata: JsonObject | undefined): string | undefined {
  if (!metadata) return undefined;
  return (
    nonEmptyString(metadata['wake.evaluation_id']) ??
    nonEmptyString(metadata.evaluationId) ??
    (metadata.kind === 'wake-evaluation' ? nonEmptyString(metadata.requestId) : undefined)
  );
}

/**
 * Maps sanitized fork usage fields to standard `gen_ai.usage.*` telemetry attributes.
 * Missing, non-finite, or negative fields are omitted so absent usage stays unavailable.
 */
export function toEphemeralForkUsageTelemetryAttributes(usage: EphemeralForkUsage | undefined): Record<string, number> {
  const sanitized = sanitizeEphemeralForkUsage(usage);
  if (!sanitized) return {};
  const attrs: Record<string, number> = {};
  if (sanitized.inputTokens !== undefined) attrs['gen_ai.usage.input_tokens'] = sanitized.inputTokens;
  if (sanitized.outputTokens !== undefined) attrs['gen_ai.usage.output_tokens'] = sanitized.outputTokens;
  if (sanitized.cacheReadTokens !== undefined) attrs['gen_ai.usage.cache_read_tokens'] = sanitized.cacheReadTokens;
  if (sanitized.cacheWriteTokens !== undefined) attrs['gen_ai.usage.cache_write_tokens'] = sanitized.cacheWriteTokens;
  if (sanitized.totalTokens !== undefined) attrs['gen_ai.usage.total_tokens'] = sanitized.totalTokens;
  if (sanitized.cost !== undefined) attrs['gen_ai.usage.cost'] = sanitized.cost;
  return attrs;
}
