import type {
  IntelligenceAuthorityContext,
  IntelligenceContributionKind,
  IntelligenceInvalidReference,
  IntelligenceReference,
  IntelligenceRevalidationResult,
  SteeringPacket,
} from '@agimon-ai/po-core/intelligence';

export type RevalidationFailureDetail =
  | 'missing'
  | 'ambiguous'
  | 'stale'
  | 'revoked'
  | 'authority-changed'
  | 'expired'
  | 'disposed'
  | 'generation-replaced'
  | 'contributor-inactive'
  | 'aborted'
  | 'check-error';

export interface DetailedInvalidReference extends IntelligenceInvalidReference {
  readonly detail: RevalidationFailureDetail;
}

export interface DetailedRevalidationResult extends IntelligenceRevalidationResult {
  readonly invalidRefs: readonly DetailedInvalidReference[];
}

export interface BoundItemEvidenceEntry {
  readonly entryKind: 'item';
  readonly ref: string;
  readonly kind: IntelligenceContributionKind;
  readonly revision: string;
  readonly contributorId: string;
  readonly registrationGeneration: string;
  readonly sessionGeneration: string;
  readonly authorityFingerprint: string;
  readonly partitionKey: string;
  readonly expiresAt: string;
  readonly provenanceValidUntil: string;
  readonly references: readonly IntelligenceReference[];
}

export interface BoundInspectionEvidenceEntry {
  readonly entryKind: 'inspection';
  readonly ref: string;
  readonly contributorId: string;
  readonly namespace: string;
  readonly operation: string;
  readonly authorityFingerprint: string;
  readonly partitionKey: string;
  readonly expiresAt: string;
}

export type BoundEvidenceEntry = BoundItemEvidenceEntry | BoundInspectionEvidenceEntry;

export interface EvidenceReferenceRevision {
  readonly namespace: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly revision: string;
  readonly windowId?: string;
}

export type EvidenceLiveRevisionCheckResult =
  | {
      readonly status: 'current';
      /** Current revision for an item entry. Required to match `entry.revision` for item entries. */
      readonly revision?: string;
      /** Optional live revision vector for the entry's underlying `references`. */
      readonly referenceRevisions?: readonly EvidenceReferenceRevision[];
    }
  | {
      readonly status: 'stale' | 'revoked' | 'missing' | 'expired' | 'authority-changed' | 'ambiguous';
    };

export interface EvidenceLiveRevisionCheckInput {
  readonly ref: string;
  readonly entry: BoundEvidenceEntry;
  readonly authority: IntelligenceAuthorityContext;
  readonly signal?: AbortSignal;
}

export type EvidenceLiveRevisionCheck = (
  input: EvidenceLiveRevisionCheckInput,
) => Promise<EvidenceLiveRevisionCheckResult> | EvidenceLiveRevisionCheckResult;

export interface IntelligenceRevalidatorOptions {
  /** Exact SteeringPacket whose evidence entries and provenance are bound immutably. */
  readonly packet: SteeringPacket;
  /** Host-verified authority context that the packet and revalidation calls must match. */
  readonly authority: IntelligenceAuthorityContext;
  /** Injected live revision check invoked for each eligible evidence reference. */
  readonly checkLiveRevision: EvidenceLiveRevisionCheck;
  /** Optional live host authority lookup checked before and after async live revision checks. */
  readonly getCurrentAuthority?: () => IntelligenceAuthorityContext | undefined;
  /** Optional check matching `ContributorRegistry.isActive(id, registrationGeneration)`. */
  readonly isContributorActive?: (contributorId: string, registrationGeneration: string) => boolean;
  /** Optional host/session disposal check evaluated before and after await. */
  readonly isDisposed?: () => boolean;
  /** Optional live session generation lookup evaluated before and after await. */
  readonly getCurrentSessionGeneration?: () => string | undefined;
  /** Optional injectable clock returning current time (ISO string, epoch ms, or Date). */
  readonly now?: () => Date | string | number;
}

export interface IntelligenceRevalidator {
  /** Revalidates cited evidence references before acting or notifying. */
  revalidate(
    refs: readonly string[],
    authority: IntelligenceAuthorityContext,
    signal?: AbortSignal,
  ): Promise<IntelligenceRevalidationResult>;
}

export interface BoundIntelligenceRevalidator extends IntelligenceRevalidator {
  readonly packetId: string;
  readonly sessionGeneration: string;
  readonly authorityFingerprint: string;
  readonly partitionKey: string;
  readonly disposed: boolean;
  dispose(): void;
  revalidate(
    refs: readonly string[],
    authority: IntelligenceAuthorityContext,
    signal?: AbortSignal,
  ): Promise<DetailedRevalidationResult>;
}
