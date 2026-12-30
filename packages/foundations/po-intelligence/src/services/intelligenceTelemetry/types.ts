import type { PoTelemetry, PoTelemetryOptions, PoTraceContext } from '@agimon-ai/po-core/telemetry';

export type IntelligenceTelemetryEventKind =
  | 'contributor.registered'
  | 'contributor.disposed'
  | 'registry.reloaded'
  | 'registry.disposed'
  | 'collection.completed'
  | 'collection.degraded';

export interface IntelligenceTelemetryEvent {
  readonly kind: IntelligenceTelemetryEventKind;
  readonly sessionGeneration: string;
  readonly contributorId?: string;
  readonly timestamp: string;
}

export interface IntelligenceTelemetrySink {
  emit(event: IntelligenceTelemetryEvent): void;
}

export const INTELLIGENCE_SPAN_NAME = {
  collect: 'intelligence.collect',
  contributor: 'intelligence.contributor',
  rank: 'intelligence.rank',
  inspect: 'intelligence.inspect',
} as const;

export const INTELLIGENCE_TELEMETRY_EVENT = {
  collect: 'intelligence.collect',
  contributor: 'intelligence.contributor',
  rank: 'intelligence.rank',
  inspect: 'intelligence.inspect',
  packet: 'intelligence.packet',
  disposition: 'intelligence.disposition',
} as const;

export type IntelligenceCollectionCompletenessMetric = 'complete' | 'required-degraded' | 'optional-degraded';

export type IntelligenceCollectionOutcomeMetric =
  | 'complete'
  | 'required-degraded'
  | 'optional-degraded'
  | 'timeout'
  | 'error';

export type IntelligenceContributorOutcomeMetric =
  | 'ok'
  | 'timeout'
  | 'over-budget'
  | 'invalid'
  | 'unavailable'
  | 'revoked'
  | 'stale'
  | 'skipped'
  | 'error';

export type IntelligenceRankOutcomeMetric = 'ok' | 'error';

export type IntelligenceInspectOutcomeMetric =
  | 'ok'
  | 'authority-unavailable'
  | 'authority-changed'
  | 'cancelled'
  | 'handle-not-found'
  | 'denied'
  | 'executor-unavailable'
  | 'error';

export type IntelligenceDispositionOutcomeMetric = 'act' | 'quiet' | 'defer' | 'suppress' | 'retry' | 'drop' | 'error';

export type IntelligenceRetryOutcomeMetric = 'none' | 'succeeded' | 'retried' | 'exhausted' | 'cancelled';

export type IntelligenceLatencyBucket =
  | 'le_10'
  | 'le_50'
  | 'le_100'
  | 'le_250'
  | 'le_500'
  | 'le_1000'
  | 'le_2500'
  | 'gt_2500';

export const INTELLIGENCE_LATENCY_BUCKETS: readonly IntelligenceLatencyBucket[] = Object.freeze([
  'le_10',
  'le_50',
  'le_100',
  'le_250',
  'le_500',
  'le_1000',
  'le_2500',
  'gt_2500',
]);

export interface IntelligenceSanitizedUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly cost?: number;
}

export interface IntelligenceCollectMetricInput {
  readonly completeness: IntelligenceCollectionCompletenessMetric;
  readonly outcome: IntelligenceCollectionOutcomeMetric;
  readonly durationMs: number;
  readonly eligibleCount: number;
  readonly selectedCount: number;
  readonly skippedCount: number;
  readonly deferredCount?: number;
  readonly degradedCount: number;
  readonly suppressedCount?: number;
  readonly blockedCount?: number;
  readonly itemCount: number;
  readonly timedOut?: boolean;
}

export interface IntelligenceContributorMetricInput {
  readonly source: string;
  readonly outcome: IntelligenceContributorOutcomeMetric;
  readonly durationMs: number;
  readonly itemCount?: number;
  readonly blockedCount?: number;
  readonly isDelta?: boolean;
  readonly payloadBytes?: number;
  readonly renderedChars?: number;
  readonly usage?: IntelligenceSanitizedUsage;
}

export interface IntelligenceRankMetricInput {
  readonly outcome: IntelligenceRankOutcomeMetric;
  readonly durationMs: number;
  readonly eligibleCount: number;
  readonly selectedCount: number;
  readonly suppressedCount: number;
  readonly deferredCount?: number;
}

export interface IntelligencePacketMetricInput {
  readonly completeness: IntelligenceCollectionCompletenessMetric;
  readonly packetChars: number;
  readonly estimatedTokens?: number;
  readonly directionCount: number;
  readonly signalCount: number;
  readonly guidanceCount: number;
  readonly opportunityCount: number;
  readonly suppressionCount: number;
  readonly degradedCount: number;
  readonly inspectionCount: number;
  readonly usage?: IntelligenceSanitizedUsage;
}

export interface IntelligenceInspectMetricInput {
  readonly source: string;
  readonly outcome: IntelligenceInspectOutcomeMetric;
  readonly durationMs: number;
}

export interface IntelligenceDispositionMetricInput {
  readonly source?: string;
  readonly disposition: IntelligenceDispositionOutcomeMetric;
  readonly retryOutcome?: IntelligenceRetryOutcomeMetric;
  readonly deferredCount?: number;
  readonly suppressedCount?: number;
  readonly usage?: IntelligenceSanitizedUsage;
}

export interface IntelligenceLatencyHistogramSnapshot {
  readonly count: number;
  readonly sumMs: number;
  readonly maxMs: number;
  readonly buckets: Readonly<Record<IntelligenceLatencyBucket, number>>;
}

export interface IntelligenceUsageTotalsSnapshot {
  readonly samples: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly cost?: number;
}

export interface IntelligenceMetricsSnapshot {
  readonly collections: {
    readonly total: number;
    readonly eligibleCount: number;
    readonly selectedCount: number;
    readonly skippedCount: number;
    readonly deferredCount: number;
    readonly degradedCount: number;
    readonly suppressedCount: number;
    readonly blockedCount: number;
    readonly itemCount: number;
    readonly timedOutCount: number;
    readonly outcomes: Readonly<Record<IntelligenceCollectionOutcomeMetric, number>>;
    readonly latency: IntelligenceLatencyHistogramSnapshot;
  };
  readonly contributors: {
    readonly total: number;
    readonly outcomes: Readonly<Record<IntelligenceContributorOutcomeMetric, number>>;
    readonly bySource: Readonly<Record<string, number>>;
    readonly latency: IntelligenceLatencyHistogramSnapshot;
  };
  readonly rankings: {
    readonly total: number;
    readonly eligibleCount: number;
    readonly selectedCount: number;
    readonly suppressedCount: number;
    readonly deferredCount: number;
    readonly outcomes: Readonly<Record<IntelligenceRankOutcomeMetric, number>>;
    readonly latency: IntelligenceLatencyHistogramSnapshot;
  };
  readonly inspections: {
    readonly total: number;
    readonly outcomes: Readonly<Record<IntelligenceInspectOutcomeMetric, number>>;
    readonly bySource: Readonly<Record<string, number>>;
    readonly latency: IntelligenceLatencyHistogramSnapshot;
  };
  readonly packets: {
    readonly total: number;
    readonly packetCharsTotal: number;
    readonly packetCharsMax: number;
    readonly estimatedTokensTotal: number;
    readonly estimatedTokensMax: number;
    readonly opportunityCount: number;
    readonly suppressionCount: number;
    readonly degradedCount: number;
  };
  readonly dispositions: {
    readonly total: number;
    readonly outcomes: Readonly<Record<IntelligenceDispositionOutcomeMetric, number>>;
    readonly retries: Readonly<Record<IntelligenceRetryOutcomeMetric, number>>;
  };
  readonly usage: IntelligenceUsageTotalsSnapshot;
}

export interface IntelligenceTelemetryOptions {
  readonly cwd?: string;
  readonly workspaceRoot?: string;
  readonly env?: Record<string, string | undefined>;
  readonly backend?: PoTelemetryOptions['backend'];
  readonly telemetryFactory?: PoTelemetryOptions['telemetryFactory'];
  readonly onRecord?: PoTelemetryOptions['onRecord'];
  readonly warn?: (message: string) => void;
  /** Additional approved source aliases allowed in metrics/spans; unknown sources map to 'custom'. */
  readonly approvedSourceAliases?: readonly string[] | ReadonlySet<string>;
  readonly sink?: IntelligenceTelemetrySink;
  readonly enableTraces?: boolean;
  readonly enableLogs?: boolean;
  readonly now?: () => number;
}

export interface IntelligenceSpanRunnerOptions {
  readonly parent?: PoTraceContext;
}

export interface IntelligenceTelemetry {
  /** Resolves a contributor ID or source name to an approved alias or 'custom'. */
  sanitizeSourceAlias(source: string): string;
  /** Runs collection inside an `intelligence.collect` span correlated to an optional parent (e.g. `po_wake.cycle`). */
  runCollectSpan<T>(
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    options?: IntelligenceSpanRunnerOptions,
  ): Promise<T>;
  /** Runs a single contributor read inside an `intelligence.contributor` span correlated to `intelligence.collect`. */
  runContributorSpan<T>(
    source: string,
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    options?: IntelligenceSpanRunnerOptions,
  ): Promise<T>;
  /** Runs deterministic ranking inside an `intelligence.rank` span correlated to `intelligence.collect`. */
  runRankSpan<T>(
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    options?: IntelligenceSpanRunnerOptions,
  ): Promise<T>;
  /** Runs lazy read-only inspection inside an `intelligence.inspect` span correlated to an optional parent (e.g. `po_wake.evaluator`). */
  runInspectSpan<T>(
    source: string,
    callback: (traceContext?: PoTraceContext) => Promise<T> | T,
    options?: IntelligenceSpanRunnerOptions,
  ): Promise<T>;
  recordCollect(input: IntelligenceCollectMetricInput, context?: PoTraceContext): void;
  recordContributor(input: IntelligenceContributorMetricInput, context?: PoTraceContext): void;
  recordRank(input: IntelligenceRankMetricInput, context?: PoTraceContext): void;
  recordPacket(input: IntelligencePacketMetricInput, context?: PoTraceContext): void;
  recordInspect(input: IntelligenceInspectMetricInput, context?: PoTraceContext): void;
  recordDisposition(input: IntelligenceDispositionMetricInput, context?: PoTraceContext): void;
  emit(event: IntelligenceTelemetryEvent): void;
  getMetricsSnapshot(): IntelligenceMetricsSnapshot;
  resetMetrics(): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  /** Underlying PoTelemetry instance for host diagnostics. */
  readonly raw?: PoTelemetry;
}
