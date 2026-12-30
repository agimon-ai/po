import type { ReviewMatchRequest, ReviewMatchResult } from './review';
import { defineServiceContract } from './serverScope';

/**
 * Session service that reviews content or an operation against lint review rules, with model fallback.
 * Optional: callers soft-inject it and decide what happens when it is absent.
 */
export const PO_LINT_REVIEW_SERVICE = 'po/lint-review';

export type LintReviewPhase = 'before' | 'after';
export type LintReviewSeverity = 'error' | 'warn' | 'human';

/** An inline rule a caller sends with one request, evaluated alongside matching config rules. */
export interface LintReviewRule {
  readonly id: string;
  /** `human`: the person decides when the reviewer flags the content. */
  readonly severity: LintReviewSeverity;
  /** `block`: an `error` rule fails closed when no model can review. */
  readonly unavailable?: 'block';
  /** Opt-in count (1..10) of consecutive rejections on an `error` rule before escalating the exact draft to a person. */
  readonly escalateAfter?: number;
  readonly prose: string;
  /** A model reference such as `provider/id`, tried before the configured models. */
  readonly model?: string;
}

export interface LintReviewImage {
  readonly data: string;
  readonly mimeType: string;
}

export interface LintReviewRequest {
  /** Caller-chosen subject that config rules match, such as `email.send`. */
  readonly subject: string;
  readonly phase: LintReviewPhase;
  /** Attributes config rules match on, such as `origin`, `path` or `field.kind`. */
  readonly facts: Readonly<Record<string, string>>;
  readonly content: {
    /** The content as it lands. */
    readonly text: string;
    /** Only the part being added, when the operation appends. */
    readonly inserted?: string;
    /** A bounded outline of rendered structure, after the operation. */
    readonly structure?: string;
    readonly images?: readonly LintReviewImage[];
  };
  readonly rules?: readonly LintReviewRule[];
  /** A model reference tried before every other candidate. */
  readonly model?: string;
}

export interface LintReviewFinding {
  readonly ruleId: string;
  readonly severity: LintReviewSeverity;
  readonly message: string;
  readonly phase: LintReviewPhase;
  readonly escalateAfter?: number;
}

export interface LintReviewResult {
  /** `not-applicable`: no rule matched. `unavailable`: rules matched but no model could review. */
  readonly status: 'not-applicable' | 'reviewed' | 'unavailable';
  /**
   * When `unavailable`, findings still carry each matched rule's own policy: a `human` finding for every human rule
   * and an `error` finding for every error rule set to `unavailable: block`.
   */
  readonly findings: readonly LintReviewFinding[];
  /** The model that answered. */
  readonly model?: string;
  readonly reason?: string;
  /** Rules for the rendered result match too: review again with phase `after` once the operation ran. */
  readonly rendered?: boolean;
  readonly policyRevision?: string;
  readonly policyReadable?: boolean;
}

export interface LintPackageVerdict {
  readonly rulesHash: string;
  readonly sourceStamp: string;
  readonly files: number;
  readonly checkedAt: string;
}

export interface PoLintReviewService {
  readonly sessionId: string;
  review(request: LintReviewRequest, signal: AbortSignal): Promise<LintReviewResult>;
  matchRules?(request: ReviewMatchRequest): Promise<ReviewMatchResult>;
}

export const PO_LINT_REVIEW_CONTRACT = defineServiceContract<PoLintReviewService>()(PO_LINT_REVIEW_SERVICE, {
  scope: 'session',
  description: 'Request and observe lint reviews of the files a session changed.',
});
