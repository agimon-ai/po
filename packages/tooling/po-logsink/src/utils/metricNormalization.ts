export interface ExtractedTokenUsage {
  inputTokens: number;
  totalPromptTokens: number | null;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number | null;
  reasoningOutputTokens: number;
  hasUsage: boolean;
}

/**
 * Nullable auxiliary/evaluator token and cost usage.
 * Absent fields stay `null` and are never fabricated as `0`.
 */
export interface AuxiliaryTokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningOutputTokens: number | null;
  totalTokens: number | null;
  cost: number | null;
}

export interface ExtractedModelProvider {
  model: string | null;
  provider: string | null;
}

const INPUT_TOKEN_PATHS = [
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.prompt_tokens',
  'llm.usage.input_tokens',
  'input_tokens',
  'prompt_tokens',
  'usage.input_tokens',
  'usage.prompt_tokens',
  'response.usage.input_tokens',
  'response.usage.prompt_tokens',
  'usageMetadata.promptTokenCount',
  'promptTokenCount',
];

const OUTPUT_TOKEN_PATHS = [
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.completion_tokens',
  'llm.usage.output_tokens',
  'output_tokens',
  'completion_tokens',
  'usage.output_tokens',
  'usage.completion_tokens',
  'response.usage.output_tokens',
  'response.usage.completion_tokens',
  'usageMetadata.candidatesTokenCount',
  'candidatesTokenCount',
];

const TOTAL_TOKEN_PATHS = [
  'gen_ai.usage.total_tokens',
  'llm.usage.total_tokens',
  'total_tokens',
  'usage.total_tokens',
  'response.usage.total_tokens',
  'usageMetadata.totalTokenCount',
  'totalTokenCount',
];

const CACHED_INPUT_TOKEN_PATHS = [
  'gen_ai.usage.cache_read.input_tokens',
  // Flat spelling emitted by the Pi extension.
  'gen_ai.usage.cache_read_tokens',
  'prompt_tokens_details.cached_tokens',
  'usage.prompt_tokens_details.cached_tokens',
  'response.usage.prompt_tokens_details.cached_tokens',
  'input_tokens_details.cached_tokens',
  'usage.input_tokens_details.cached_tokens',
  'response.usage.input_tokens_details.cached_tokens',
  'usage.metadata.cached_tokens',
  'metadata.cached_tokens',
  'cached_tokens',
];

const CACHE_WRITE_TOKEN_PATHS = ['gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write_tokens'];

const REASONING_OUTPUT_TOKEN_PATHS = [
  'gen_ai.usage.reasoning.output_tokens',
  // Flat spelling emitted by the Pi extension.
  'gen_ai.usage.reasoning_tokens',
  'output_tokens_details.reasoning_tokens',
  'usage.output_tokens_details.reasoning_tokens',
  'response.usage.output_tokens_details.reasoning_tokens',
  'usage.metadata.reasoning_tokens',
  'metadata.reasoning_tokens',
  'reasoning_tokens',
];

const MODEL_PATHS = [
  'model_proxy.model',
  'gen_ai.response.model',
  'gen_ai.request.model',
  'llm.response.model',
  'llm.request.model',
  'response.model',
  'model',
  'modelVersion',
  'requestedModel',
];

const PROVIDER_PATHS = [
  'model_proxy.provider',
  'gen_ai.provider.name',
  'gen_ai.system',
  'llm.provider',
  'provider',
  'provider_name',
  'model_provider',
];

function parseJsonIfObjectString(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }

  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return value;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/** Path segments by path. Reports look up the same few dozen constant paths on every row. */
const pathSegments = new Map<string, readonly string[]>();

function segmentsOf(path: string): readonly string[] {
  let segments = pathSegments.get(path);
  if (segments === undefined) {
    segments = path.split('.');
    pathSegments.set(path, segments);
  }
  return segments;
}

function valueAtPath(root: Record<string, unknown>, path: string): unknown {
  const exact = root[path];
  if (exact !== undefined) {
    return parseJsonIfObjectString(exact);
  }

  const segments = segmentsOf(path);
  // Most rows hold none of these fields, so stop before walking when the first segment is absent.
  if (segments.length === 1 || root[segments[0]!] === undefined) {
    return undefined;
  }

  let current: unknown = root;
  for (const segment of segments) {
    current = parseJsonIfObjectString(current);
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }

    current = (current as Record<string, unknown>)[segment];
    if (current === undefined) {
      return undefined;
    }
  }

  return parseJsonIfObjectString(current);
}

function firstValue(source: unknown, paths: string[]): unknown {
  const root = parseJsonIfObjectString(source);
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return undefined;
  }

  for (const path of paths) {
    const value = valueAtPath(root as Record<string, unknown>, path);
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }

  return undefined;
}

export function coerceMetricNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, value);
  }

  if (typeof value === 'bigint') {
    return Number(value);
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed);
    }
  }

  return null;
}

function numberForPaths(source: unknown, paths: string[]): number | null {
  return coerceMetricNumber(firstValue(source, paths));
}

function stringForPaths(source: unknown, paths: string[]): string | null {
  const value = firstValue(source, paths);
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }

  return null;
}

export function extractTokenUsage(metadata: unknown): ExtractedTokenUsage {
  const inputTokens = numberForPaths(metadata, INPUT_TOKEN_PATHS);
  const outputTokens = numberForPaths(metadata, OUTPUT_TOKEN_PATHS);
  const totalTokens = numberForPaths(metadata, TOTAL_TOKEN_PATHS);
  const cacheReadTokens = numberForPaths(metadata, CACHED_INPUT_TOKEN_PATHS);
  const cacheWriteTokens = numberForPaths(metadata, CACHE_WRITE_TOKEN_PATHS);
  // Pi and Claude Bridge emit disjoint buckets using these flat cache keys.
  // Raw OpenAI and the dotted OpenTelemetry fields report inclusive prompt input.
  const splitCacheRead = numberForPaths(metadata, ['gen_ai.usage.cache_read_tokens']);
  const splitCacheWrite = numberForPaths(metadata, ['gen_ai.usage.cache_write_tokens']);
  const totalPromptTokens = inputTokens === null ? null : inputTokens + (splitCacheRead ?? 0) + (splitCacheWrite ?? 0);
  const reasoningOutputTokens = numberForPaths(metadata, REASONING_OUTPUT_TOKEN_PATHS);

  const resolvedInput = inputTokens ?? 0;
  const resolvedOutput = outputTokens ?? 0;
  const resolvedTotal = totalTokens ?? resolvedInput + resolvedOutput;
  const resolvedReasoning = reasoningOutputTokens ?? 0;

  return {
    inputTokens: resolvedInput,
    totalPromptTokens,
    outputTokens: resolvedOutput,
    totalTokens: resolvedTotal,
    cacheReadTokens,
    reasoningOutputTokens: resolvedReasoning,
    hasUsage:
      inputTokens !== null ||
      outputTokens !== null ||
      totalTokens !== null ||
      cacheReadTokens !== null ||
      cacheWriteTokens !== null ||
      reasoningOutputTokens !== null,
  };
}

export function extractModelProvider(metadata: unknown): ExtractedModelProvider {
  return {
    model: stringForPaths(metadata, MODEL_PATHS),
    provider: stringForPaths(metadata, PROVIDER_PATHS),
  };
}

const AUX_INPUT_TOKEN_PATHS = ['wake.usage.input_tokens', ...INPUT_TOKEN_PATHS];
const AUX_OUTPUT_TOKEN_PATHS = ['wake.usage.output_tokens', ...OUTPUT_TOKEN_PATHS];
const AUX_TOTAL_TOKEN_PATHS = ['wake.usage.total_tokens', ...TOTAL_TOKEN_PATHS];
const AUX_CACHE_READ_TOKEN_PATHS = ['wake.usage.cache_read_tokens', ...CACHED_INPUT_TOKEN_PATHS];
const AUX_CACHE_WRITE_TOKEN_PATHS = ['wake.usage.cache_write_tokens', ...CACHE_WRITE_TOKEN_PATHS];
const AUX_REASONING_TOKEN_PATHS = ['wake.usage.reasoning_tokens', ...REASONING_OUTPUT_TOKEN_PATHS];
const AUX_COST_PATHS = [
  'wake.usage.cost',
  'gen_ai.usage.cost',
  'llm.usage.cost',
  'usage.cost.total',
  'usage.cost',
  'cost',
];

/**
 * Extract auxiliary or evaluator usage while preserving absent fields as `null`.
 * Returns `null` when no usage or cost field is present.
 */
export function extractAuxiliaryUsage(metadata: unknown): AuxiliaryTokenUsage | null {
  const inputTokens = numberForPaths(metadata, AUX_INPUT_TOKEN_PATHS);
  const outputTokens = numberForPaths(metadata, AUX_OUTPUT_TOKEN_PATHS);
  const cacheReadTokens = numberForPaths(metadata, AUX_CACHE_READ_TOKEN_PATHS);
  const cacheWriteTokens = numberForPaths(metadata, AUX_CACHE_WRITE_TOKEN_PATHS);
  const reasoningOutputTokens = numberForPaths(metadata, AUX_REASONING_TOKEN_PATHS);
  const totalTokens = numberForPaths(metadata, AUX_TOTAL_TOKEN_PATHS);
  const cost = numberForPaths(metadata, AUX_COST_PATHS);

  const hasAny =
    inputTokens !== null ||
    outputTokens !== null ||
    cacheReadTokens !== null ||
    cacheWriteTokens !== null ||
    reasoningOutputTokens !== null ||
    totalTokens !== null ||
    cost !== null;

  if (!hasAny) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningOutputTokens,
    totalTokens,
    cost,
  };
}

const PRIVACY_SAFE_ENUM_KEYS = new Set([
  'wake.slot',
  'wake.kind',
  'wake.outcome',
  'wake.disposition',
  'wake.failure_stage',
  'wake.failure_reason',
  'wake.reason',
  'intelligence.contributor',
  'intelligence.stage',
  'intelligence.disposition',
  'intelligence.outcome',
  'disposition',
  'retry.outcome',
  'outcome',
  'status',
  'stage',
  'gen_ai.response.finish_reasons',
]);

const PRIVACY_SAFE_BOOLEAN_KEYS = new Set([
  'wake.fallback_suppressed',
  'intelligence.degraded',
  'degraded',
  'suppressed',
]);

const PRIVACY_SAFE_NUMBER_KEYS = new Set([
  'wake.duration_ms',
  'wake.turns_used',
  'wake.schema_corrections',
  'wake.freshness_refreshes',
  'wake.due_count',
  'wake.covered_count',
  'wake.usage.input_tokens',
  'wake.usage.output_tokens',
  'wake.usage.cache_read_tokens',
  'wake.usage.cache_write_tokens',
  'wake.usage.reasoning_tokens',
  'wake.usage.total_tokens',
  'wake.usage.cost',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.cache_read_tokens',
  'gen_ai.usage.cache_write_tokens',
  'gen_ai.usage.reasoning_tokens',
  'gen_ai.usage.total_tokens',
  'gen_ai.usage.cost',
  'intelligence.eligible_count',
  'intelligence.selected_count',
  'intelligence.deferred_count',
  'intelligence.degraded_count',
  'intelligence.suppressed_count',
  'intelligence.latency_ms',
  'intelligence.duration_ms',
  'intelligence.packet_chars',
  'intelligence.est_tokens',
  'duration_ms',
  'latency_ms',
  'packet_chars',
  'est_tokens',
  'eligible_count',
  'selected_count',
  'deferred_count',
  'degraded_count',
  'suppressed_count',
  'retry.count',
]);

const SAFE_ENUM_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const PRIVATE_VALUE_PATTERN = /(@|file:\/\/|[A-Za-z]:\\|\/Users\/|\/home\/|\/var\/|\/tmp\/|\r|\n)/;
const FORBIDDEN_METRIC_KEY =
  /(prompt|action|thought|evidence|body|path|feedback|email|user|personal|identifier|exception|stack|error\.message|raw|secret|password|authorization|cookie|api[_-]?key|clientsecrethash)/i;

/**
 * Normalize metadata into strictly allowlisted, privacy-safe proactive/intelligence metrics.
 * Drops prompts, action text, thought, evidence bodies, private paths, feedback text,
 * personal identifiers, raw exceptions, and any non-bounded values.
 * Absent numeric metrics are omitted rather than coerced to `0`.
 */
export function normalizePrivacySafeMetrics(metadata: unknown): Record<string, string | number | boolean> {
  const root = parseJsonIfObjectString(metadata);
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return {};
  }

  const normalized: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(root as Record<string, unknown>)) {
    if (FORBIDDEN_METRIC_KEY.test(key)) {
      continue;
    }

    if (PRIVACY_SAFE_NUMBER_KEYS.has(key)) {
      const numeric = coerceMetricNumber(value);
      if (numeric !== null) {
        normalized[key] = numeric;
      }
      continue;
    }

    if (PRIVACY_SAFE_BOOLEAN_KEYS.has(key)) {
      if (typeof value === 'boolean') {
        normalized[key] = value;
      }
      continue;
    }

    if (PRIVACY_SAFE_ENUM_KEYS.has(key)) {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (
          trimmed.length > 0 &&
          SAFE_ENUM_VALUE.test(trimmed) &&
          !PRIVATE_VALUE_PATTERN.test(trimmed) &&
          !trimmed.includes('/')
        ) {
          normalized[key] = trimmed;
        }
      }
    }
  }

  return normalized;
}

export function isKnownTokenUsageMetadataKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized.includes('gen_ai.usage') ||
    normalized.includes('llm.usage') ||
    normalized.includes('wake.usage.') ||
    /(^|[._-])(input|output|prompt|completion|total|cached|cache_read|cache_write|reasoning|candidates?)_?tokens?($|[._-])/.test(
      normalized,
    ) ||
    /(^|[._-])(prompt|candidates|total)tokencount($|[._-])/.test(normalized) ||
    /(^|[._-])tokens_(before|after)($|[._-])/.test(normalized)
  );
}

export function isSafeTokenUsageMetadataValue(value: unknown): boolean {
  return coerceMetricNumber(value) !== null;
}
