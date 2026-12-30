import type {
  IntelligenceAudience,
  IntelligenceAuthorityContext,
  IntelligenceConstituency,
  IntelligenceInspectionHandle,
  IntelligenceLane,
  ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';

import type { IntelligenceAuthorityErrorCode } from '../../dataTypes/authorityErrors';

export interface IntelligenceHostPrincipalInput {
  readonly issuer: string;
  readonly subject: string;
  readonly identityKind: 'local-owner' | 'hosted';
  readonly org?: string;
}

export interface IntelligenceHostSeatBinding {
  readonly seatId: string;
  readonly verified: boolean;
  readonly workspaceId?: string;
}

export interface IntelligenceHostWorkspaceAdmission {
  readonly workspaceId: string;
  readonly admitted: boolean;
  readonly visibleWorkspaceIds?: readonly string[];
}

export interface IntelligenceHostPartitionInput {
  readonly kind: 'personal' | 'personal-in-space' | 'workspace' | 'org-seat';
  readonly spaceId?: string;
  readonly parentSpaceId?: string;
  readonly parentIncarnation?: string;
  readonly providerIdentity?: string;
  readonly localTenancy?: string;
  readonly workspaceId?: string;
}

export interface IntelligenceHostCompositionInput {
  readonly environmentKind: 'local' | 'hosted';
  readonly principal?: IntelligenceHostPrincipalInput;
  readonly workspaceAdmission?: IntelligenceHostWorkspaceAdmission;
  readonly partition: IntelligenceHostPartitionInput;
  readonly constituency: IntelligenceConstituency;
  readonly lane?: IntelligenceLane;
  readonly sessionId: string;
  readonly sessionGeneration: string;
  readonly trustedAssistant: boolean;
  readonly seatBinding?: IntelligenceHostSeatBinding;
  readonly grants: readonly string[];
  readonly permittedDestinations: readonly string[];
}

export interface IntelligenceAuthorityProjectionInput {
  readonly authority: IntelligenceAuthorityContext;
  readonly now: string;
}

export interface IntelligenceAuthorityPolicy {
  /** Validates and projects an immutable authority context before collection. */
  validateContext(input: IntelligenceAuthorityProjectionInput): IntelligenceAuthorityContext;
  /** Intersects permitted destinations across provenance entries. */
  intersectDestinations(destinationSets: readonly (readonly string[])[]): readonly string[];
}

export type IntelligenceForkContextSource = 'parent-transcript' | 'setup' | 'memory' | 'inspection-result';

export interface IntelligenceForkContextEntry {
  readonly id: string;
  readonly source: IntelligenceForkContextSource;
  readonly lane: IntelligenceLane;
  readonly audience: IntelligenceAudience;
  readonly partitionKey?: string;
  readonly permittedDestinations?: readonly string[];
}

export interface IntelligenceForkBlockedEntry {
  readonly id: string;
  readonly source: IntelligenceForkContextSource;
  readonly reason: IntelligenceAuthorityErrorCode;
}

export interface IntelligenceForkCheckResult {
  readonly allowed: boolean;
  readonly blockedEntries: readonly IntelligenceForkBlockedEntry[];
}

export interface IntelligenceCorrelationAuthorityResult {
  readonly audience: IntelligenceAudience;
  readonly permittedDestinations: readonly string[];
}

export interface IntelligenceBarrierBlockedItem {
  readonly id: string;
  readonly contributorId: string;
  readonly reason: IntelligenceAuthorityErrorCode;
}

export interface IntelligenceBarrierResult {
  readonly allowedItems: readonly ProvenancedIntelligenceItem[];
  readonly blockedItems: readonly IntelligenceBarrierBlockedItem[];
  readonly forkCheck: IntelligenceForkCheckResult;
}

export interface IntelligenceInspectionHandleCheck {
  readonly handle: IntelligenceInspectionHandle;
  readonly authority: IntelligenceAuthorityContext;
  readonly now: string;
}
