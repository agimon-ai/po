import type {
  DecodedOpportunityEvidencePreview,
  WakeOpportunityCard,
  WakeOpportunityEvidenceLink,
} from '../../schemas/wakeOpportunity';
import type { WakeOwner } from '../wakeDeadlines/type';

export type OpportunityStatus = 'eligible' | 'reserved' | 'submitted' | 'acknowledged' | 'expired';

export type OpportunityDispositionAction = 'dismiss' | 'snooze';

export type OpportunityFailureClass = 'transient' | 'revoked' | 'invalid_authority' | 'schema_violation' | 'expired';

export interface WakeOpportunityRecord extends WakeOwner {
  readonly itemId: string;
  readonly ownerPrincipal: string;
  readonly partitionKey: string;
  readonly opportunityKey: string;
  readonly evidenceRevision: string;
  readonly status: OpportunityStatus;
  readonly idempotencyKey: string | null;
  readonly reservationToken: string | null;
  readonly reservationExpiresAt: number | null;
  readonly eligibleAt: number;
  readonly expiresAt: number | null;
  readonly reservedAt: number | null;
  readonly submittedAt: number | null;
  readonly acknowledgedAt: number | null;
  readonly expiredAt: number | null;
  readonly updatedAt: number;
}

export interface WakeDispositionRecord extends WakeOwner {
  readonly requestId: string;
  readonly itemId: string;
  readonly expectedRevision: string;
  readonly action: OpportunityDispositionAction;
  readonly ownerPrincipal: string;
  readonly untilAt: number | null;
  readonly createdAt: number;
}

export interface WakeRetryRecord extends WakeOwner {
  readonly itemId: string;
  readonly evidenceRevision: string;
  readonly attemptCount: number;
  readonly nextAttemptAt: number | null;
  readonly failureClass: OpportunityFailureClass;
  readonly reservationExpiresAt: number | null;
  readonly updatedAt: number;
}

export interface RegisterOpportunityInput {
  readonly owner: WakeOwner;
  /** Optional opaque item identifier; defaults to a generated `opp-<uuid>`. */
  readonly itemId?: string;
  readonly ownerPrincipal: string;
  readonly partitionKey: string;
  readonly opportunityKey: string;
  readonly evidenceRevision: string;
  readonly eligibleAt: number;
  readonly expiresAt?: number | null;
}

export interface RegisterOpportunityResult {
  readonly created: boolean;
  readonly record: WakeOpportunityRecord;
}

export interface ReserveBudgetCheck {
  readonly isActiveOrWaiting?: boolean;
  /** Counts against the owner-requested daily limit instead of the unsolicited budget. */
  readonly ownerRequested?: boolean;
  readonly cooldownMs?: number;
  readonly dailyWindowMs?: number;
  readonly dailyMax?: number;
}

export interface ReserveOpportunityInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly evidenceRevision: string;
  readonly idempotencyKey: string;
  readonly now: number;
  readonly ttlMs?: number;
  readonly reservationToken?: string;
  /** When provided, atomically enforces the unsolicited interruption budget inside the reservation transaction. */
  readonly budget?: ReserveBudgetCheck;
}

export type ReserveOpportunityResult =
  | { readonly status: 'reserved'; readonly record: WakeOpportunityRecord; readonly reservationToken: string }
  | {
      readonly status: 'budget_exceeded';
      readonly reason: 'active_or_waiting' | 'cooldown' | 'daily_cap';
      readonly recentCount: number;
      readonly record: WakeOpportunityRecord;
      readonly retryAfterAt?: number;
    }
  | {
      readonly status:
        | 'already_reserved'
        | 'already_submitted'
        | 'already_acknowledged'
        | 'expired'
        | 'dismissed'
        | 'snoozed'
        | 'stale_revision'
        | 'not_found'
        | 'idempotency_conflict';
      readonly record?: WakeOpportunityRecord;
      readonly retryAfterAt?: number;
    };

export interface MarkSubmittedInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly evidenceRevision: string;
  readonly reservationToken: string;
  readonly idempotencyKey: string;
  readonly now: number;
}

export type MarkSubmittedResult =
  | {
      readonly status: 'submitted' | 'already_submitted' | 'already_acknowledged';
      readonly record: WakeOpportunityRecord;
    }
  | { readonly status: 'conflict' | 'not_found' | 'expired'; readonly record?: WakeOpportunityRecord };

export interface AcknowledgeOpportunityInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly evidenceRevision: string;
  readonly idempotencyKey?: string;
  readonly now: number;
}

export type AcknowledgeOpportunityResult =
  | { readonly status: 'acknowledged' | 'already_acknowledged'; readonly record: WakeOpportunityRecord }
  | { readonly status: 'conflict' | 'not_found' | 'expired'; readonly record?: WakeOpportunityRecord };

export interface ReleaseReservationInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly reservationToken: string;
  readonly now: number;
}

export interface ExpireOpportunityInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly evidenceRevision?: string;
  readonly now: number;
}

export interface CheckInterruptionBudgetInput {
  readonly owner: WakeOwner;
  readonly ownerPrincipal: string;
  readonly now: number;
  readonly isActiveOrWaiting?: boolean;
  readonly ownerRequested?: boolean;
  readonly cooldownMs?: number;
  readonly dailyWindowMs?: number;
  readonly dailyMax?: number;
}

export type InterruptionBudgetResult =
  | { readonly allowed: true; readonly recentCount: number }
  | {
      readonly allowed: false;
      readonly reason: 'active_or_waiting' | 'cooldown' | 'daily_cap';
      readonly recentCount: number;
      readonly nextEligibleAt?: number;
    };

export interface DismissOpportunityInput {
  readonly owner: WakeOwner;
  readonly ownerPrincipal: string;
  readonly itemId: string;
  readonly expectedRevision: string;
  readonly requestId: string;
  readonly now: number;
}

export interface SnoozeOpportunityInput {
  readonly owner: WakeOwner;
  readonly ownerPrincipal: string;
  readonly itemId: string;
  readonly expectedRevision: string;
  readonly until: number;
  readonly requestId: string;
  readonly now: number;
}

export type DispositionResult =
  | { readonly status: 'applied' | 'replayed'; readonly disposition: WakeDispositionRecord }
  | {
      readonly status: 'not_found' | 'forbidden_owner' | 'stale_revision' | 'idempotency_conflict' | 'invalid_until';
    };

export interface RecordRetryFailureInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly evidenceRevision: string;
  readonly failureClass: OpportunityFailureClass;
  readonly now: number;
  readonly expiresAt?: number | null;
  readonly reservationExpiresAt?: number | null;
}

export interface RecordRetryFailureResult {
  readonly status: 'scheduled' | 'exhausted' | 'non_retryable' | 'expired';
  readonly retry: WakeRetryRecord;
}

export interface RecoverOpportunitiesResult {
  readonly releasedToEligible: number;
  readonly markedExpired: number;
  readonly pendingAcknowledgements: readonly WakeOpportunityRecord[];
}

export interface WakeOpportunityStoreOptions {
  /** Deterministic RNG hook for bounded retry jitter (returns value in [0, 1)). */
  readonly random?: () => number;
  /** Optional override for retry jitter ratio. Defaults to `OPPORTUNITY_RETRY_JITTER_RATIO` (`DEFAULT_RETRY_JITTER_RATIO`). */
  readonly jitterRatio?: number;
}

export interface WakeOpportunityStore {
  register(input: RegisterOpportunityInput): Promise<RegisterOpportunityResult>;
  get(owner: WakeOwner, itemId: string): Promise<WakeOpportunityRecord | undefined>;
  getByKey(
    owner: WakeOwner,
    opportunityKey: string,
    evidenceRevision: string,
  ): Promise<WakeOpportunityRecord | undefined>;
  list(owner: WakeOwner, status?: OpportunityStatus): Promise<WakeOpportunityRecord[]>;
  reserve(input: ReserveOpportunityInput): Promise<ReserveOpportunityResult>;
  releaseReservation(input: ReleaseReservationInput): Promise<boolean>;
  markSubmitted(input: MarkSubmittedInput): Promise<MarkSubmittedResult>;
  acknowledge(input: AcknowledgeOpportunityInput): Promise<AcknowledgeOpportunityResult>;
  expire(input: ExpireOpportunityInput): Promise<boolean>;
  checkBudget(input: CheckInterruptionBudgetInput): Promise<InterruptionBudgetResult>;
  dismiss(input: DismissOpportunityInput): Promise<DispositionResult>;
  snooze(input: SnoozeOpportunityInput): Promise<DispositionResult>;
  dispositions(owner: WakeOwner, itemId: string): Promise<WakeDispositionRecord[]>;
  recordRetryFailure(input: RecordRetryFailureInput): Promise<RecordRetryFailureResult>;
  getRetry(owner: WakeOwner, itemId: string, evidenceRevision: string): Promise<WakeRetryRecord | undefined>;
  dueRetries(now: number): Promise<WakeRetryRecord[]>;
  clearRetry(owner: WakeOwner, itemId: string, evidenceRevision: string): Promise<void>;
  recover(owner: WakeOwner, now: number): Promise<RecoverOpportunitiesResult>;
  projectCard(input: ProjectOpportunityCardInput): Promise<ProjectOpportunityCardResult>;
  inspectEvidence(input: InspectOpportunityEvidenceInput): Promise<InspectOpportunityEvidenceResult>;
}

export interface ProjectOpportunityCardInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly callerPrincipal: string;
  readonly recommendation: string;
  readonly timingRationale: string;
  readonly sourceBadges?: readonly string[];
  readonly evidenceLinks?: readonly WakeOpportunityEvidenceLink[];
  readonly openFeedbackCount?: number;
  readonly now: number;
}

export type ProjectOpportunityCardResult =
  | { readonly status: 'ok'; readonly card: WakeOpportunityCard; readonly record: WakeOpportunityRecord }
  | { readonly status: 'not_found' | 'forbidden_owner' | 'invalid_card'; readonly error?: string };

export interface OpportunityEvidenceSnapshot {
  readonly bytes: Uint8Array;
  readonly mimeType?: string;
  readonly sha256?: string;
  readonly withdrawn?: boolean;
}

export interface InspectOpportunityEvidenceInput {
  readonly owner: WakeOwner;
  readonly itemId: string;
  readonly callerPrincipal: string;
  readonly expectedItemRevision: string;
  readonly expectedEvidenceRevision: string;
  readonly now: number;
  readonly maxBytes?: number;
  readonly expectedSha256?: string;
  readonly readSnapshot: (record: WakeOpportunityRecord) => Promise<OpportunityEvidenceSnapshot | undefined>;
}

export type InspectOpportunityEvidenceResult =
  | {
      readonly status: 'available';
      readonly itemId: string;
      readonly itemRevision: string;
      readonly evidenceRevision: string;
      readonly sha256?: string;
      readonly preview: DecodedOpportunityEvidencePreview;
    }
  | {
      readonly status: 'not_found' | 'forbidden_owner' | 'stale_revision' | 'expired' | 'unavailable';
      readonly reason?: 'missing' | 'withdrawn' | 'integrity_mismatch' | 'superseded' | 'expired';
    };
