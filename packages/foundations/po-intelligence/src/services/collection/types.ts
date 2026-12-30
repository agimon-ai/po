import type {
  IntelligenceAuthorityContext,
  IntelligenceCollectRequest,
  IntelligenceDegradedContributor,
  ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import type { PoTraceContext } from '@agimon-ai/po-core/telemetry';

import type { IntelligenceBarrierBlockedItem, IntelligenceForkContextEntry } from '../authority/types';
import type { ContributorRegistry } from '../contributorRegistry';
import type { IntelligenceTelemetry } from '../intelligenceTelemetry';

export interface IntelligenceCollectionBudgets {
  readonly maxConcurrentPerSession: number;
  readonly maxConcurrentPerHost: number;
  readonly maxContributorsPerEvaluation: number;
  readonly contributorTimeoutMs: number;
  readonly totalDeadlineMs: number;
  readonly maxPayloadBytes: number;
  readonly maxSignalsPerContributor: number;
  readonly maxRenderedCharsPerContributor: number;
}

export const DEFAULT_COLLECTION_BUDGETS: IntelligenceCollectionBudgets = Object.freeze({
  maxConcurrentPerSession: 6,
  maxConcurrentPerHost: 18,
  maxContributorsPerEvaluation: 24,
  contributorTimeoutMs: 200,
  totalDeadlineMs: 1_500,
  maxPayloadBytes: 8 * 1024,
  maxSignalsPerContributor: 8,
  maxRenderedCharsPerContributor: 1_200,
});

export interface IntelligenceCursorKey {
  readonly contributorId: string;
  readonly schemaVersion: string;
  readonly sessionGeneration: string;
  readonly partitionKey: string;
  readonly authorityFingerprint: string;
}

export interface IntelligenceCursorStore {
  get(key: IntelligenceCursorKey): string | undefined;
  set(key: IntelligenceCursorKey, cursor: string): void;
  delete?(key: IntelligenceCursorKey): void;
  clearContributor(contributorId: string, sessionGeneration?: string): void;
  clearGeneration(sessionGeneration: string): void;
  clearPartition(partitionKey: string): void;
  clearAll(): void;
  readonly size: number;
}

export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

export interface ContributorCircuitBreaker {
  state(contributorId: string): CircuitBreakerState;
  allow(contributorId: string, nowMs: number): boolean;
  recordSuccess(contributorId: string): void;
  recordFailure(contributorId: string, nowMs: number): void;
  clearContributor(contributorId: string): void;
  clearAll(): void;
}

export interface IntelligenceConcurrencyLimiter {
  acquire(signal: AbortSignal): Promise<(() => void) | undefined>;
  readonly active: number;
  readonly limit: number;
}

export type IntelligenceCollectionCompleteness = 'complete' | 'required-degraded' | 'optional-degraded';

export interface IntelligenceCollectedBatch {
  readonly contributorId: string;
  readonly registrationGeneration: string;
  readonly schemaVersion: string;
  readonly items: readonly ProvenancedIntelligenceItem[];
  readonly removedIds: readonly string[];
  readonly isDelta: boolean;
  readonly cursorAdvanced: boolean;
  readonly nextCursor?: string;
  readonly payloadBytes: number;
  readonly renderedChars: number;
  readonly durationMs: number;
}

export interface IntelligenceCollectionOutcome {
  readonly items: readonly ProvenancedIntelligenceItem[];
  readonly batches: readonly IntelligenceCollectedBatch[];
  readonly blockedItems: readonly IntelligenceBarrierBlockedItem[];
  readonly degradedContributors: readonly IntelligenceDegradedContributor[];
  readonly completeness: IntelligenceCollectionCompleteness;
  readonly selectedContributorIds: readonly string[];
  readonly skippedContributorIds: readonly string[];
  readonly collectedAt: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly authority: IntelligenceAuthorityContext;
}

export interface IntelligenceCollectOptions {
  readonly parentTraceContext?: PoTraceContext;
}

export interface IntelligenceCollector {
  collect(
    request: IntelligenceCollectRequest,
    options?: IntelligenceCollectOptions,
  ): Promise<IntelligenceCollectionOutcome>;
  markChanged?(contributorId: string): void;
  /** Immediately clears all snapshots, cursors, and pending change markers, invalidating in-flight commits. */
  invalidateAll?(): void;
  /** Immediately clears snapshots, cursors, and pending change markers for one contributor, invalidating in-flight commits. */
  invalidateContributor?(contributorId: string): void;
  dispose?(): void;
}

export interface IntelligenceCollectorOptions {
  readonly registry: ContributorRegistry;
  readonly cursors?: IntelligenceCursorStore;
  readonly circuitBreaker?: ContributorCircuitBreaker;
  readonly budgets?: Partial<IntelligenceCollectionBudgets>;
  readonly hostConcurrencyLimiter?: IntelligenceConcurrencyLimiter;
  readonly now?: () => number;
  readonly maxSnapshotEntries?: number;
  readonly itemTtlMs?: number;
  readonly validUntil?: string;
  readonly destination?: string;
  readonly forkContext?: readonly IntelligenceForkContextEntry[];
  readonly telemetry?: IntelligenceTelemetry;
}
