import type { PoTelemetryOptions, PoTraceContext } from '@agimon-ai/po-core/telemetry';

import type { WakeSlot, WakeSourceCoverage } from '../../schemas/wakeRecords';

export type WakeSpanName = 'po_wake.cycle' | 'po_wake.evaluator' | 'po_wake.admission' | 'po_wake.delivery';

export interface WakeTelemetryPayload {
  readonly slot: WakeSlot | 'planner';
  readonly outcome: string;
  readonly reason: string;
  readonly dueCount: number;
  readonly coveredCount: number;
  readonly sourceCoverage?: WakeSourceCoverage;
  readonly fallbackSuppressed: boolean;
  readonly evaluationId?: string;
  readonly traceContext?: PoTraceContext;
}

export type WakeEvaluatorOutcome =
  | 'act'
  | 'no-op'
  | 'unchanged'
  | 'invalid-schema'
  | 'superseded'
  | 'timeout'
  | 'unavailable'
  | 'aborted'
  | 'revoked';

export interface WakeEvaluatorUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly cost?: number;
}

/** What one check amounted to. `unknown` is a failure that recorded no stage, never a healthy quiet check. */
export type WakeEvaluatorDisposition = 'acted' | 'nothing-to-do' | 'skipped' | 'failed' | 'unknown';

export type WakeFailureReason =
  | 'unavailable'
  | 'timeout'
  | 'provider_error'
  | 'invalid_schema'
  | 'invalid_config'
  | 'turn_budget_exhausted';

export interface WakeEvaluatorTelemetryPayload {
  readonly slot: WakeSlot;
  readonly outcome: WakeEvaluatorOutcome;
  readonly failureStage?: WakeFailureStage;
  readonly failureReason?: WakeFailureReason;
  readonly durationMs: number;
  readonly turnsUsed: number;
  readonly schemaCorrections: number;
  readonly freshnessRefreshes: number;
  readonly usage?: WakeEvaluatorUsage;
  readonly evaluationId?: string;
  readonly traceContext?: PoTraceContext;
}

export type WakeFailureStage =
  | 'settings'
  | 'fork_service'
  | 'config'
  | 'intelligence_engine'
  | 'intelligence_authority'
  | 'packet'
  | 'snapshot'
  | 'fork_open'
  | 'fork_attach'
  | 'evaluation'
  | 'provider'
  | 'dispatch';

/** Text-free private diagnostic record persisted as `po.wake-outcome` for evaluator runs. */
export interface WakeEvaluatorOutcomeEntry {
  readonly at: number;
  readonly kind: 'evaluator';
  readonly model?: string;
  readonly slot: WakeSlot;
  readonly status: WakeEvaluatorOutcome;
  readonly disposition?: WakeEvaluatorDisposition;
  readonly failureStage?: WakeFailureStage;
  readonly failureReason?: WakeFailureReason;
  readonly durationMs: number;
  readonly turnsUsed: number;
  readonly schemaCorrections: number;
  readonly freshnessRefreshes: number;
  readonly usage?: WakeEvaluatorUsage;
}

export interface WakeTelemetry {
  decision(payload: WakeTelemetryPayload): void;
  delivery(payload: WakeTelemetryPayload): void;
  planner(payload: WakeTelemetryPayload): void;
  evaluator?(payload: WakeEvaluatorTelemetryPayload): void;
  runInSpan?<T>(
    name: WakeSpanName,
    attributes: Record<string, string | number | boolean | undefined>,
    callback: (context?: PoTraceContext) => Promise<T> | T,
    parent?: PoTraceContext,
  ): Promise<T>;
  shutdown(): Promise<void>;
}

export interface WakeTelemetryOptions {
  readonly cwd?: string;
  readonly workspaceRoot?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly telemetryFactory?: NonNullable<PoTelemetryOptions['telemetryFactory']>;
  readonly warn?: (message: string) => void;
}
