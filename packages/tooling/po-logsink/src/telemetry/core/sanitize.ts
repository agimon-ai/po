import type { PoTelemetryAttributes, PoTelemetryRecord } from './types';

export const DEFAULT_RETRY_DELAY_MS = 1_000;
// A wedged collector `/health` must not hold every span and event behind it.
export const ENDPOINT_DISCOVERY_TIMEOUT_MS = 2_000;
const MAX_WARNING_DETAIL_LENGTH = 512;
const MAX_WARNING_DETAIL_DEPTH = 3;
const MAX_ATTRIBUTE_STRING_LENGTH = 128;
export const MAX_REPORTED_FAILURES = 500;
export const MAX_EVENT_NAME_LENGTH = 128;
export const SESSION_ID_HEADERS = ['AGENT_SESSION_ID', 'PO_SESSION_ID'] as const;
export const PARENT_SESSION_ID_HEADERS = ['AGENT_PARENT_SESSION_ID', 'PARENT_AGENT_SESSION_ID'] as const;
export const TRANSPORT_SESSION_HEADERS = ['PO_SESSION_ID', 'AGENT_PARENT_SESSION_ID'] as const;
const TRUE_VALUES = new Set(['1', 'true', 'yes']);
export const SPAN_STATUS_ERROR = 2;
export const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const SENSITIVE_ATTRIBUTE_PARTS = [
  'prompt',
  'message',
  'content',
  'payload',
  'command',
  'cwd',
  'path',
  'file',
  'stack',
  'traceback',
  'transcript',
  'diff',
  'secret',
  'authorization',
  'header',
  'environment',
  'env',
  'details',
  'args',
] as const;
const SAFE_RESULT_KEYS = new Set([
  'tool.result.error',
  'tool.result.count',
  'tool.result.bytes',
  'tool.result.duration_ms',
  'tool.result.text_units',
  'tool.result.body_units',
  'tool.result.original_units',
  'tool.result.spill',
]);
const SAFE_METADATA_KEY_PARTS = new Set([
  'count',
  'length',
  'bytes',
  'duration',
  'duration_ms',
  'size',
  'index',
  'number',
  'active',
  'enabled',
  'previous',
  'empty',
  'silent',
  'fallback',
  'bypass',
  'success',
  'is_error',
  'has_ui',
  'requires_confirmation',
  'exit_code',
  'status_code',
  'interval_seconds',
  'concurrency',
  'budget',
]);
const SAFE_INPUT_KEYS = new Set([
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.usage.total_tokens',
  'gen_ai.usage.cache_read_tokens',
  'gen_ai.usage.cache_write_tokens',
  'gen_ai.usage.reasoning_tokens',
]);
const SAFE_IDENTIFIER_KEY_PARTS = [
  'id',
  'correlation',
  'session',
  'trace',
  'span',
  'call',
  'run',
  'job',
  'step',
] as const;
const SAFE_STRING_KEY_PARTS = [
  'name',
  'operation',
  'outcome',
  'reason',
  'status',
  'mode',
  'source',
  'phase',
  'engine',
  'provider',
  'model',
  'level',
  'type',
  'code',
  'signal',
  'finish_reasons',
  'trigger',
  'action',
  'kind',
  'version',
  'scope',
  'layer',
  'profile',
  'domain',
  'theme',
  'leader',
  'pass',
  'role',
  'stage',
  'state',
  'language',
  'transport',
  'adapter',
  'runtime',
  'backend',
  'launcher',
  'event',
  'component',
  'package',
  'command_name',
  'tool_name',
  'token_attribution',
] as const;

const OBSERVER_REGISTRY_KEY = Symbol.for('@agimon-ai/po-logsink/telemetry/observers');
const globalObservers = globalThis as Record<symbol, Set<(record: PoTelemetryRecord) => void> | undefined>;
export const recordObservers = (globalObservers[OBSERVER_REGISTRY_KEY] ??= new Set<
  (record: PoTelemetryRecord) => void
>());

export function subscribeTelemetryRecords(observer: (record: PoTelemetryRecord) => void): () => void {
  recordObservers.add(observer);
  return () => recordObservers.delete(observer);
}

export function isTruthy(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.has(value.toLowerCase());
}

export function normalizeToken(value: string, fallback: string): string {
  const normalized = value.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, MAX_ATTRIBUTE_STRING_LENGTH);
  return normalized || fallback;
}

/** Idempotent, so a record sanitized twice (facade, then host pipeline) keeps one stable identity. */
export function hashIdentifier(value: string): string {
  if (/^id_[0-9a-f]{8}$/u.test(value)) return value;
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `id_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function isSafeMetadataKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return [...SAFE_METADATA_KEY_PARTS].some(
    (part) => normalized === part || normalized.endsWith(`.${part}`) || normalized.endsWith(`_${part}`),
  );
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (SAFE_RESULT_KEYS.has(normalized) || SAFE_INPUT_KEYS.has(normalized) || isSafeMetadataKey(normalized))
    return false;
  return SENSITIVE_ATTRIBUTE_PARTS.some((part) => normalized.split(/[._-]/u).includes(part));
}

function hasSafeStringMeaning(key: string): boolean {
  const normalized = key.toLowerCase();
  if (normalized === 'tool.result.spill') return true;
  return SAFE_STRING_KEY_PARTS.some(
    (part) => normalized === part || normalized.endsWith(`.${part}`) || normalized.endsWith(`_${part}`),
  );
}

function hasSafeIdentifierMeaning(key: string): boolean {
  const normalized = key.toLowerCase();
  return SAFE_IDENTIFIER_KEY_PARTS.some(
    (part) => normalized === part || normalized.endsWith(`.${part}`) || normalized.endsWith(`_${part}`),
  );
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function sanitizeValue(key: string, value: string | number | boolean): string | number | boolean | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (value.length === 0 || value.length > MAX_ATTRIBUTE_STRING_LENGTH) return undefined;
  if (hasSafeIdentifierMeaning(key)) return hashIdentifier(value);
  if (!hasSafeStringMeaning(key)) return undefined;
  if (key === 'telemetry.package' || key.endsWith('.package')) {
    if (value.startsWith('/') || value.includes('\\')) return undefined;
    return value.replace(/[^a-zA-Z0-9@/._:-]/g, '_');
  }
  return normalizeToken(value, 'unknown');
}

export function sanitizeTelemetryAttributes(attributes: Record<string, unknown> = {}): PoTelemetryAttributes {
  const sanitized: PoTelemetryAttributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (isSensitiveKey(key) || !isScalar(value)) continue;
    const safeValue = sanitizeValue(key, value);
    if (safeValue !== undefined) sanitized[key] = safeValue;
  }
  return sanitized;
}

function safeErrorToken(value: string, fallback: string): string {
  if (!/^[a-zA-Z][a-zA-Z0-9._:-]{0,63}$/u.test(value)) return fallback;
  return normalizeToken(value, fallback);
}

export function errorType(error: unknown): string {
  // A subclass that keeps the default name still exports its class, never its message.
  if (error instanceof Error)
    return safeErrorToken(error.name === 'Error' ? error.constructor.name : error.name, 'Error');
  if (typeof error === 'string') return 'StringError';
  if (error && typeof error === 'object') return 'ObjectError';
  return 'UnknownError';
}

/**
 * Format an error for a local diagnostic warning.
 *
 * Deliberately separate from errorType: that produces a redacted token for the
 * exported `error.type` attribute and must stay metadata-only, whereas warnings
 * go to the local operator and are useless without the actual cause. Arrays are
 * unwrapped because OpenTelemetry's forceFlush rejects with one.
 */
function describeError(error: unknown, depth = 0): string {
  if (depth > MAX_WARNING_DETAIL_DEPTH) return '...';
  if (Array.isArray(error)) return error.map((entry) => describeError(entry, depth + 1)).join('; ');
  if (error instanceof Error) {
    const rawCode = 'code' in error ? (error as { code?: unknown }).code : undefined;
    const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? ` (code ${rawCode})` : '';
    const aggregate = error instanceof AggregateError ? `: ${describeError(error.errors, depth + 1)}` : '';
    const cause = error.cause === undefined ? '' : ` <- caused by ${describeError(error.cause, depth + 1)}`;
    return `${error.name}: ${error.message}${code}${aggregate}${cause}`;
  }
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    try {
      return JSON.stringify(error);
    } catch {
      return 'ObjectError';
    }
  }
  return String(error);
}

export function warningDetail(error: unknown): string {
  return describeError(error).slice(0, MAX_WARNING_DETAIL_LENGTH);
}

export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string' && typeof code !== 'number') return undefined;
  const normalized = String(code);
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/u.test(normalized) ? normalizeToken(normalized, 'unknown') : undefined;
}

export function errorAttributes(error: unknown): PoTelemetryAttributes {
  const attributes: PoTelemetryAttributes = {
    'error.type': errorType(error),
    outcome: 'error',
  };
  const code = errorCode(error);
  if (code) attributes['error.code'] = code;
  return attributes;
}
