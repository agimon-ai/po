/** The hook contract as TypeScript for agents without the source, checked against the source types in tests. */
export const PO_OPERATION_HOOK_DECLARATIONS = `import type { PoHeadlessExecutionContext as HookContext } from '@agimon-ai/po-core/headless';
import type { PoReviewFreshnessService, ReviewFreshnessOptions, ReviewFreshnessResult } from '@agimon-ai/po-core/review';

// In a routed hook, use defineHook from @agimon-ai/po-core/pluginAbi.
type BeforeHook = (event: PoOperationBeforeEvent, context: HookContext) => PoOperationBeforeResult | void | Promise<PoOperationBeforeResult | void>;
type AfterHook = (event: PoOperationAfterEvent, context: HookContext) => PoOperationAfterResult | void | Promise<PoOperationAfterResult | void>;

/** One intercepted call: a direct headless tool or a code-mode member such as \`browser.fill\`. */
interface PoOperationCall {
  readonly liveApproval?: {
    readonly liveFenceId: string;
    readonly firstDeadlineAt: number;
    readonly approvalScope: string;
    readonly receipt?: object;
  };
  readonly operation: { readonly kind: 'tool' | 'codemode'; readonly name: string };
  readonly callId: string;
  /** Outer direct tool invocation, used to propagate code-mode turn termination. */
  readonly parentCallId?: string;
  /** Bounded detached observation. Non-JSON values and limits are marked placeholders, never executable arguments. */
  readonly args: readonly unknown[];
  /** Validates explicitly replaced arguments before any effect. Throw to reject a patch. In-process only. */
  readonly validateArgs?: (args: readonly unknown[]) => void;
  readonly caller?: 'main' | 'child';
  readonly background?: boolean;
  readonly interaction?: 'interactive' | 'unattended';
  readonly approvedCall?: { readonly approvalId: string; readonly strictArgs?: boolean };
  readonly environmentBinding?: { readonly profileId: string; readonly generation: number };
  readonly facts?: Readonly<Record<string, string>>;
  readonly content?: { readonly text?: string; readonly inserted?: string; readonly structure?: string };
  /**
   * In-process only, never persisted: rereads the target and resolves false when it is no longer the one \`facts\`
   * describe. \`exact\`: the content it would produce must be unchanged too. For hooks that took time to decide.
   */
  readonly recheck?: (exact: boolean) => Promise<boolean>;
  /** In-process only: the rendered result once the call ran, for an \`operation_after\` review. */
  readonly capture?: () => Promise<PoOperationCapture | undefined>;
  /** In-process only: files saved for an approval card, such as screenshots of the target. */
  readonly evidence?: () => Promise<PoOperationEvidence>;
  /** Host-resolved effect of the called tool or member. Never supplied by namespace code. */
  readonly effect?: PoCodemodeEffect;
  /** Host-resolved output path arguments of the called tool or member. */
  readonly outputs?: readonly PoOutputDescriptor[];
}

interface PoOperationCapture {
  readonly facts: Readonly<Record<string, string>>;
  readonly content: {
    readonly text: string;
    readonly structure?: string;
    readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
  };
  /** Why part of the capture is missing, such as no screenshot. */
  readonly missing?: string;
}

interface PoOperationEvidence {
  readonly artifacts: readonly { readonly path: string; readonly label: string }[];
  /** Some evidence could not be saved. */
  readonly unavailable: boolean;
}

/**
 * A hook asks the person before the call runs. Approval mints one single-use grant for this hook, operation and
 * pin; the agent repeats the exact call, every hook runs again and the grant is spent.
 */
interface PoOperationApproval {
  readonly requirement: 'human' | 'ask';
  /** Canonical key of the exact target and content the person approves. */
  readonly pin: string;
  readonly describe: () => PoApprovalDescription | Promise<PoApprovalDescription>;
  /** Replaces the default pending message, for callers that parse a structured hold. */
  readonly heldMessage?: (approvalId: string) => string;
  /** In-process final-admission check run right before spending a minted grant. Return false to refuse without spending. */
  readonly verifyBeforeSpend?: () => boolean | Promise<boolean>;
}

interface PoOperationBeforeEvent extends PoOperationCall {
  readonly argsLossy: boolean;
  readonly review?: PoReviewService;
  readonly lint?: PoLintReviewService;
}

interface PoOperationBeforeResult {
  readonly args?: readonly unknown[];
  /** Locks arguments against later before-hooks; any subsequent argument patch blocks with \`operation/reviewed-args-changed\`. */
  readonly lockArgs?: true;
  readonly block?: { readonly reason: string; readonly code?: string; readonly terminate?: boolean };
  /** Stops this call and ends the caller's turn. */
  readonly terminate?: boolean;
  readonly approval?: PoOperationApproval;
  readonly notes?: readonly string[];
  /** Passed to this hook's own \`operation_after\` as \`beforeMeta\`. */
  readonly meta?: Readonly<Record<string, unknown>>;
}

type PoOperationOutcome = 'executed' | 'pending' | 'blocked' | 'failed';

interface PoOperationAfterEvent extends PoOperationCall {
  readonly outcome: PoOperationOutcome;
  readonly result?: unknown;
  readonly review?: PoReviewService;
  readonly lint?: PoLintReviewService;
  readonly beforeMeta?: Readonly<Record<string, unknown>>;
  /** Set only for the hook owner whose approval request transitioned this call to \`pending\`. */
  readonly pendingApproval?: { readonly approvalId: string; readonly pin: string };
}

/** Applied only when the outcome is \`executed\`. A block reports the call as failed after it already ran. */
interface PoOperationAfterResult {
  readonly block?: { readonly reason: string; readonly code?: string; readonly terminate?: boolean };
  readonly terminate?: boolean;
  readonly notes?: readonly string[];
  readonly result?: unknown;
}

interface PoApprovalDescription {
  /** The feature asking, in one or two words (\`Calendar\`, \`Browser\`). Shown as \`<source> · Awaiting approval\`. */
  readonly source?: string;
  readonly title: string;
  readonly summary: string;
  readonly details?: readonly { readonly label: string; readonly value: string }[];
  /** The exact text being approved, shown whole with its whitespace. Never clipped: oversize text is refused. */
  readonly content?: string;
  /** Files in the requesting session's artifacts, never absolute paths, URLs or file contents. */
  readonly artifacts?: readonly { readonly path: string; readonly label: string }[];
  /** Optional self-contained HTML report in session artifacts. */
  readonly report?: { readonly path: string; readonly label: string };
  /** Session artifact folder holding the report and evidence. */
  readonly artifactFolder?: string;
  /** When true, approval submission fails closed if artifact snapshots or complete previews cannot be pinned. */
  readonly evidenceRequired?: boolean;
  /** Internal: set only by the approval gate from \`PoApprovalPolicy.ownerOnly\`; a package's own value is dropped. */
  readonly ownerOnly?: true;
  /** Internal: set only by the approval gate from \`PoApprovalPolicy.verifyDevice\`; a package's own value is dropped. */
  readonly verifyDevice?: true;
  /** Internal: set only by the approval gate from \`PoApprovalPolicy.waitForDecision\`; a package's own value is dropped. */
  readonly waitForDecision?: true;
}

type LintReviewPhase = 'before' | 'after';
type LintReviewSeverity = 'error' | 'warn' | 'human';

/** An inline rule a caller sends with one request, evaluated alongside matching config rules. */
interface LintReviewRule {
  readonly id: string;
  /** \`human\`: the person decides when the reviewer flags the content. */
  readonly severity: LintReviewSeverity;
  /** \`block\`: an \`error\` rule fails closed when no model can review. */
  readonly unavailable?: 'block';
  /** Opt-in count (1..10) of consecutive rejections on an \`error\` rule before escalating the exact draft to a person. */
  readonly escalateAfter?: number;
  readonly prose: string;
  /** A model reference such as \`provider/id\`, tried before the configured models. */
  readonly model?: string;
}

interface LintReviewImage {
  readonly data: string;
  readonly mimeType: string;
}

interface LintReviewRequest {
  /** Caller-chosen subject that config rules match, such as \`email.send\`. */
  readonly subject: string;
  readonly phase: LintReviewPhase;
  /** Attributes config rules match on, such as \`origin\`, \`path\` or \`field.kind\`. */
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

interface LintReviewFinding {
  readonly ruleId: string;
  readonly severity: LintReviewSeverity;
  readonly message: string;
  readonly phase: LintReviewPhase;
  readonly escalateAfter?: number;
}

interface LintReviewResult {
  /** \`not-applicable\`: no rule matched. \`unavailable\`: rules matched but no model could review. */
  readonly status: 'not-applicable' | 'reviewed' | 'unavailable';
  /**
   * When \`unavailable\`, findings still carry each matched rule's own policy: a \`human\` finding for every human rule
   * and an \`error\` finding for every error rule set to \`unavailable: block\`.
   */
  readonly findings: readonly LintReviewFinding[];
  /** The model that answered. */
  readonly model?: string;
  readonly reason?: string;
  /** Rules for the rendered result match too: review again with phase \`after\` once the operation ran. */
  readonly rendered?: boolean;
  readonly policyRevision?: string;
  readonly policyReadable?: boolean;
}

interface LintPackageVerdict {
  readonly rulesHash: string;
  readonly sourceStamp: string;
  readonly files: number;
  readonly checkedAt: string;
}

interface PoLintReviewService {
  readonly sessionId: string;
  review(request: LintReviewRequest, signal: AbortSignal): Promise<LintReviewResult>;
  matchRules?(request: ReviewMatchRequest): Promise<ReviewMatchResult>;
}

type ReviewPhase = 'before' | 'after';
type ReviewSeverity = 'error' | 'warn' | 'human';
type ReviewPolicyStatus = 'none' | 'loaded' | 'stale-last-good' | 'unavailable';

interface ReviewRule {
  readonly id: string;
  readonly severity: ReviewSeverity;
  readonly unavailable?: 'block';
  readonly escalateAfter?: number;
  readonly prose: string;
  readonly model?: string;
}

interface ReviewImage {
  readonly data: string;
  readonly mimeType: string;
}

interface ReviewModelAttempt {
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

interface StoryReviewEvaluation {
  readonly ruleId: string;
  readonly frameId: string;
  readonly interactionState: string;
  readonly targetElementRef?: string;
  readonly stepId?: string;
  readonly outcome: 'pass' | 'fail' | 'not-evaluable';
  readonly note?: string;
}

interface ReviewRequest {
  readonly freshness?: ReviewFreshnessOptions;
  readonly models?: readonly string[];
  readonly pinModels?: boolean;
  /** The host model tier to fall back to after configured models. Default 'standard'. */
  readonly tier?: 'fast' | 'standard' | 'strong';
  readonly tools?: 'default' | 'none';
  readonly ruleScope?: 'all' | 'inline-only';
  readonly maxImages?: number;
  readonly maxOutputTokens?: number;
  readonly findingFormat?: 'standard' | 'story-annotated';
  readonly beforeAttempt?: (attempt: ReviewModelAttempt) => Promise<void>;
  readonly onAttemptLifecycle?: (attempt: ReviewModelAttempt) => Promise<void>;
  readonly strict?: boolean;
  readonly subject: string;
  readonly phase: ReviewPhase;
  readonly facts: Readonly<Record<string, string>>;
  readonly content: {
    readonly text: string;
    readonly inserted?: string;
    readonly structure?: string;
    readonly images?: readonly ReviewImage[];
  };
  readonly rules?: readonly ReviewRule[];
  readonly model?: string;
  readonly correlationId?: string;
}

interface ReviewMatchRequest {
  readonly subject: string;
  readonly phase: ReviewPhase;
  readonly facts: Readonly<Record<string, string>>;
  readonly rules?: readonly ReviewRule[];
}

interface ReviewMatchedRule {
  readonly id: string;
  readonly severity: ReviewSeverity;
  readonly phase: ReviewPhase;
  readonly unavailable?: 'block';
  readonly escalateAfter?: number;
  readonly prose: string;
  readonly model?: string;
  readonly source: 'config' | 'inline';
}

interface ReviewMatchResult {
  readonly disabledRuleIds?: readonly string[];
  readonly status: ReviewPolicyStatus;
  readonly policyReadable: boolean;
  readonly policyRevision: string;
  readonly rules: readonly ReviewMatchedRule[];
  readonly rendered: boolean;
  readonly warning?: string;
}

interface ReviewFinding {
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

interface ReviewGoalRevision {
  readonly id: string;
  readonly text: string;
  readonly startedAt: number;
}

interface ReviewResult {
  readonly freshness?: ReviewFreshnessResult;
  readonly attempts?: readonly ReviewModelAttempt[];
  readonly evaluations?: readonly StoryReviewEvaluation[];
  /** Reviewer certainty (integer 0..10) that completion or blocking is justified. */
  readonly certainty?: number;
  /** Original session tool calls inspected by the answering reviewer. */
  readonly references?: readonly string[];
  readonly status: 'not-applicable' | 'reviewed' | 'unavailable';
  readonly findings: readonly ReviewFinding[];
  readonly model?: string;
  readonly reason?: string;
  readonly rendered?: boolean;
  readonly policyRevision?: string;
  readonly policyReadable?: boolean;
  readonly correlationId?: string;
  /** The background prompt that ran: which layer supplied its editable text, and its revision. */
  readonly prompt?: { readonly id: string; readonly source: string; readonly revision: string };
}

interface PoReviewService {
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

/** What a tool or code-mode member may mutate outside its run. */
type PoCodemodeEffect = 'read' | 'session' | 'write';

interface PoOutputDescriptor {
  /** Object property name on args[0], or positional arg index. */
  readonly key: string | number;
  /** True when omitting this output arg means no write occurs (e.g. design.check reportPath). */
  readonly optional?: boolean;
  /** True when the session temp root directory itself is valid (e.g. fs.mkdir). */
  readonly allowRoot?: boolean;
  /** Path admission grammar; defaults to 'temp-path'. */
  readonly format?: 'temp-path' | 'temporary-canvas' | 'temporary-canvas-png';
}`;
