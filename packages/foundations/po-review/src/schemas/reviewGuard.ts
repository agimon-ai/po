import type {
  PoOperationAfterEvent,
  PoOperationAfterResult,
  PoOperationBeforeEvent,
  PoOperationBeforeResult,
} from '@agimon-ai/po-core/operationHook';
import type { ReviewImage, ReviewRule } from '@agimon-ai/po-core/review';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

/**
 * Session service providing reusable operation guardrail evaluation, owner-scoped durable checkpoints,
 * bounded escalation, and evidence-backed human approval handoff.
 */
export const PO_REVIEW_GUARD_SERVICE = 'po/review-guard';

export type ReviewGuardEvidencePolicy = 'required' | 'optional';
export type ReviewGuardSubmitPolicy = 'separate-submit-approval' | 'trust-approved-draft';
export type ReviewGuardKind = 'draft' | 'edit' | 'submit' | 'effect';

export interface ReviewGuardTarget {
  /** Stable logical target identifier within the owner's namespace (never raw draft text). */
  readonly key: string;
  /** Short human-readable label for approval cards. */
  readonly label?: string;
  /** Effectful fields pinned into the approval digest and shown on the approval card. */
  readonly pinnedFields?: Readonly<Record<string, string>>;
}

export interface ReviewGuardContent {
  readonly text: string;
  readonly inserted?: string;
  readonly structure?: string;
  readonly images?: readonly ReviewImage[];
}

export interface ReviewGuardVerifyContext {
  readonly exact: boolean;
  readonly expectedDraftSha256?: string;
  readonly expectedPin: string;
}

export type ReviewGuardLiveVerifier = (context: ReviewGuardVerifyContext) => boolean | Promise<boolean>;

export interface ReviewGuardBeforeInput {
  readonly owner: string;
  readonly event: PoOperationBeforeEvent;
  readonly subject: string;
  readonly target: ReviewGuardTarget;
  readonly facts: Readonly<Record<string, string>>;
  readonly content: ReviewGuardContent;
  readonly rules?: readonly ReviewRule[];
  readonly model?: string;
  readonly kind?: ReviewGuardKind;
  readonly evidencePolicy?: ReviewGuardEvidencePolicy;
  readonly submitPolicy?: ReviewGuardSubmitPolicy;
  /** Domain-owned live verifier called at effect admission before spending a grant. */
  readonly verifyLive?: ReviewGuardLiveVerifier;
  readonly approvalSource?: string;
  readonly approvalTitle?: string;
  readonly approvalSummary?: string;
  readonly signal?: AbortSignal;
}

export interface ReviewGuardAfterInput {
  readonly owner: string;
  readonly event: PoOperationAfterEvent;
  readonly subject: string;
  readonly target: ReviewGuardTarget;
  readonly facts?: Readonly<Record<string, string>>;
  readonly content?: ReviewGuardContent;
  readonly rules?: readonly ReviewRule[];
  readonly model?: string;
  readonly evidencePolicy?: ReviewGuardEvidencePolicy;
  readonly submitPolicy?: ReviewGuardSubmitPolicy;
  readonly signal?: AbortSignal;
}

export interface PoReviewGuardService {
  readonly sessionId: string;
  before(input: ReviewGuardBeforeInput): Promise<PoOperationBeforeResult | void>;
  after(input: ReviewGuardAfterInput): Promise<PoOperationAfterResult | void>;
  clearTarget?(owner: string, targetKey: string): Promise<void>;
}

export const PO_REVIEW_GUARD_CONTRACT = defineServiceContract<PoReviewGuardService>()(PO_REVIEW_GUARD_SERVICE, {
  scope: 'session',
  description:
    'Evaluate operation guardrails with owner-scoped durable checkpoints, escalation thresholds, and human approvals.',
});
