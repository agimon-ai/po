import { createPoTelemetry, type PoTelemetry } from '@agimon-ai/po-core/telemetry';

import type {
  WakeEvaluatorDisposition,
  WakeEvaluatorOutcomeEntry,
  WakeEvaluatorTelemetryPayload,
  WakeEvaluatorUsage,
  WakeTelemetry,
  WakeTelemetryOptions,
  WakeTelemetryPayload,
} from './type';

const SERVICE_NAME = 'po-wake';
const PACKAGE_NAME = '@agimon-ai/po-wake';

export const WAKE_TELEMETRY_EVENT = {
  decision: 'po_wake.decision',
  delivery: 'po_wake.delivery',
  planner: 'po_wake.planner',
  evaluator: 'po_wake.evaluator',
} as const;

export const WAKE_SPAN_NAME = {
  cycle: 'po_wake.cycle',
  evaluator: 'po_wake.evaluator',
  admission: 'po_wake.admission',
  delivery: 'po_wake.delivery',
} as const;

const MAX_CORRELATION_ID_CHARS = 128;

function boundedId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_CORRELATION_ID_CHARS ? trimmed.slice(0, MAX_CORRELATION_ID_CHARS) : trimmed;
}

function toAttributes(payload: WakeTelemetryPayload): Record<string, string | number | boolean> {
  const evaluationId = boundedId(payload.evaluationId);
  return {
    'wake.slot': payload.slot,
    'wake.outcome': payload.outcome,
    'wake.reason': payload.reason,
    'wake.due_count': payload.dueCount,
    'wake.covered_count': payload.coveredCount,
    ...(payload.sourceCoverage && {
      'wake.source_count': payload.sourceCoverage.sources,
      'wake.empty_source_count': payload.sourceCoverage.empty,
      'wake.covered_source_count': payload.sourceCoverage.covered,
      'wake.gap_source_count': payload.sourceCoverage.gaps,
    }),
    'wake.fallback_suppressed': payload.fallbackSuppressed,
    ...(evaluationId !== undefined ? { 'wake.evaluation_id': evaluationId } : {}),
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Sanitizes optional evaluator token/cost usage. Absent, invalid, or negative fields stay omitted. */
export function sanitizeWakeUsage(usage: WakeEvaluatorUsage | undefined): WakeEvaluatorUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = finiteNumber(usage.inputTokens);
  const outputTokens = finiteNumber(usage.outputTokens);
  const cacheReadTokens = finiteNumber(usage.cacheReadTokens);
  const cacheWriteTokens = finiteNumber(usage.cacheWriteTokens);
  const totalTokens = finiteNumber(usage.totalTokens);
  const cost = finiteNumber(usage.cost);
  const cleaned: Record<string, number> = {};
  if (inputTokens !== undefined) cleaned.inputTokens = inputTokens;
  if (outputTokens !== undefined) cleaned.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) cleaned.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) cleaned.cacheWriteTokens = cacheWriteTokens;
  if (totalTokens !== undefined) cleaned.totalTokens = totalTokens;
  if (cost !== undefined) cleaned.cost = cost;
  return Object.keys(cleaned).length ? cleaned : undefined;
}

/** Separates a quiet check from one that was skipped, failed, or failed without saying where. */
export function wakeEvaluatorDisposition(
  payload: Pick<WakeEvaluatorTelemetryPayload, 'outcome' | 'failureStage'>,
): WakeEvaluatorDisposition {
  switch (payload.outcome) {
    case 'act':
      return 'acted';
    case 'no-op':
      return 'nothing-to-do';
    case 'unchanged':
    case 'superseded':
    case 'aborted':
    case 'revoked':
      return 'skipped';
    case 'timeout':
    case 'invalid-schema':
      return 'failed';
    case 'unavailable':
      return payload.failureStage === undefined ? 'unknown' : 'failed';
  }
}

function toEvaluatorAttributes(payload: WakeEvaluatorTelemetryPayload): Record<string, string | number | boolean> {
  const usage = sanitizeWakeUsage(payload.usage);
  const evaluationId = boundedId(payload.evaluationId);
  return {
    'wake.kind': payload.slot,
    'wake.outcome': payload.outcome,
    'wake.disposition': wakeEvaluatorDisposition(payload),
    ...(payload.failureStage !== undefined ? { 'wake.failure_stage': payload.failureStage } : {}),
    ...(payload.failureReason !== undefined ? { 'wake.failure_reason': payload.failureReason } : {}),
    'wake.duration_ms': finiteNumber(payload.durationMs) ?? 0,
    'wake.turns_used': finiteNumber(payload.turnsUsed) ?? 0,
    'wake.schema_corrections': finiteNumber(payload.schemaCorrections) ?? 0,
    'wake.freshness_refreshes': finiteNumber(payload.freshnessRefreshes) ?? 0,
    ...(evaluationId !== undefined ? { 'wake.evaluation_id': evaluationId } : {}),
    ...(usage?.inputTokens !== undefined ? { 'wake.usage.input_tokens': usage.inputTokens } : {}),
    ...(usage?.outputTokens !== undefined ? { 'wake.usage.output_tokens': usage.outputTokens } : {}),
    ...(usage?.cacheReadTokens !== undefined ? { 'wake.usage.cache_read_tokens': usage.cacheReadTokens } : {}),
    ...(usage?.cacheWriteTokens !== undefined ? { 'wake.usage.cache_write_tokens': usage.cacheWriteTokens } : {}),
    ...(usage?.totalTokens !== undefined ? { 'wake.usage.total_tokens': usage.totalTokens } : {}),
    ...(usage?.cost !== undefined ? { 'wake.usage.cost': usage.cost } : {}),
  };
}

/** Builds a strictly allowlisted, text-free `po.wake-outcome` diagnostic record for an evaluator run. */
export function buildWakeEvaluatorOutcomeEntry(
  payload: WakeEvaluatorTelemetryPayload,
  at: number,
): WakeEvaluatorOutcomeEntry {
  const usage = sanitizeWakeUsage(payload.usage);
  return {
    at,
    kind: 'evaluator',
    slot: payload.slot,
    status: payload.outcome,
    disposition: wakeEvaluatorDisposition(payload),
    ...(payload.failureStage !== undefined ? { failureStage: payload.failureStage } : {}),
    ...(payload.failureReason !== undefined ? { failureReason: payload.failureReason } : {}),
    durationMs: finiteNumber(payload.durationMs) ?? 0,
    turnsUsed: finiteNumber(payload.turnsUsed) ?? 0,
    schemaCorrections: finiteNumber(payload.schemaCorrections) ?? 0,
    freshnessRefreshes: finiteNumber(payload.freshnessRefreshes) ?? 0,
    ...(usage ? { usage } : {}),
  };
}

/** Privacy-safe Logsink telemetry for po-wake decisions, deliveries, and planner outcomes. */
export function createWakeTelemetry(options: WakeTelemetryOptions = {}): WakeTelemetry {
  const telemetry: PoTelemetry = createPoTelemetry({
    serviceName: SERVICE_NAME,
    packageName: PACKAGE_NAME,
    cwd: options.cwd,
    workspaceRoot: options.workspaceRoot,
    env: options.env,
    telemetryFactory: options.telemetryFactory,
    warn: options.warn,
    enableLogs: true,
    enableTraces: true,
  });
  return {
    decision: (payload) => void telemetry.recordDebug(WAKE_TELEMETRY_EVENT.decision, toAttributes(payload)),
    delivery: (payload) => void telemetry.recordDebug(WAKE_TELEMETRY_EVENT.delivery, toAttributes(payload)),
    planner: (payload) => void telemetry.recordDebug(WAKE_TELEMETRY_EVENT.planner, toAttributes(payload)),
    evaluator: (payload) => void telemetry.recordDebug(WAKE_TELEMETRY_EVENT.evaluator, toEvaluatorAttributes(payload)),
    runInSpan: (name, attributes, callback, parent) => {
      const sanitized: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(attributes)) {
        if (value === undefined) continue;
        if (typeof value === 'boolean') {
          sanitized[key] = value;
        } else if (typeof value === 'number' && Number.isFinite(value)) {
          sanitized[key] = value;
        } else if (typeof value === 'string') {
          const bounded = boundedId(value);
          if (bounded !== undefined) sanitized[key] = bounded;
        }
      }
      return telemetry.runInSpan(name, sanitized, callback, parent);
    },
    shutdown: () => telemetry.shutdown(),
  };
}
