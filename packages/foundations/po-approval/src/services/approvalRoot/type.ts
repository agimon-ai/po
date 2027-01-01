import type {
  PoApprovalDecisionFilter,
  PoApprovalDecisionStatus,
  PoApprovalOperation,
  PoApprovalRequest,
} from '@agimon-ai/po-core/approval';
import type { HumanActor, PoDelegationAuthorityService, PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoReviewDecisionRequest, ReviewBindingV1, ReviewReceiptStatus } from '@agimon-ai/po-core/review';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { Effect } from 'effect';

import type { ApprovalRecord, ApprovalStore, HookGrantInput, HookGrantLookupKey } from '../approvalStore/type';

/** What a mounted session lends the root so approved calls run there and outcomes reach its agent. */
export interface ApprovalSessionBinding {
  canExecute?(record: ApprovalRecord): Promise<boolean>;
  /** True once an executor for this kind is registered; approved calls of other kinds wait. */
  ready(kind: PoApprovalOperation['kind']): boolean;
  /** Return the supplied token only if execution was held before any effect. */
  run(record: ApprovalRecord, signal: AbortSignal, held: symbol): Promise<unknown>;
  /** Tells the agent the outcome. Resolves once the message is admitted. */
  deliver(record: ApprovalRecord, text: string): Promise<void | 'held'>;
  /** Ends with the session, aborting a running call. */
  readonly signal: AbortSignal;
  /** Renders known reasons for people without modifying stored or agent-facing text. */
  displayText?(message: string): string;
}

export type ApprovalDecision = 'approve' | 'deny';
export type ApprovalOpenRecord = ApprovalRecord & {
  state: 'pending' | 'approved' | 'running' | 'interrupted';
  /** Derived from the host's session catalogue, never persisted or supplied by the client. */
  sessionGone?: true;
  /** The owning session's name and workspace folder, from the same catalogue, for Home. */
  sessionName?: string;
  workspaceName?: string;
  workspaceId?: string;
};

export interface LiveReviewRequest {
  approvalId: string;
  connectionId: string;
  channel: 'web' | 'phone';
  read(this: void, input: unknown): Record<string, unknown> | undefined;
}
export interface ApprovalDecideContext {
  readonly connectionId?: string;
  readonly signal?: AbortSignal;
  readonly liveReviewId?: string;
  /** A personal relay actor is authenticated but does not inherit host-only powers. */
  readonly scopedRelay?: boolean;
  /** Live sidecar authorization under the decision and delegation locks. */
  readonly recheck?: (sessionId: string) => Promise<boolean>;
  readonly hostOwner?: boolean;
  /** Set only by the route that checked it: this computer itself, or a device that just proved who holds it. */
  readonly deviceVerified?: boolean;
  /** Host-provided admission provenance, not part of the public actor. */
  readonly actor?: HumanActor & { readonly membershipIncarnation?: number };
  readonly channel?: 'web' | 'phone' | 'voice';
}

export interface ApprovalEscalateInput {
  readonly sessionId: string;
  readonly caller?: 'main' | 'child';
  readonly background?: boolean;
  readonly toolCallId?: string;
  readonly proposal: string;
  readonly target: string;
  readonly risk: string;
  readonly recommendation: string;
  /** What happens if this stays undecided; one bounded "Impact" row. */
  readonly impact?: string;
  /** Up to 5 things already tried, packed into one bounded "What was tried" row. */
  readonly tried?: readonly string[];
  readonly evidence?: {
    readonly note?: string;
    readonly details?: readonly { readonly label: string; readonly value: string }[];
    readonly artifacts?: readonly { readonly path: string; readonly label: string }[];
  };
  /** Optional self-contained HTML report pinned with the escalation. */
  readonly report?: { readonly path: string; readonly label: string };
  readonly taskId?: number;
  readonly dispatchKey?: string;
  readonly dormantSeatWorkspaceId?: string;
  readonly expiresAt?: number;
  readonly idempotencyKey?: string;
}

export interface ApprovalPinnedEvidenceResult {
  readonly label: string;
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly encoding: 'utf8' | 'base64';
  readonly content: string;
  readonly truncated: boolean;
}

export interface ApprovalRootOptions {
  invocation: typeof PoInvocation.Service;
  /** scope.follow can attach an existing session before PoInvocation admits calls. */
  enqueueAttach?: (drain: Effect.Effect<void>) => void;
  sha256Hex?: (bytes: Uint8Array) => Promise<string>;
  store: ApprovalStore;
  now?: () => number;
  sessions?: Pick<PoHubSessionService, 'isLive' | 'dormant' | 'revive' | 'scopes'>;
  setPendingCount?(sessionId: string, count: number, options?: { readonly durableDormancy?: boolean }): void;
  onError: (error: unknown) => void;
  /** Host-scoped single-nominee delegation authority service with registry lock and epoch checks. */
  delegationAuthority?: PoDelegationAuthorityService;
  /** Live interact authorization check for a verified human actor on a session. */
  canInteract?: (actor: HumanActor, sessionId: string) => boolean;
  /** Returns false when a member actor is no longer on the team. */
  isActorCurrent?: (actor: HumanActor) => boolean;
  /** Reads bytes of a session-relative artifact for immutable SHA-256 content-addressed pinning. */
  readSessionArtifact?: (sessionId: string, relativePath: string) => Promise<Uint8Array | undefined>;
  /** Directory under `<po home>/approval/snapshots` for content-addressed artifact snapshots. */
  snapshotDirectory?: string;
  fs?: FileSystem;
  fsContext?: Parameters<FileSystem['exists']>[1];
  /** Privacy-bounded structured telemetry sink. Never receives call arguments, proposal text, or paths. */
  onTelemetry?: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}

export type GrantDecisionStatus =
  | 'pending'
  | 'approved'
  | 'minted'
  | 'spent'
  | 'uncertain'
  | 'denied'
  | 'cancelled'
  | 'failed'
  | 'lapsed'
  | 'expired';

export interface ApprovalRoot {
  lookupReviewReceipt(sessionId: string, binding: ReviewBindingV1): Promise<ReviewReceiptStatus>;
  requestReviewDecision(
    sessionId: string,
    input: PoReviewDecisionRequest,
  ): Promise<{ readonly id: string; readonly deduplicated?: true }>;
  revokeReviewReceipt(sessionId: string, id: string, revision: number, context: ApprovalDecideContext): Promise<void>;
  reviewLive?(sessionId: string, request: LiveReviewRequest): Promise<Record<string, unknown> | undefined>;
  displayText?(sessionId: string, message: string): string;
  submit(request: PoApprovalRequest): Promise<{ readonly id: string }>;
  expireHookGrantsByApprovalIds?(sessionId: string, approvalIds: readonly string[]): Promise<void>;
  markLiveSettlementDelivered?(sessionId: string, approvalId: string): Promise<boolean>;
  listDecisions?(sessionId: string, filter?: PoApprovalDecisionFilter): Promise<readonly PoApprovalDecisionStatus[]>;
  /** Derived status for a `kind === 'grant'` approval without adding new stored ApprovalState values. */
  grantDecisionStatus?(sessionId: string, approvalId: string): Promise<GrantDecisionStatus | undefined>;
  /** Persists a single-use minted hook grant (15m TTL, restart-safe). */
  mintHookGrant?(grant: HookGrantInput): Promise<void>;
  /** Non-destructively checks whether each hook grant key is currently minted and unexpired. */
  checkHookGrants?(
    keys: readonly HookGrantLookupKey[],
    options?: { readonly requireInteractiveOwner?: true },
  ): Promise<readonly boolean[]>;
  /** Atomically spends all hook grant keys in one batch, returning false if any is missing or expired. */
  commitHookGrants?(
    keys: readonly HookGrantLookupKey[],
    options?: { readonly requireInteractiveOwner?: true },
  ): Promise<boolean>;
  /** Optional decision-only escalation by the single nominated highest-authority member. */
  escalate(input: ApprovalEscalateInput): Promise<{ readonly id: string; readonly deduplicated?: true }>;
  /** Dormant-safe immutable pinned evidence preview verified by session, approval, revision, and SHA-256. */
  readPinnedEvidence(
    sessionId: string,
    approvalId: string,
    revision: number,
    pinIndex: number,
    context?: ApprovalDecideContext,
    /** Reads HTML whole up to the report limit instead of the 64 KiB text preview. */
    full?: boolean,
  ): Promise<ApprovalPinnedEvidenceResult>;
  /** This session's own record, or undefined when it belongs elsewhere or is gone. */
  getRecordForSession?(sessionId: string, id: string): Promise<ApprovalRecord | undefined>;
  /** Verified immutable snapshot bytes of one pin of this session's own approval. */
  readPinBytes?(sessionId: string, approvalId: string, pinIndex: number): Promise<Uint8Array | undefined>;
  /** Records the approval's artifact folder without bumping its revision, then notifies listeners. */
  markArtifactFolder?(sessionId: string, id: string, folder: string): Promise<ApprovalRecord | undefined>;
  /** A mounted session attaches; its approved calls run and undelivered outcomes reach its agent. */
  attach(sessionId: string, binding: ApprovalSessionBinding): () => void;
  /** Runs what an attached session can run now, for example after an executor registers. */
  drain(sessionId: string): Promise<void>;
  /**
   * The person's answer. Refuses a stale revision or an already decided request. Optional `feedback` is allowed
   * on denial for all cards, and on both approve and deny for decision-only escalation cards.
   */
  decide(
    id: string,
    revision: number,
    decision: ApprovalDecision,
    feedback?: string,
    /** Trusted host context. An owner-only request is decided only with `hostOwner: true`. */
    context?: ApprovalDecideContext,
  ): Promise<ApprovalRecord>;
  /** The agent takes back its own pending request. */
  withdraw(sessionId: string, id: string): Promise<ApprovalRecord | undefined>;
  /**
   * The agent appends labelled evidence to its own pending request. Bumps the revision, so the person re-checks the
   * card and a decision on the older card is refused. Refuses invalid, over-limit, foreign and decided requests.
   */
  attachEvidence(sessionId: string, input: unknown): Promise<ApprovalRecord>;
  /** The person clears a pending or approved call only when its session is gone. */
  dismiss(id: string, revision?: number): Promise<ApprovalRecord>;
  /** Pending, approved, running and not-yet-reported uncertain outcomes, oldest first, for Activity. */
  open(sessionId?: string): Promise<ApprovalOpenRecord[]>;
  active(sessionId: string): Promise<boolean>;
  /** What a session is still owed, oldest first: undecided, approved and running calls, and undelivered outcomes. */
  unsettled(sessionId: string): Promise<ApprovalRecord[]>;
  /** True while the session owes an outcome for a request whose turn ended to wait, so idle wakes must hold off. */
  blocksAutomaticResume(sessionId: string): Promise<boolean>;
  /** Retries outcome delivery that failed earlier for this session; a no-op otherwise. */
  retryDeliveryIfNeeded(sessionId: string): Promise<void>;
  /**
   * Lets an attached session go only while everything it is owed is still undecided, so a workflow can release
   * it to wait. False, keeping the session attached, when there is nothing to wait for or a decision is in flight.
   */
  detachIfPending(sessionId: string): Promise<boolean>;
  /** A workflow gave up: withdraws undecided and cancels approved-not-run calls, quietly. Resolves how many. */
  abandon(sessionId: string): Promise<number>;
  /** Withdraws/cancels only the exact approval ids listed, leaving unrelated session approvals untouched. */
  abandonIds(ids: readonly string[]): Promise<number>;
  onChanged(listener: (sessionId: string) => void): () => void;
  /** Stops starting new work and waits for active per-session drain chains to settle before storage closes. */
  quiesce(): Promise<void>;
  dispose(): void;
}

export const APPROVAL_ROOT_CONTRACT = defineServiceContract<ApprovalRoot>()('po/approval-root', {
  scope: 'host',
  description: 'The machine-wide approval queue every session on this host submits to and reads from.',
});
/** The same contract under its earlier name, still imported by other packages. */
export const APPROVAL_ROOT_SERVICE = APPROVAL_ROOT_CONTRACT;
