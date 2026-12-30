import type {
  IntelligenceAuthorityContext,
  IntelligenceInspectionHandle,
  IntelligenceInspectionResult,
  PoIntelligenceEngineService,
  SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import type { PoTraceContext } from '@agimon-ai/po-core/telemetry';
import type { Effect } from 'effect';

import type { IntelligenceForkContextEntry } from '../authority/types';
import type {
  ContributorCircuitBreaker,
  IntelligenceCollectionBudgets,
  IntelligenceConcurrencyLimiter,
  IntelligenceCursorStore,
} from '../collection/types';
import type { ContributorRegistry } from '../contributorRegistry';
import type { IntelligenceTelemetry } from '../intelligenceTelemetry';
import type { RankingWeights } from '../ranking';
import type { EvidenceLiveRevisionCheck } from '../revalidation';
import type { SteeringPacketBudget, SteeringPacketCache } from '../steeringPacket';
import type { SuppressionEvaluationOptions } from '../suppression';

export interface IntelligenceInspectionExecutionInput {
  readonly handle: IntelligenceInspectionHandle;
  readonly authority: IntelligenceAuthorityContext;
  readonly args?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export type IntelligenceInspectionExecutor = (
  input: IntelligenceInspectionExecutionInput,
) => Promise<IntelligenceInspectionResult> | IntelligenceInspectionResult;

export interface IntelligenceEngineOptions {
  readonly runLog?: (effect: Effect.Effect<void>) => void;
  readonly registry: ContributorRegistry;
  /**
   * Live host authority resolver invoked before and after every engine operation.
   * Caller-supplied request authority is never trusted. Returning undefined fails closed.
   */
  readonly resolveAuthority: () => IntelligenceAuthorityContext | undefined;
  readonly cursorStore?: IntelligenceCursorStore;
  readonly packetCache?: SteeringPacketCache;
  readonly circuitBreaker?: ContributorCircuitBreaker;
  readonly hostConcurrencyLimiter?: IntelligenceConcurrencyLimiter;
  readonly collectionBudgets?: Partial<IntelligenceCollectionBudgets>;
  readonly packetBudget?: Partial<SteeringPacketBudget>;
  readonly rankingWeights?: RankingWeights;
  readonly suppressionOptions?: SuppressionEvaluationOptions;
  /**
   * Live evidence revision checker injected into bound revalidators (#76).
   * When omitted, revalidation fails closed rather than reporting unverified refs as current.
   */
  readonly checkLiveRevision?: EvidenceLiveRevisionCheck;
  /** Optional read-only executor invoked for admitted, live opaque inspection handles. */
  readonly executeInspection?: IntelligenceInspectionExecutor;
  /** Optional factory for packet-level inspection handles when contributors declare inspections. */
  readonly deriveInspectionHandles?: (
    packet: Pick<SteeringPacket, 'directions' | 'signals' | 'guidance' | 'opportunities'>,
    authority: IntelligenceAuthorityContext,
    now: string,
  ) => readonly IntelligenceInspectionHandle[];
  readonly forkContext?: readonly IntelligenceForkContextEntry[];
  readonly itemTtlMs?: number;
  readonly packetTtlMs?: number;
  readonly telemetry?: IntelligenceTelemetry;
  readonly now?: () => number;
}

export interface IntelligenceTraceCallOptions {
  readonly parentTraceContext?: PoTraceContext;
}

export interface IntelligenceEngine extends PoIntelligenceEngineService {
  /** Collects a bounded SteeringPacket with optional parent trace correlation (e.g. po_wake.cycle). */
  collectPacket(
    request: Parameters<PoIntelligenceEngineService['collectPacket']>[0],
    options?: IntelligenceTraceCallOptions,
  ): Promise<SteeringPacket>;
  /** Executes an authorized lazy inspection with optional parent trace correlation (e.g. po_wake.evaluator). */
  inspectEvidence(
    handle: IntelligenceInspectionHandle,
    authority: IntelligenceAuthorityContext,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
    options?: IntelligenceTraceCallOptions,
  ): Promise<IntelligenceInspectionResult>;
  /** Resolves a live, authority-scoped opaque inspection handle from the latest packet. */
  resolveHandle(handleId: string, authority: IntelligenceAuthorityContext): IntelligenceInspectionHandle | undefined;
  /** Immediately clears cached packets, bound revalidators, and live handles. */
  invalidateAll(): void;
  /** Immediately clears cached packets, bound revalidators, and live handles referencing a contributor. */
  invalidateContributor(contributorId: string): void;
  /** Marks a contributor as changed so bounded collection prioritizes it without starvation. */
  markChanged(contributorId: string): void;
  readonly disposed: boolean;
  dispose(): void;
}
