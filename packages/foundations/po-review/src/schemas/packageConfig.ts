export interface PoReviewPackageConfig {
  readonly reviewModels: readonly string[];
  readonly reviewFallback: 'any' | 'configured';
  readonly reviewTimeoutMs: number;
}

export const MIN_REVIEW_TIMEOUT_MS = 1_000;
export const DEFAULT_REVIEW_TIMEOUT_MS = 45_000;
export const MAX_REVIEW_TIMEOUT_MS = 120_000;

export function clampReviewTimeout(timeout: number): number {
  return Number.isFinite(timeout)
    ? Math.max(MIN_REVIEW_TIMEOUT_MS, Math.min(MAX_REVIEW_TIMEOUT_MS, Math.trunc(timeout)))
    : DEFAULT_REVIEW_TIMEOUT_MS;
}

/**
 * Parses `@agimon-ai/po-review` plugin configuration for a session binding.
 * Explicitly accepts and ignores legacy `@agimon-ai/po-lint` code-review keys
 * (`reviewConcurrency`, `globalReviewConcurrency`, `maxTokens`) without failing.
 * Never falls back to reading `@agimon-ai/po-lint` config.
 */
export function parsePoReviewPackageConfig(raw: unknown): PoReviewPackageConfig {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      reviewModels: [],
      reviewFallback: 'any',
      reviewTimeoutMs: DEFAULT_REVIEW_TIMEOUT_MS,
    };
  }
  const record = raw as Record<string, unknown>;
  const reviewModels: string[] = [];
  if (typeof record.reviewModel === 'string' && record.reviewModel.trim().length > 0) {
    reviewModels.push(record.reviewModel.trim());
  } else if (Array.isArray(record.reviewModel)) {
    for (const item of record.reviewModel) {
      if (typeof item === 'string' && item.trim().length > 0) reviewModels.push(item.trim());
    }
  }
  const reviewFallback = record.reviewFallback === 'configured' ? 'configured' : 'any';
  const rawTimeout = record.reviewTimeoutMs;
  const reviewTimeoutMs = typeof rawTimeout === 'number' ? clampReviewTimeout(rawTimeout) : DEFAULT_REVIEW_TIMEOUT_MS;
  return {
    reviewModels,
    reviewFallback,
    reviewTimeoutMs,
  };
}
