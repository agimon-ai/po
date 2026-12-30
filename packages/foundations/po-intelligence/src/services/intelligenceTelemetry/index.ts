import { createPoTelemetry, type PoTelemetry, type PoTraceContext } from '@agimon-ai/po-core/telemetry';

import type {
  IntelligenceCollectionCompletenessMetric,
  IntelligenceCollectionOutcomeMetric,
  IntelligenceCollectMetricInput,
  IntelligenceContributorMetricInput,
  IntelligenceContributorOutcomeMetric,
  IntelligenceDispositionMetricInput,
  IntelligenceDispositionOutcomeMetric,
  IntelligenceInspectMetricInput,
  IntelligenceInspectOutcomeMetric,
  IntelligenceLatencyBucket,
  IntelligenceLatencyHistogramSnapshot,
  IntelligenceMetricsSnapshot,
  IntelligencePacketMetricInput,
  IntelligenceRankMetricInput,
  IntelligenceRankOutcomeMetric,
  IntelligenceRetryOutcomeMetric,
  IntelligenceSanitizedUsage,
  IntelligenceTelemetry,
  IntelligenceTelemetryEvent,
  IntelligenceTelemetryOptions,
  IntelligenceUsageTotalsSnapshot,
} from './types';
import { INTELLIGENCE_LATENCY_BUCKETS, INTELLIGENCE_SPAN_NAME, INTELLIGENCE_TELEMETRY_EVENT } from './types';

export { INTELLIGENCE_LATENCY_BUCKETS, INTELLIGENCE_SPAN_NAME, INTELLIGENCE_TELEMETRY_EVENT };
export type {
  IntelligenceCollectionCompletenessMetric,
  IntelligenceCollectionOutcomeMetric,
  IntelligenceCollectMetricInput,
  IntelligenceContributorMetricInput,
  IntelligenceContributorOutcomeMetric,
  IntelligenceDispositionMetricInput,
  IntelligenceDispositionOutcomeMetric,
  IntelligenceInspectMetricInput,
  IntelligenceInspectOutcomeMetric,
  IntelligenceLatencyBucket,
  IntelligenceLatencyHistogramSnapshot,
  IntelligenceMetricsSnapshot,
  IntelligencePacketMetricInput,
  IntelligenceRankMetricInput,
  IntelligenceRankOutcomeMetric,
  IntelligenceRetryOutcomeMetric,
  IntelligenceSanitizedUsage,
  IntelligenceSpanRunnerOptions,
  IntelligenceTelemetry,
  IntelligenceTelemetryEvent,
  IntelligenceTelemetryEventKind,
  IntelligenceTelemetryOptions,
  IntelligenceTelemetrySink,
  IntelligenceUsageTotalsSnapshot,
} from './types';

const SERVICE_NAME = 'po-intelligence';
const PACKAGE_NAME = '@agimon-ai/po-intelligence';
const MAX_SOURCE_ALIAS_KEYS = 64;
const UNKNOWN_SOURCE_ALIAS = 'custom';

export const DEFAULT_APPROVED_SOURCE_ALIASES: ReadonlySet<string> = new Set([
  'po-profile',
  'po-routine',
  'po-task',
  'po-calendar',
  'po-network',
  'po-goal',
  'po-git',
  'po-log',
  'po-logsink',
  'po-space',
  'po-wake',
  'po-intelligence',
]);

const COLLECTION_COMPLETENESS_SET: ReadonlySet<string> = new Set([
  'complete',
  'required-degraded',
  'optional-degraded',
]);

const COLLECTION_OUTCOME_VALUES: readonly IntelligenceCollectionOutcomeMetric[] = [
  'complete',
  'required-degraded',
  'optional-degraded',
  'timeout',
  'error',
];
const COLLECTION_OUTCOME_SET: ReadonlySet<string> = new Set(COLLECTION_OUTCOME_VALUES);

const CONTRIBUTOR_OUTCOME_VALUES: readonly IntelligenceContributorOutcomeMetric[] = [
  'ok',
  'timeout',
  'over-budget',
  'invalid',
  'unavailable',
  'revoked',
  'stale',
  'skipped',
  'error',
];
const CONTRIBUTOR_OUTCOME_SET: ReadonlySet<string> = new Set(CONTRIBUTOR_OUTCOME_VALUES);

const RANK_OUTCOME_VALUES: readonly IntelligenceRankOutcomeMetric[] = ['ok', 'error'];
const RANK_OUTCOME_SET: ReadonlySet<string> = new Set(RANK_OUTCOME_VALUES);

const INSPECT_OUTCOME_VALUES: readonly IntelligenceInspectOutcomeMetric[] = [
  'ok',
  'authority-unavailable',
  'authority-changed',
  'cancelled',
  'handle-not-found',
  'denied',
  'executor-unavailable',
  'error',
];
const INSPECT_OUTCOME_SET: ReadonlySet<string> = new Set(INSPECT_OUTCOME_VALUES);

const DISPOSITION_OUTCOME_VALUES: readonly IntelligenceDispositionOutcomeMetric[] = [
  'act',
  'quiet',
  'defer',
  'suppress',
  'retry',
  'drop',
  'error',
];
const DISPOSITION_OUTCOME_SET: ReadonlySet<string> = new Set(DISPOSITION_OUTCOME_VALUES);

const RETRY_OUTCOME_VALUES: readonly IntelligenceRetryOutcomeMetric[] = [
  'none',
  'succeeded',
  'retried',
  'exhausted',
  'cancelled',
];
const RETRY_OUTCOME_SET: ReadonlySet<string> = new Set(RETRY_OUTCOME_VALUES);

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function nonNegativeInt(value: unknown): number {
  return Math.floor(nonNegativeFinite(value));
}

function optionalNonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function clampEnum<T extends string>(value: unknown, allowed: ReadonlySet<string>, fallback: T): T {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : fallback;
}

export function latencyBucket(durationMs: number): IntelligenceLatencyBucket {
  const ms = nonNegativeFinite(durationMs);
  if (ms <= 10) return 'le_10';
  if (ms <= 50) return 'le_50';
  if (ms <= 100) return 'le_100';
  if (ms <= 250) return 'le_250';
  if (ms <= 500) return 'le_500';
  if (ms <= 1000) return 'le_1000';
  if (ms <= 2500) return 'le_2500';
  return 'gt_2500';
}

/**
 * Strips non-finite, negative, or unexpected fields from usage records.
 * Returns undefined when no valid usage fields are present (never fabricates 0).
 */
export function sanitizeIntelligenceUsage(
  usage: IntelligenceSanitizedUsage | undefined,
): IntelligenceSanitizedUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const inputTokens = optionalNonNegativeFinite(usage.inputTokens);
  const outputTokens = optionalNonNegativeFinite(usage.outputTokens);
  const cacheReadTokens = optionalNonNegativeFinite(usage.cacheReadTokens);
  const cacheWriteTokens = optionalNonNegativeFinite(usage.cacheWriteTokens);
  const totalTokens = optionalNonNegativeFinite(usage.totalTokens);
  const cost = optionalNonNegativeFinite(usage.cost);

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

  return Object.keys(cleaned).length > 0 ? Object.freeze(cleaned) : undefined;
}

function appendUsageAttributes(
  target: Record<string, string | number | boolean>,
  usage: IntelligenceSanitizedUsage | undefined,
): void {
  if (!usage) return;
  if (usage.inputTokens !== undefined) target['intelligence.usage.input_tokens'] = usage.inputTokens;
  if (usage.outputTokens !== undefined) target['intelligence.usage.output_tokens'] = usage.outputTokens;
  if (usage.cacheReadTokens !== undefined) target['intelligence.usage.cache_read_tokens'] = usage.cacheReadTokens;
  if (usage.cacheWriteTokens !== undefined) target['intelligence.usage.cache_write_tokens'] = usage.cacheWriteTokens;
  if (usage.totalTokens !== undefined) target['intelligence.usage.total_tokens'] = usage.totalTokens;
  if (usage.cost !== undefined) target['intelligence.usage.cost'] = usage.cost;
}

export function estimatePacketTokens(packetChars: number): number {
  const chars = nonNegativeInt(packetChars);
  return chars === 0 ? 0 : Math.ceil(chars / 4);
}

export function buildSourceAliasAllowlist(additional?: readonly string[] | ReadonlySet<string>): ReadonlySet<string> {
  const merged = new Set<string>(DEFAULT_APPROVED_SOURCE_ALIASES);
  if (additional) {
    for (const alias of additional) {
      if (typeof alias === 'string' && alias.length > 0 && alias.length <= 64 && /^[a-z0-9][a-z0-9._-]*$/.test(alias)) {
        if (merged.size >= MAX_SOURCE_ALIAS_KEYS) break;
        merged.add(alias);
      }
    }
  }
  return merged;
}

export function sanitizeSourceAlias(source: string, approved: ReadonlySet<string>): string {
  if (typeof source !== 'string' || source.length === 0) return UNKNOWN_SOURCE_ALIAS;
  if (approved.has(source)) return source;
  return UNKNOWN_SOURCE_ALIAS;
}

/**
 * Maps a raw inspection error string (from executeInspection or authority checks)
 * into a bounded, privacy-safe enum so raw error details never reach telemetry.
 */
export function classifyInspectError(error: string | undefined): IntelligenceInspectOutcomeMetric {
  if (typeof error !== 'string' || error.length === 0) return 'error';
  switch (error) {
    case 'authority-unavailable':
      return 'authority-unavailable';
    case 'authority-changed':
      return 'authority-changed';
    case 'cancelled':
      return 'cancelled';
    case 'handle-not-found':
      return 'handle-not-found';
    case 'inspection-executor-unavailable':
      return 'executor-unavailable';
    case 'cross-partition-access':
    case 'expired-handle':
    case 'revoked-authority':
      return 'denied';
    default:
      return 'error';
  }
}

function createZeroHistogram(): {
  count: number;
  sumMs: number;
  maxMs: number;
  buckets: Record<IntelligenceLatencyBucket, number>;
} {
  return {
    count: 0,
    sumMs: 0,
    maxMs: 0,
    buckets: {
      le_10: 0,
      le_50: 0,
      le_100: 0,
      le_250: 0,
      le_500: 0,
      le_1000: 0,
      le_2500: 0,
      gt_2500: 0,
    },
  };
}

function recordHistogram(
  hist: { count: number; sumMs: number; maxMs: number; buckets: Record<IntelligenceLatencyBucket, number> },
  durationMs: number,
): IntelligenceLatencyBucket {
  const ms = nonNegativeFinite(durationMs);
  const bucket = latencyBucket(ms);
  hist.count += 1;
  hist.sumMs += ms;
  if (ms > hist.maxMs) hist.maxMs = ms;
  hist.buckets[bucket] += 1;
  return bucket;
}

function snapshotHistogram(hist: {
  count: number;
  sumMs: number;
  maxMs: number;
  buckets: Record<IntelligenceLatencyBucket, number>;
}): IntelligenceLatencyHistogramSnapshot {
  return Object.freeze({
    count: hist.count,
    sumMs: hist.sumMs,
    maxMs: hist.maxMs,
    buckets: Object.freeze({ ...hist.buckets }),
  });
}

function createEnumCounts<T extends string>(values: readonly T[]): Record<T, number> {
  const record = {} as Record<T, number>;
  for (const value of values) {
    record[value] = 0;
  }
  return record;
}

function incrementBoundedSource(map: Record<string, number>, alias: string): void {
  if (Object.prototype.hasOwnProperty.call(map, alias)) {
    map[alias] = (map[alias] ?? 0) + 1;
    return;
  }
  if (Object.keys(map).length >= MAX_SOURCE_ALIAS_KEYS) {
    map[UNKNOWN_SOURCE_ALIAS] = (map[UNKNOWN_SOURCE_ALIAS] ?? 0) + 1;
    return;
  }
  map[alias] = 1;
}

/**
 * Privacy-safe, bounded OpenTelemetry span and metric recorder for @agimon-ai/po-intelligence.
 *
 * Guarantees:
 * - Correlated spans: `intelligence.collect` -> `intelligence.contributor`, `intelligence.rank`,
 *   and `intelligence.inspect` (each accepting an optional parent `PoTraceContext`).
 * - Strictly allowlisted attributes: bounded enums, approved source aliases (unknown -> 'custom'),
 *   non-negative counts, latency histograms, packet chars/estimated tokens, and optional finite usage/cost.
 * - Absent usage is omitted (never fabricated as 0).
 * - Never emits prompts, action text, thought, evidence bodies, private paths, feedback text,
 *   personal identifiers, or raw exceptions.
 */
export function createIntelligenceTelemetry(options: IntelligenceTelemetryOptions = {}): IntelligenceTelemetry {
  const approvedAliases = buildSourceAliasAllowlist(options.approvedSourceAliases);
  const telemetry: PoTelemetry = createPoTelemetry({
    serviceName: SERVICE_NAME,
    packageName: PACKAGE_NAME,
    cwd: options.cwd,
    workspaceRoot: options.workspaceRoot,
    env: options.env,
    backend: options.backend,
    telemetryFactory: options.telemetryFactory,
    onRecord: options.onRecord,
    warn: options.warn,
    enableLogs: options.enableLogs ?? true,
    enableTraces: options.enableTraces ?? true,
  });

  const makeState = () => ({
    collections: {
      total: 0,
      eligibleCount: 0,
      selectedCount: 0,
      skippedCount: 0,
      deferredCount: 0,
      degradedCount: 0,
      suppressedCount: 0,
      blockedCount: 0,
      itemCount: 0,
      timedOutCount: 0,
      outcomes: createEnumCounts(COLLECTION_OUTCOME_VALUES),
      latency: createZeroHistogram(),
    },
    contributors: {
      total: 0,
      outcomes: createEnumCounts(CONTRIBUTOR_OUTCOME_VALUES),
      bySource: {} as Record<string, number>,
      latency: createZeroHistogram(),
    },
    rankings: {
      total: 0,
      eligibleCount: 0,
      selectedCount: 0,
      suppressedCount: 0,
      deferredCount: 0,
      outcomes: createEnumCounts(RANK_OUTCOME_VALUES),
      latency: createZeroHistogram(),
    },
    inspections: {
      total: 0,
      outcomes: createEnumCounts(INSPECT_OUTCOME_VALUES),
      bySource: {} as Record<string, number>,
      latency: createZeroHistogram(),
    },
    packets: {
      total: 0,
      packetCharsTotal: 0,
      packetCharsMax: 0,
      estimatedTokensTotal: 0,
      estimatedTokensMax: 0,
      opportunityCount: 0,
      suppressionCount: 0,
      degradedCount: 0,
    },
    dispositions: {
      total: 0,
      outcomes: createEnumCounts(DISPOSITION_OUTCOME_VALUES),
      retries: createEnumCounts(RETRY_OUTCOME_VALUES),
    },
    usage: {
      samples: 0,
      inputTokens: undefined as number | undefined,
      outputTokens: undefined as number | undefined,
      cacheReadTokens: undefined as number | undefined,
      cacheWriteTokens: undefined as number | undefined,
      totalTokens: undefined as number | undefined,
      cost: undefined as number | undefined,
    },
  });

  let state = makeState();

  const accumulateUsage = (usage: IntelligenceSanitizedUsage | undefined): void => {
    if (!usage) return;
    state.usage.samples += 1;
    if (usage.inputTokens !== undefined) state.usage.inputTokens = (state.usage.inputTokens ?? 0) + usage.inputTokens;
    if (usage.outputTokens !== undefined) {
      state.usage.outputTokens = (state.usage.outputTokens ?? 0) + usage.outputTokens;
    }
    if (usage.cacheReadTokens !== undefined) {
      state.usage.cacheReadTokens = (state.usage.cacheReadTokens ?? 0) + usage.cacheReadTokens;
    }
    if (usage.cacheWriteTokens !== undefined) {
      state.usage.cacheWriteTokens = (state.usage.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
    }
    if (usage.totalTokens !== undefined) state.usage.totalTokens = (state.usage.totalTokens ?? 0) + usage.totalTokens;
    if (usage.cost !== undefined) state.usage.cost = (state.usage.cost ?? 0) + usage.cost;
  };

  const aliasOf = (source: string): string => sanitizeSourceAlias(source, approvedAliases);

  const runCollectSpan = async <T>(
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    spanOptions?: { readonly parent?: PoTraceContext },
  ): Promise<T> =>
    telemetry.runInSpan(
      INTELLIGENCE_SPAN_NAME.collect,
      { 'intelligence.stage': 'collect' },
      callback,
      spanOptions?.parent,
    );

  const runContributorSpan = async <T>(
    source: string,
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    spanOptions?: { readonly parent?: PoTraceContext },
  ): Promise<T> =>
    telemetry.runInSpan(
      INTELLIGENCE_SPAN_NAME.contributor,
      {
        'intelligence.stage': 'contributor',
        'intelligence.source': aliasOf(source),
      },
      callback,
      spanOptions?.parent,
    );

  const runRankSpan = async <T>(
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    spanOptions?: { readonly parent?: PoTraceContext },
  ): Promise<T> =>
    telemetry.runInSpan(INTELLIGENCE_SPAN_NAME.rank, { 'intelligence.stage': 'rank' }, callback, spanOptions?.parent);

  const runInspectSpan = async <T>(
    source: string,
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    spanOptions?: { readonly parent?: PoTraceContext },
  ): Promise<T> =>
    telemetry.runInSpan(
      INTELLIGENCE_SPAN_NAME.inspect,
      {
        'intelligence.stage': 'inspect',
        'intelligence.source': aliasOf(source),
      },
      callback,
      spanOptions?.parent,
    );

  const recordCollect = (input: IntelligenceCollectMetricInput, _context?: PoTraceContext): void => {
    const completeness = clampEnum<IntelligenceCollectionCompletenessMetric>(
      input.completeness,
      COLLECTION_COMPLETENESS_SET,
      'optional-degraded',
    );
    const outcome = clampEnum<IntelligenceCollectionOutcomeMetric>(input.outcome, COLLECTION_OUTCOME_SET, 'error');
    const durationMs = nonNegativeFinite(input.durationMs);
    const bucket = recordHistogram(state.collections.latency, durationMs);
    const eligibleCount = nonNegativeInt(input.eligibleCount);
    const selectedCount = nonNegativeInt(input.selectedCount);
    const skippedCount = nonNegativeInt(input.skippedCount);
    const deferredCount = nonNegativeInt(input.deferredCount ?? 0);
    const degradedCount = nonNegativeInt(input.degradedCount);
    const suppressedCount = nonNegativeInt(input.suppressedCount ?? 0);
    const blockedCount = nonNegativeInt(input.blockedCount ?? 0);
    const itemCount = nonNegativeInt(input.itemCount);
    const timedOut = input.timedOut === true;

    state.collections.total += 1;
    state.collections.eligibleCount += eligibleCount;
    state.collections.selectedCount += selectedCount;
    state.collections.skippedCount += skippedCount;
    state.collections.deferredCount += deferredCount;
    state.collections.degradedCount += degradedCount;
    state.collections.suppressedCount += suppressedCount;
    state.collections.blockedCount += blockedCount;
    state.collections.itemCount += itemCount;
    if (timedOut) state.collections.timedOutCount += 1;
    state.collections.outcomes[outcome] += 1;

    const attributes: Record<string, string | number | boolean> = {
      'intelligence.completeness_status': completeness,
      'intelligence.outcome': outcome,
      'intelligence.duration_ms': durationMs,
      'intelligence.latency_kind': bucket,
      'intelligence.eligible_count': eligibleCount,
      'intelligence.selected_count': selectedCount,
      'intelligence.skipped_count': skippedCount,
      'intelligence.deferred_count': deferredCount,
      'intelligence.degraded_count': degradedCount,
      'intelligence.suppressed_count': suppressedCount,
      'intelligence.blocked_count': blockedCount,
      'intelligence.item_count': itemCount,
      'intelligence.timed_out': timedOut,
    };
    void telemetry.recordDebug(INTELLIGENCE_TELEMETRY_EVENT.collect, attributes);
  };

  const recordContributor = (input: IntelligenceContributorMetricInput, _context?: PoTraceContext): void => {
    const source = aliasOf(input.source);
    const outcome = clampEnum<IntelligenceContributorOutcomeMetric>(input.outcome, CONTRIBUTOR_OUTCOME_SET, 'error');
    const durationMs = nonNegativeFinite(input.durationMs);
    const bucket = recordHistogram(state.contributors.latency, durationMs);
    const itemCount = nonNegativeInt(input.itemCount ?? 0);
    const blockedCount = nonNegativeInt(input.blockedCount ?? 0);
    const usage = sanitizeIntelligenceUsage(input.usage);

    state.contributors.total += 1;
    state.contributors.outcomes[outcome] += 1;
    incrementBoundedSource(state.contributors.bySource, source);
    accumulateUsage(usage);

    const attributes: Record<string, string | number | boolean> = {
      'intelligence.source': source,
      'intelligence.outcome': outcome,
      'intelligence.duration_ms': durationMs,
      'intelligence.latency_kind': bucket,
      'intelligence.item_count': itemCount,
      'intelligence.blocked_count': blockedCount,
      ...(input.isDelta !== undefined ? { 'intelligence.is_delta': input.isDelta === true } : {}),
      ...(input.payloadBytes !== undefined ? { 'intelligence.payload_bytes': nonNegativeInt(input.payloadBytes) } : {}),
      ...(input.renderedChars !== undefined
        ? { 'intelligence.rendered_chars': nonNegativeInt(input.renderedChars) }
        : {}),
    };
    appendUsageAttributes(attributes, usage);
    void telemetry.recordDebug(INTELLIGENCE_TELEMETRY_EVENT.contributor, attributes);
  };

  const recordRank = (input: IntelligenceRankMetricInput, _context?: PoTraceContext): void => {
    const outcome = clampEnum<IntelligenceRankOutcomeMetric>(input.outcome, RANK_OUTCOME_SET, 'error');
    const durationMs = nonNegativeFinite(input.durationMs);
    const bucket = recordHistogram(state.rankings.latency, durationMs);
    const eligibleCount = nonNegativeInt(input.eligibleCount);
    const selectedCount = nonNegativeInt(input.selectedCount);
    const suppressedCount = nonNegativeInt(input.suppressedCount);
    const deferredCount = nonNegativeInt(input.deferredCount ?? 0);

    state.rankings.total += 1;
    state.rankings.eligibleCount += eligibleCount;
    state.rankings.selectedCount += selectedCount;
    state.rankings.suppressedCount += suppressedCount;
    state.rankings.deferredCount += deferredCount;
    state.rankings.outcomes[outcome] += 1;

    const attributes: Record<string, string | number | boolean> = {
      'intelligence.outcome': outcome,
      'intelligence.duration_ms': durationMs,
      'intelligence.latency_kind': bucket,
      'intelligence.eligible_count': eligibleCount,
      'intelligence.selected_count': selectedCount,
      'intelligence.suppressed_count': suppressedCount,
      'intelligence.deferred_count': deferredCount,
    };
    void telemetry.recordDebug(INTELLIGENCE_TELEMETRY_EVENT.rank, attributes);
  };

  const recordPacket = (input: IntelligencePacketMetricInput, _context?: PoTraceContext): void => {
    const completeness = clampEnum<IntelligenceCollectionCompletenessMetric>(
      input.completeness,
      COLLECTION_COMPLETENESS_SET,
      'optional-degraded',
    );
    const packetChars = nonNegativeInt(input.packetChars);
    const estimatedTokens =
      input.estimatedTokens !== undefined ? nonNegativeInt(input.estimatedTokens) : estimatePacketTokens(packetChars);
    const directionCount = nonNegativeInt(input.directionCount);
    const signalCount = nonNegativeInt(input.signalCount);
    const guidanceCount = nonNegativeInt(input.guidanceCount);
    const opportunityCount = nonNegativeInt(input.opportunityCount);
    const suppressionCount = nonNegativeInt(input.suppressionCount);
    const degradedCount = nonNegativeInt(input.degradedCount);
    const inspectionCount = nonNegativeInt(input.inspectionCount);
    const usage = sanitizeIntelligenceUsage(input.usage);

    state.packets.total += 1;
    state.packets.packetCharsTotal += packetChars;
    if (packetChars > state.packets.packetCharsMax) state.packets.packetCharsMax = packetChars;
    state.packets.estimatedTokensTotal += estimatedTokens;
    if (estimatedTokens > state.packets.estimatedTokensMax) state.packets.estimatedTokensMax = estimatedTokens;
    state.packets.opportunityCount += opportunityCount;
    state.packets.suppressionCount += suppressionCount;
    state.packets.degradedCount += degradedCount;
    accumulateUsage(usage);

    const attributes: Record<string, string | number | boolean> = {
      'intelligence.completeness_status': completeness,
      'intelligence.packet_chars': packetChars,
      'intelligence.estimated_tokens': estimatedTokens,
      'intelligence.direction_count': directionCount,
      'intelligence.signal_count': signalCount,
      'intelligence.guidance_count': guidanceCount,
      'intelligence.opportunity_count': opportunityCount,
      'intelligence.suppression_count': suppressionCount,
      'intelligence.degraded_count': degradedCount,
      'intelligence.inspection_count': inspectionCount,
    };
    appendUsageAttributes(attributes, usage);
    void telemetry.recordDebug(INTELLIGENCE_TELEMETRY_EVENT.packet, attributes);
  };

  const recordInspect = (input: IntelligenceInspectMetricInput, _context?: PoTraceContext): void => {
    const source = aliasOf(input.source);
    const outcome = clampEnum<IntelligenceInspectOutcomeMetric>(input.outcome, INSPECT_OUTCOME_SET, 'error');
    const durationMs = nonNegativeFinite(input.durationMs);
    const bucket = recordHistogram(state.inspections.latency, durationMs);

    state.inspections.total += 1;
    state.inspections.outcomes[outcome] += 1;
    incrementBoundedSource(state.inspections.bySource, source);

    const attributes: Record<string, string | number | boolean> = {
      'intelligence.source': source,
      'intelligence.outcome': outcome,
      'intelligence.duration_ms': durationMs,
      'intelligence.latency_kind': bucket,
    };
    void telemetry.recordDebug(INTELLIGENCE_TELEMETRY_EVENT.inspect, attributes);
  };

  const recordDisposition = (input: IntelligenceDispositionMetricInput, _context?: PoTraceContext): void => {
    const disposition = clampEnum<IntelligenceDispositionOutcomeMetric>(
      input.disposition,
      DISPOSITION_OUTCOME_SET,
      'error',
    );
    const retryOutcome = clampEnum<IntelligenceRetryOutcomeMetric>(
      input.retryOutcome ?? 'none',
      RETRY_OUTCOME_SET,
      'none',
    );
    const usage = sanitizeIntelligenceUsage(input.usage);

    state.dispositions.total += 1;
    state.dispositions.outcomes[disposition] += 1;
    state.dispositions.retries[retryOutcome] += 1;
    accumulateUsage(usage);

    const attributes: Record<string, string | number | boolean> = {
      'intelligence.disposition_action': disposition,
      'intelligence.retry_outcome': retryOutcome,
      ...(input.source !== undefined ? { 'intelligence.source': aliasOf(input.source) } : {}),
      ...(input.deferredCount !== undefined
        ? { 'intelligence.deferred_count': nonNegativeInt(input.deferredCount) }
        : {}),
      ...(input.suppressedCount !== undefined
        ? { 'intelligence.suppressed_count': nonNegativeInt(input.suppressedCount) }
        : {}),
    };
    appendUsageAttributes(attributes, usage);
    void telemetry.recordDebug(INTELLIGENCE_TELEMETRY_EVENT.disposition, attributes);
  };

  const emit = (event: IntelligenceTelemetryEvent): void => {
    options.sink?.emit(event);
  };

  const getMetricsSnapshot = (): IntelligenceMetricsSnapshot => {
    const usageSnapshot: {
      samples: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      totalTokens?: number;
      cost?: number;
    } = { samples: state.usage.samples };
    if (state.usage.inputTokens !== undefined) usageSnapshot.inputTokens = state.usage.inputTokens;
    if (state.usage.outputTokens !== undefined) usageSnapshot.outputTokens = state.usage.outputTokens;
    if (state.usage.cacheReadTokens !== undefined) usageSnapshot.cacheReadTokens = state.usage.cacheReadTokens;
    if (state.usage.cacheWriteTokens !== undefined) usageSnapshot.cacheWriteTokens = state.usage.cacheWriteTokens;
    if (state.usage.totalTokens !== undefined) usageSnapshot.totalTokens = state.usage.totalTokens;
    if (state.usage.cost !== undefined) usageSnapshot.cost = state.usage.cost;

    return Object.freeze({
      collections: Object.freeze({
        total: state.collections.total,
        eligibleCount: state.collections.eligibleCount,
        selectedCount: state.collections.selectedCount,
        skippedCount: state.collections.skippedCount,
        deferredCount: state.collections.deferredCount,
        degradedCount: state.collections.degradedCount,
        suppressedCount: state.collections.suppressedCount,
        blockedCount: state.collections.blockedCount,
        itemCount: state.collections.itemCount,
        timedOutCount: state.collections.timedOutCount,
        outcomes: Object.freeze({ ...state.collections.outcomes }),
        latency: snapshotHistogram(state.collections.latency),
      }),
      contributors: Object.freeze({
        total: state.contributors.total,
        outcomes: Object.freeze({ ...state.contributors.outcomes }),
        bySource: Object.freeze({ ...state.contributors.bySource }),
        latency: snapshotHistogram(state.contributors.latency),
      }),
      rankings: Object.freeze({
        total: state.rankings.total,
        eligibleCount: state.rankings.eligibleCount,
        selectedCount: state.rankings.selectedCount,
        suppressedCount: state.rankings.suppressedCount,
        deferredCount: state.rankings.deferredCount,
        outcomes: Object.freeze({ ...state.rankings.outcomes }),
        latency: snapshotHistogram(state.rankings.latency),
      }),
      inspections: Object.freeze({
        total: state.inspections.total,
        outcomes: Object.freeze({ ...state.inspections.outcomes }),
        bySource: Object.freeze({ ...state.inspections.bySource }),
        latency: snapshotHistogram(state.inspections.latency),
      }),
      packets: Object.freeze({ ...state.packets }),
      dispositions: Object.freeze({
        total: state.dispositions.total,
        outcomes: Object.freeze({ ...state.dispositions.outcomes }),
        retries: Object.freeze({ ...state.dispositions.retries }),
      }),
      usage: Object.freeze(usageSnapshot as IntelligenceUsageTotalsSnapshot),
    });
  };

  return {
    sanitizeSourceAlias: aliasOf,
    runCollectSpan,
    runContributorSpan,
    runRankSpan,
    runInspectSpan,
    recordCollect,
    recordContributor,
    recordRank,
    recordPacket,
    recordInspect,
    recordDisposition,
    emit,
    getMetricsSnapshot,
    resetMetrics: () => {
      state = makeState();
    },
    flush: () => telemetry.flush(),
    shutdown: () => telemetry.shutdown(),
    raw: telemetry,
  };
}
