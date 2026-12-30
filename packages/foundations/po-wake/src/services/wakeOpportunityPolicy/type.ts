export interface OpportunityEntityRef {
  readonly namespace: string;
  readonly id: string;
}

export interface OpportunityWindow {
  readonly start: string | number;
  readonly end?: string | number;
}

/**
 * Verified structural inputs for canonical opportunity identity.
 * Must contain only metadata identifiers and time bounds, never raw prompts,
 * reasoning, or private evidence payloads.
 */
export interface CanonicalOpportunityInput {
  readonly sessionId: string;
  readonly partitionKey: string;
  readonly entityIds: readonly OpportunityEntityRef[];
  readonly window: OpportunityWindow;
  readonly proposedOutcome: string;
}

export interface OpportunityItemIdInput {
  readonly sessionId: string;
  readonly partitionKey: string;
  readonly opportunityKey: string;
  readonly evidenceRevision: string;
}

export interface AdmissionIdempotencyKeyInput {
  readonly partitionKey: string;
  readonly itemId: string;
  readonly evidenceRevision: string;
}

export interface OpportunityIdentityInput extends CanonicalOpportunityInput {
  readonly evidenceRevision: string;
}

export interface OpportunityIdentity {
  readonly partitionKey: string;
  readonly opportunityKey: string;
  readonly itemId: string;
  readonly evidenceRevision: string;
  readonly idempotencyKey: string;
}

export const OPPORTUNITY_RETRY_FAILURE_CLASSES = [
  'transient',
  'revoked',
  'invalid_authority',
  'permanent_schema_violation',
] as const;

export type OpportunityRetryFailureClass = (typeof OPPORTUNITY_RETRY_FAILURE_CLASSES)[number];

export interface OpportunityRetryPlanInput {
  readonly failureClass: OpportunityRetryFailureClass;
  readonly attemptCount: number;
  readonly now: number;
  readonly expiresAt: number;
  /** Injected deterministic or seeded jitter sample in [0, 1]. Never uses ambient Math.random(). */
  readonly jitter: () => number;
  readonly maxRetries?: number;
  /** Symmetric jitter fraction applied around the base backoff delay, in [0, 1). */
  readonly jitterRatio?: number;
}

export interface OpportunityRetryScheduled {
  readonly retry: true;
  readonly failureClass: 'transient';
  readonly attemptCount: number;
  readonly baseDelayMs: number;
  readonly jitterMs: number;
  readonly delayMs: number;
  readonly nextAttemptAt: number;
}

export type OpportunityRetryStopReason = 'non_retryable' | 'exhausted' | 'expired';

export interface OpportunityRetryStopped {
  readonly retry: false;
  readonly reason: OpportunityRetryStopReason;
  readonly failureClass: OpportunityRetryFailureClass;
  readonly nextAttemptCount: number;
}

export type OpportunityRetryDecision = OpportunityRetryScheduled | OpportunityRetryStopped;
