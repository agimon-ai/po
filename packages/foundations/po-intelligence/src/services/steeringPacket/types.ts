import type {
  IntelligenceAuthorityContext,
  IntelligenceDegradedContributor,
  IntelligenceDirection,
  IntelligenceGuidance,
  IntelligenceInspectionHandle,
  IntelligenceOpportunity,
  IntelligencePacketState,
  IntelligenceSignal,
  IntelligenceSuppression,
  ProvenancedIntelligenceItem,
  SteeringPacket,
} from '@agimon-ai/po-core/intelligence';

import type { RankedOpportunity } from '../ranking';
import type { SuppressionEvaluationOptions } from '../suppression';

export interface SteeringPacketCacheKey {
  readonly sessionGeneration: string;
  readonly partitionKey: string;
  readonly authorityFingerprint: string;
}

export interface SteeringPacketCache {
  get(key: SteeringPacketCacheKey): SteeringPacket | undefined;
  set(key: SteeringPacketCacheKey, packet: SteeringPacket): void;
  clearContributor(contributorId: string): void;
  clearGeneration(sessionGeneration: string): void;
  clearPartition(partitionKey: string): void;
  clearAll(): void;
  readonly size: number;
}

export interface SteeringPacketBudget {
  readonly maxChars: number;
  readonly maxEstimatedTokens: number;
  readonly maxSignals: number;
  readonly maxOpportunities: number;
}

export interface SteeringPacketAssemblyInput {
  readonly packetId: string;
  readonly authority: IntelligenceAuthorityContext;
  readonly now: string;
  readonly validUntil?: string;
  readonly directions?: readonly ProvenancedIntelligenceItem<IntelligenceDirection>[];
  readonly signals?: readonly ProvenancedIntelligenceItem<IntelligenceSignal>[];
  readonly guidance?: readonly ProvenancedIntelligenceItem<IntelligenceGuidance>[];
  readonly rankedOpportunities?: readonly RankedOpportunity[];
  readonly opportunities?: readonly ProvenancedIntelligenceItem<IntelligenceOpportunity>[];
  readonly suppressions?: readonly ProvenancedIntelligenceItem<IntelligenceSuppression>[];
  readonly inspections?: readonly IntelligenceInspectionHandle[];
  readonly degradedContributors?: readonly IntelligenceDegradedContributor[];
  readonly requiredContributors?: readonly string[];
  readonly budget?: Partial<SteeringPacketBudget>;
  readonly suppressionOptions?: SuppressionEvaluationOptions;
}

export type SteeringPacketDropReason =
  | 'cross-authority'
  | 'expired'
  | 'suppressed'
  | 'required-degraded'
  | 'orphan-evidence'
  | 'over-budget';

export interface SteeringPacketSize {
  readonly chars: number;
  readonly estimatedTokens: number;
}

export interface SteeringPacketAssemblyMeta {
  readonly chars: number;
  readonly estimatedTokens: number;
  readonly budget: SteeringPacketBudget;
  readonly droppedByReason: Readonly<Record<SteeringPacketDropReason, number>>;
  readonly suppressedOpportunityCount: number;
  readonly suppressedSignalCount: number;
  readonly deferredOpportunityIds: readonly string[];
  readonly orphanOpportunityIds: readonly string[];
}

export interface SteeringPacketAssemblyResult {
  readonly packet: SteeringPacket;
  readonly meta: SteeringPacketAssemblyMeta;
}

export interface SteeringPacketAssembler {
  /** Assembles a bounded, immutable, provenance-stamped SteeringPacket. */
  readonly defaultState: IntelligencePacketState;
  assemble(input: SteeringPacketAssemblyInput): SteeringPacketAssemblyResult;
}
