import { defineServiceContract } from './serverScope';

/**
 * Shared review activity: every reviewer (code, story, goal and future ones) reports one snapshot, and
 * po-review merges them with its per-finding round ledger into one view for the Review card and tab.
 * Wire types only; no Node imports so web and native entries can share them.
 */

/** Hub channel frame type carrying the merged {@link ReviewView} for one session. */
export const REVIEW_CHANNEL = 'review_activity';
/** `ref.kind` of the attention notice po-review sends when an escalation opens. */
export const REVIEW_NOTICE_REF_KIND = 'review';
/** Source name used for review asks in the session summary and for the Review activity group. */
export const REVIEW_ASK_SOURCE = 'review';
/** Automatic follow-ups across all reviewers per person turn before Po stops and asks once. */
export const REVIEW_RUNAWAY_CAP = 6;

export type ReviewerState = 'clean' | 'checking' | 'fixing' | 'needs-you' | 'off';
export type ReviewFindingSeverity = 'blocking' | 'advisory';
/** auto: Po fixes it on its own; held: kept as an optional suggestion; sent-once: shared with Po once (story). */
export type ReviewFindingDelivery = 'auto' | 'held' | 'sent-once';
/** How many delivered rounds a finding may survive before the person is asked; 'never' keeps it advisory. */
export type ReviewEscalateAfter = number | 'never';

export interface ReviewScoreCriterion {
  readonly label: string;
  readonly met: boolean;
}

export type ReviewFindingEvidence =
  | { readonly kind: 'code'; readonly path: string; readonly line?: number; readonly excerpt?: string }
  | { readonly kind: 'capture'; readonly reviewId: string; readonly frame?: string }
  | { readonly kind: 'score'; readonly score?: number; readonly criteria: readonly ReviewScoreCriterion[] };

export interface ReviewFindingView {
  /** Stable key for the same problem across rounds; a changed fingerprint is a new finding. */
  readonly fingerprint: string;
  readonly severity: ReviewFindingSeverity;
  readonly delivery: ReviewFindingDelivery;
  readonly title: string;
  readonly ruleRef?: { readonly id: string };
  readonly evidence?: ReviewFindingEvidence;
}

export interface ReviewerHandled {
  /** Plain outcome line, such as "Fixed 2 problems". */
  readonly outcome: string;
  readonly effort?: string;
}

/** What one reviewer reports right now. */
export interface ReviewerSnapshot {
  readonly reviewerId: string;
  readonly state: ReviewerState;
  readonly summary: string;
  readonly handled?: ReviewerHandled;
  readonly findings: readonly ReviewFindingView[];
  readonly updatedAt: number;
}

/** A reviewer as the card and tab see it: snapshot plus registration facts and the live round. */
export interface ReviewerView extends ReviewerSnapshot {
  readonly label: string;
  readonly escalateAfter: ReviewEscalateAfter;
  /** Delivered rounds the oldest open finding has survived; only set while fixing with a numeric escalateAfter. */
  readonly round?: number;
}

export type ReviewGuidanceStatus = 'queued' | 'admitted' | 'failed';

export interface ReviewEscalationGuidance {
  readonly status: ReviewGuidanceStatus;
  readonly at: number;
  readonly error?: string;
}

/** One thing that needs the person. A runaway item has no reviewer and allows only guidance or continue. */
export interface ReviewEscalation {
  readonly id: string;
  readonly kind: 'repeat' | 'runaway';
  readonly reviewerId?: string;
  readonly fingerprints: readonly string[];
  /** Round numbers the findings survived, such as [1, 2, 3]. */
  readonly rounds: readonly number[];
  readonly why: string;
  readonly title?: string;
  readonly findings?: readonly ReviewFindingView[];
  readonly pausedAt: number;
  readonly guidance?: ReviewEscalationGuidance;
  /** Decided elsewhere, such as goal closure in Approval; not counted or notified twice. */
  readonly externalDecision?: { readonly kind: 'approval'; readonly id: string };
}

export interface ReviewAcceptedFinding {
  readonly reviewerId: string;
  readonly fingerprint: string;
  readonly title: string;
  readonly acceptedAt: number;
}

export interface ReviewTotals {
  readonly handled: number;
  readonly suggestions: number;
  readonly needsYou: number;
}

export interface ReviewView {
  readonly sessionId: string;
  readonly reviewers: readonly ReviewerView[];
  readonly escalations: readonly ReviewEscalation[];
  readonly accepted: readonly ReviewAcceptedFinding[];
  readonly resumedAt?: number;
  readonly totals: ReviewTotals;
  readonly updatedAt: number;
}

export type ReviewerAction =
  | { readonly kind: 'guidance'; readonly escalationId: string; readonly text: string }
  | { readonly kind: 'accept'; readonly fingerprints: readonly string[] }
  | { readonly kind: 'undo-accept'; readonly fingerprints: readonly string[] }
  | { readonly kind: 'fix-suggestions'; readonly fingerprints: readonly string[] }
  | { readonly kind: 'change-rule'; readonly fingerprints: readonly string[]; readonly ruleId?: string }
  | { readonly kind: 'continue' };

export interface ReviewerRegistration {
  readonly id: string;
  readonly label: string;
  readonly escalateAfter: ReviewEscalateAfter;
  snapshot(): ReviewerSnapshot | Promise<ReviewerSnapshot>;
  /** Call the listener whenever the snapshot may have changed. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Reviewer-specific work for fix-suggestions and change-rule; guidance and accept are handled by po-review. */
  act?(action: ReviewerAction, signal?: AbortSignal): Promise<void>;
}

/** Result of asking to send findings to Po for one automatic round. */
export interface ReviewRoundTicket {
  /** Set when at least one fingerprint may be delivered; finish it with delivered or released. */
  readonly roundId?: string;
  /** Fingerprints to send to Po now. */
  readonly deliver: readonly string[];
  /** Fingerprints that just escalated and must not be sent again. */
  readonly escalate: readonly string[];
  /** True when the shared runaway cap stopped this round. */
  readonly capped: boolean;
}

export interface ReviewOpenEscalation {
  readonly fingerprints: readonly string[];
  readonly why: string;
  readonly title?: string;
  readonly rounds?: readonly number[];
  readonly externalDecision?: { readonly kind: 'approval'; readonly id: string };
}

export interface PoReviewActivityService {
  register(reviewer: ReviewerRegistration): { dispose(): void };
  /** Reserve one automatic round. Findings missing from `fingerprints` count as handled. */
  beginRound(reviewerId: string, fingerprints: readonly string[]): Promise<ReviewRoundTicket>;
  delivered(roundId: string): Promise<void>;
  released(roundId: string): Promise<void>;
  /** For reviewers that own their decision (goal): open one escalation directly. Returns its id. */
  openEscalation(reviewerId: string, escalation: ReviewOpenEscalation): Promise<string>;
  /** Close a reviewer's escalations and round counts for these fingerprints, or all of them. */
  resolve(reviewerId: string, fingerprints?: readonly string[]): Promise<void>;
  view(): Promise<ReviewView>;
}

export const PO_REVIEW_ACTIVITY_CONTRACT = defineServiceContract<PoReviewActivityService>()('po/review-activity', {
  scope: 'session',
  description:
    'Register reviewers, count automatic review rounds per finding and ask the person once when the same findings survive.',
});

/** Narrow an unknown hub frame payload to a {@link ReviewView}. */
export function isReviewView(value: unknown): value is ReviewView {
  if (typeof value !== 'object' || value === null) return false;
  const view = value as Partial<ReviewView>;
  return (
    typeof view.sessionId === 'string' &&
    Array.isArray(view.reviewers) &&
    Array.isArray(view.escalations) &&
    Array.isArray(view.accepted) &&
    typeof view.totals === 'object' &&
    view.totals !== null &&
    typeof view.updatedAt === 'number'
  );
}
