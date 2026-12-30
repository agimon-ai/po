import type { PoReviewFreshnessService, ReviewFreshnessOptions, ReviewFreshnessResult } from './reviewFreshness';
import { defineServiceContract } from './serverScope';

/**
 * Session service that reviews content or an operation against human-language review rules, with model fallback.
 * Optional: callers soft-inject it and decide what happens when it is absent.
 */
export const PO_REVIEW_SERVICE = 'po/review';

export type ReviewPhase = 'before' | 'after';
export type ReviewSeverity = 'error' | 'warn' | 'human';
export type ReviewPolicyStatus = 'none' | 'loaded' | 'stale-last-good' | 'unavailable';

/** An inline rule a caller sends with one request, evaluated alongside matching config rules. */
export interface ReviewRule {
  readonly id: string;
  /** `human`: the person decides when the reviewer flags the content. */
  readonly severity: ReviewSeverity;
  /** `block`: an `error` rule fails closed when no model can review. */
  readonly unavailable?: 'block';
  /** Opt-in count (1..10) of consecutive rejections on an `error` rule before escalating the exact draft to a person. */
  readonly escalateAfter?: number;
  readonly prose: string;
  /** A model reference such as `provider/id`, tried before the configured models. */
  readonly model?: string;
}

export interface ReviewImage {
  readonly data: string;
  readonly mimeType: string;
}

export interface ReviewModelAttempt {
  readonly model: string;
  readonly turn: number;
  readonly state:
    | 'unsent'
    | 'dispatched'
    | 'completed'
    | 'failed-retryable'
    | 'failed-terminal'
    | 'aborted'
    | 'uncertain';
  readonly reason?: string;
}
export interface StoryReviewEvaluation {
  readonly ruleId: string;
  readonly frameId: string;
  readonly interactionState: string;
  readonly targetElementRef?: string;
  readonly stepId?: string;
  readonly outcome: 'pass' | 'fail' | 'not-evaluable';
  readonly note?: string;
}
export interface ReviewRequest {
  readonly freshness?: ReviewFreshnessOptions;
  readonly models?: readonly string[];
  readonly pinModels?: boolean;
  /** The host model tier to fall back to after configured models. Default `standard`. */
  readonly tier?: 'fast' | 'standard' | 'strong';
  readonly tools?: 'default' | 'none';
  readonly ruleScope?: 'all' | 'inline-only';
  readonly maxImages?: number;
  readonly maxOutputTokens?: number;
  readonly findingFormat?: 'standard' | 'story-annotated';
  readonly beforeAttempt?: (attempt: ReviewModelAttempt) => Promise<void>;
  readonly onAttemptLifecycle?: (attempt: ReviewModelAttempt) => Promise<void>;
  /** Return unavailable instead of filtering malformed or unknown model findings. */
  readonly strict?: boolean;
  /** Caller-chosen subject that config rules match, such as `email.send`. */
  readonly subject: string;
  readonly phase: ReviewPhase;
  /** Attributes config rules match on, such as `origin`, `path` or `field.kind`. */
  readonly facts: Readonly<Record<string, string>>;
  readonly content: {
    /** The content as it lands. */
    readonly text: string;
    /** Only the part being added, when the operation appends. */
    readonly inserted?: string;
    /** A bounded outline of rendered structure, after the operation. */
    readonly structure?: string;
    readonly images?: readonly ReviewImage[];
  };
  readonly rules?: readonly ReviewRule[];
  /** A model reference tried before every other candidate. */
  readonly model?: string;
  /** Opaque correlation ID propagated to auxiliary usage and telemetry. */
  readonly correlationId?: string;
}

export interface ReviewMatchRequest {
  readonly subject: string;
  readonly phase: ReviewPhase;
  readonly facts: Readonly<Record<string, string>>;
  readonly rules?: readonly ReviewRule[];
}

export interface ReviewMatchedRule {
  readonly id: string;
  readonly severity: ReviewSeverity;
  readonly phase: ReviewPhase;
  readonly unavailable?: 'block';
  readonly escalateAfter?: number;
  readonly prose: string;
  readonly model?: string;
  readonly source: 'config' | 'inline';
}

export interface ReviewMatchResult {
  /** Explicit off overrides, so compatibility criteria cannot re-enable them. */
  readonly disabledRuleIds?: readonly string[];
  readonly status: ReviewPolicyStatus;
  /** False for `stale-last-good` and `unavailable`: inspection is allowed with warning, effect authorization is blocked. */
  readonly policyReadable: boolean;
  readonly policyRevision: string;
  readonly rules: readonly ReviewMatchedRule[];
  /** True when `after`-phase rules also match this subject and facts. */
  readonly rendered: boolean;
  readonly warning?: string;
}

export interface ReviewFinding {
  readonly frameId?: string;
  readonly category?: 'visual' | 'micro-interaction' | 'accessibility' | 'subsystem-brand';
  readonly elementRef?: string;
  readonly selector?: string;
  readonly part?: string;
  readonly guidelineRef?: string;
  readonly bbox?: readonly [number, number, number, number];
  readonly observed?: string;
  readonly expected?: string;
  readonly fixHint?: string;
  readonly ruleId: string;
  readonly severity: ReviewSeverity;
  readonly message: string;
  readonly phase: ReviewPhase;
  readonly escalateAfter?: number;
}

export interface ReviewGoalRevision {
  readonly id: string;
  readonly text: string;
  readonly startedAt: number;
}

export interface ReviewResult {
  readonly freshness?: ReviewFreshnessResult;
  readonly attempts?: readonly ReviewModelAttempt[];
  readonly evaluations?: readonly StoryReviewEvaluation[];
  /** Reviewer score (integer 0..10) that a goal completion, block or resume is justified. */
  readonly certainty?: number;
  /** Original session tool calls inspected by the answering reviewer. */
  readonly references?: readonly string[];
  /** `not-applicable`: no rule matched. `unavailable`: rules matched but no model could review. */
  readonly status: 'not-applicable' | 'reviewed' | 'unavailable';
  /**
   * When `unavailable`, findings still carry each matched rule's own policy: a `human` finding for every human rule
   * and an `error` finding for every error rule set to `unavailable: block`.
   */
  readonly findings: readonly ReviewFinding[];
  /** The model that answered. */
  readonly model?: string;
  readonly reason?: string;
  /** Rules for the rendered result match too: review again with phase `after` once the operation ran. */
  readonly rendered?: boolean;
  readonly policyRevision?: string;
  readonly policyReadable?: boolean;
  readonly correlationId?: string;
  /** The background prompt that ran: which layer supplied its editable text, and its revision. */
  readonly prompt?: { readonly id: string; readonly source: string; readonly revision: string };
}

export interface PoReviewService {
  readonly freshness?: PoReviewFreshnessService;
  readonly sessionId: string;
  /** Trusted server capability only. pinModel restricts Goal review to request.model without fallback. */
  reviewGoal?(
    request: ReviewRequest & { readonly pinModel?: boolean },
    goal: ReviewGoalRevision,
    signal: AbortSignal,
  ): Promise<ReviewResult>;
  review(
    request: ReviewRequest,
    signal: AbortSignal,
    authorization?: {
      readonly provider: string;
      readonly model: string;
      readonly billingSource: string;
      readonly resolveBillingSource: (provider: string, model: string) => string | undefined;
    },
  ): Promise<ReviewResult>;
  matchRules(request: ReviewMatchRequest): Promise<ReviewMatchResult>;
}

export const PO_REVIEW_CONTRACT = defineServiceContract<PoReviewService>()(PO_REVIEW_SERVICE, {
  scope: 'session',
  description: 'Review content or an operation against human-language review rules and inspect matching criteria.',
});

export function redactGoalEvidence(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gu, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/giu, '[redacted]')
    .replace(
      /((?:token|password|passwd|secret|authorization|cookie|api[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/giu,
      '$1[redacted]',
    )
    .replace(/(--(?:token|password|secret|api[_-]?key)\s+)(?:"[^"\n]*"|'[^'\n]*'|\S+)/giu, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/]+@/giu, '$1[redacted]@')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w-]+/gu, '[redacted]');
}
