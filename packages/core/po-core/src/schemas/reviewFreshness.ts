import type { PoApprovalDescription } from './approvalPrompt';
import type { ReviewMatchedRule, ReviewRequest, ReviewResult } from './review';

export interface ReviewBindingV1 {
  readonly version: 1;
  readonly owner: string;
  readonly purpose: string;
  readonly targetHash: string;
  readonly contentHash: string;
  readonly reviewDigest: string;
  readonly policyRevision: string;
}

export interface ReviewFreshnessOptions {
  readonly owner: string;
  readonly purpose: string;
  readonly targetKey?: string;
  readonly lineageId?: string;
  readonly previousContentHash?: string;
  readonly evidenceDigest?: string;
  readonly defaultMaxAttempts?: number;
  readonly reuse?: 'none' | 'review' | 'review-or-approval';
  readonly humanApproval?: 'none' | 'optional' | 'required';
  readonly similarityFallback?: boolean;
}

export interface ReviewAttemptBudget {
  readonly ruleId: string;
  readonly attemptsUsed: number;
  readonly maxAttempts?: number;
  readonly attemptsRemaining?: number;
  readonly escalationDue: boolean;
  readonly duplicate: boolean;
}

export interface ReviewFreshnessResult {
  readonly binding: ReviewBindingV1;
  readonly lineageId: string;
  readonly lineageMatch: 'target' | 'predecessor' | 'similarity' | 'new';
  readonly source: 'evaluated' | 'review' | 'approval' | 'rejection';
  readonly budgets: readonly ReviewAttemptBudget[];
  readonly feedback?: string;
  readonly humanDecision?: ReviewReceiptStatus;
}

export type ReviewReceiptStatus =
  | { readonly state: 'missing' | 'expired' | 'revoked' }
  | { readonly state: 'pending'; readonly approvalId: string }
  | { readonly state: 'denied'; readonly approvalId: string; readonly feedback?: string }
  | { readonly state: 'approved'; readonly approvalId: string; readonly expiresAt: number }
  | { readonly state: 'unavailable'; readonly reason: string };

export interface PoReviewDecisionRequest {
  readonly binding: ReviewBindingV1;
  readonly description: PoApprovalDescription;
  readonly ttlMs?: number;
}

export interface ReviewPreparation {
  readonly request: ReviewRequest & { readonly freshness: ReviewFreshnessOptions };
  readonly rules: readonly ReviewMatchedRule[];
  readonly policyRevision: string;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly reusable: boolean;
}

export type PreparedReview =
  | { readonly state: 'hit'; readonly result: ReviewResult }
  | { readonly state: 'reserved'; readonly token: string; readonly binding: ReviewBindingV1 };

/** Trusted session evaluators only. Never forward reservation tokens to clients. */
export interface PoReviewFreshnessService {
  prepare(input: ReviewPreparation, signal?: AbortSignal): Promise<PreparedReview>;
  commit(token: string, result: ReviewResult): Promise<ReviewResult>;
  release(token: string): Promise<void>;
  inspect(input: ReviewPreparation): Promise<ReviewFreshnessResult | undefined>;
}
