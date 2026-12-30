import type { PoApprovalDescription, PoApprovalOperation } from './approvalPrompt';
import type { PoReviewDecisionRequest, ReviewBindingV1, ReviewReceiptStatus } from './reviewFreshness';
import { defineServiceContract } from './serverScope';

export {
  PO_APPROVAL_ARTIFACT_FOLDER_PATTERN,
  PO_APPROVAL_REPORT_MAX_BYTES,
  PO_APPROVAL_TEXT_LIMITS,
  PO_APPROVAL_VOICE_EVENT,
  parsePoApprovalPrompt,
  PoApprovalPromptSchema,
  PoApprovalReportSchema,
  type PoApprovalDescription,
  type PoApprovalFailureCode,
  type PoApprovalOperation,
  type PoApprovalPrompt,
} from './approvalPrompt';

export const PO_APPROVAL_SERVICE = 'po/approval';

/**
 * Declared on a direct tool, a portable tool, or a code-mode namespace member.
 * - `ask`: ask when interactive; run without asking for unattended sessions, subagents and background scripts.
 * - `human`: foreground main calls queue through the approval service regardless of session presence.
 *   Never run without a person's approval; unavailable to child/background calls or without the service.
 */
export interface PoApprovalDescribeContext {
  readonly arguments: readonly unknown[];
  /** Set by the gate in `applies`: true for a subagent or background call, which may never skip a person's approval. */
  readonly delegated?: boolean;
}

export interface PoHumanOrAskApprovalPolicy {
  readonly requirement: 'ask' | 'human';
  /**
   * Receives the call's input (a tool's parameters, a namespace member's first argument) and, as `context`, the
   * detached full argument list (`[parameters]` for a tool) that replay will use.
   */
  describe(input: unknown, context?: PoApprovalDescribeContext): PoApprovalDescription | Promise<PoApprovalDescription>;
  /**
   * Optional. Returns the detached argument list to save and replay in place of the call's own, so what the person
   * approves is exactly what runs (implicit defaults filled, a review marker added). A throw refuses the call.
   * Runs before `describe`, which then sees the resolved list. A tool's list is `[parameters]`; keep one entry.
   */
  resolve?(args: readonly unknown[]): readonly unknown[] | Promise<readonly unknown[]>;
  /** Only a host owner may decide the request. A teammate who can interact with the session cannot. */
  readonly ownerOnly?: true;
  /**
   * Approving from another device needs a fresh device check, such as Face ID or a passkey. Declining does not. Use it
   * with `ownerOnly` for a change that decides what assistants may do later without asking.
   */
  readonly verifyDevice?: true;
  /**
   * A pending request ends the agent's turn; Po resumes the session when the person decides, and automatic
   * wakes (idle compaction, goal continuation) hold off until the outcome is delivered. Direct tools only: a
   * code-mode member's request is still durable and resumes the session, but the `exec` turn keeps going.
   */
  readonly waitForDecision?: true;
  /** Durable revision id, independent of pending-request exclusion. */
  readonly correlationId?: string | ((input: unknown, resolvedArgs: readonly unknown[]) => string | undefined);
  /** Only one pending request per session and key. A function sees the detached replay arguments. */
  readonly conflictKey?: string | ((input: unknown, resolvedArgs: readonly unknown[]) => string | undefined);
  readonly conflictCode?: string;
  /**
   * Code-mode members only. Replay skips the active environment check, so a change of environment profile or
   * generation between the request and the decision does not cancel the approved call. Set it only on a member
   * that reads no environment variables or secrets and checks its own preconditions against the saved input.
   */
  readonly environmentIndependent?: true;
  /**
   * Optional admission check. `false` runs without asking; a throw refuses the call. Never called on approved replay.
   * `context.arguments` is the detached full argument list before any resolution. Existing checks can use the first
   * input alone.
   */
  readonly applies?: (input: unknown, context?: PoApprovalDescribeContext) => boolean | Promise<boolean>;
}

export type PoApprovalPolicy = PoHumanOrAskApprovalPolicy;
export interface PoApprovalRequest {
  readonly sessionId: string;
  /** The direct tool call, or the `exec` call a namespace member runs inside. */
  readonly toolCallId: string;
  readonly operation: PoApprovalOperation;
  readonly requirement: 'ask' | 'human';
  readonly description: PoApprovalDescription;
  /** The call's saved arguments, replayed by the operation kind's executor once approved. Never sent to clients. */
  readonly input: unknown;
  /** Code mode stores the full positional argument list; absent on legacy single-input receipts. */
  readonly argumentFormat?: 'positional';
  readonly environmentBinding?: { readonly profileId: string; readonly generation: number };
  readonly correlationId?: string;
  readonly conflictKey?: string;
  readonly conflictCode?: string;
}

export type PoApprovalDecision = 'approved' | 'denied' | 'cancelled';

export interface PoApprovalPinnedArtifact {
  readonly path: string;
  readonly label: string;
  readonly sha256: string;
  readonly snapshotPath: string;
  readonly sizeBytes: number;
  /** `report` for the approval's HTML report; omitted on legacy pins. */
  readonly role?: 'report' | 'evidence';
  /** `request` for files pinned with the request, `assistant` for evidence the assistant attached later. */
  readonly origin?: 'request' | 'assistant';
  /** Session-relative copy under the approval's `approvals/<name>` folder, once materialized. */
  readonly folderPath?: string;
}

export interface PoApprovalPrecondition {
  readonly kind: 'file-sha256' | 'target-version';
  readonly target: string;
  readonly expected: string;
}

export interface PoApprovedCall {
  readonly approvalId: string;
  readonly operation: PoApprovalOperation;
  /** The saved `PoApprovalRequest.input`. */
  readonly input: unknown;
  readonly argumentFormat?: 'positional';
  readonly environmentBinding?: PoApprovalRequest['environmentBinding'];
  /** Immutable content-addressed artifact snapshots pinned at submit/attachEvidence. */
  readonly pinnedSnapshots?: readonly PoApprovalPinnedArtifact[];
  /** Atomic target-version preconditions verified before/at effect time. */
  readonly preconditions?: readonly PoApprovalPrecondition[];
}

/** Runs an approved call; the resolved value or thrown error is reported to the agent. */
export type PoApprovalExecutor = (call: PoApprovedCall, signal: AbortSignal) => Promise<unknown>;

/** Canonical server-only grant input. Live deadlines are absolute epoch milliseconds. */
export type PoApprovalGrantEnvelope = {
  readonly formatVersion: 2;
  readonly grant: Omit<PoApprovalGrantKey, 'approvalId'>;
} & (
  | { readonly settlementOwner?: never; readonly liveFenceId?: never; readonly liveExpiresAt?: never }
  | {
      readonly settlementOwner: 'live-router';
      readonly liveFenceId: string;
      readonly liveExpiresAt: number;
    }
);

/** Undefined for ordinary grants, null for malformed or expired Live grants (never downgrade these). */
export function parseLiveGrantFields(input: unknown, operationName: string, now: number) {
  const raw = input as { settlementOwner?: unknown; liveFenceId?: unknown; liveExpiresAt?: unknown } | null;
  if (
    raw?.settlementOwner === undefined &&
    raw?.liveFenceId === undefined &&
    raw?.liveExpiresAt === undefined &&
    operationName !== 'live_desktop.high_impact_act' &&
    operationName !== 'live_desktop.high_impact_browse_act'
  )
    return undefined;
  if (
    raw?.settlementOwner !== 'live-router' ||
    typeof raw.liveFenceId !== 'string' ||
    !raw.liveFenceId.trim() ||
    typeof raw.liveExpiresAt !== 'number' ||
    !Number.isSafeInteger(raw.liveExpiresAt) ||
    raw.liveExpiresAt <= now ||
    raw.liveExpiresAt > now + 60_000
  )
    return null;
  return { settlementOwner: 'live-router', liveFenceId: raw.liveFenceId, liveExpiresAt: raw.liveExpiresAt } as const;
}

export interface PoApprovalGrantKey {
  readonly approvalId?: string;
  readonly sessionId: string;
  readonly owner: string;
  readonly operationName: string;
  readonly pin: string;
}

export interface PoApprovalGrantMintInput extends PoApprovalGrantKey {
  readonly approvalId: string;
  readonly operationKind: 'tool' | 'codemode' | 'grant';
  readonly caller?: 'main' | 'child';
  readonly expiresAt: number;
}

export type PoApprovalGrantDecisionStatus =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'cancelled'
  | 'failed'
  | 'minted'
  | 'spent'
  | 'uncertain'
  | 'expired'
  | 'lapsed';

export interface PoApprovalDecisionFilter {
  readonly operationKind?: PoApprovalOperation['kind'];
  readonly operationName?: string;
  readonly correlationId?: string;
  readonly conflictKey?: string;
  readonly approvalId?: string;
}
export interface PoApprovalDecisionStatus {
  readonly liveFenceId?: string;
  readonly liveExpiresAt?: number;
  readonly requirement: 'human' | 'ask';
  readonly deliveredAt?: number;
  readonly approvalId: string;
  readonly operation: PoApprovalOperation;
  readonly correlationId?: string;
  readonly conflictKey?: string;
  readonly state:
    | 'pending'
    | 'approved'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'denied'
    | 'withdrawn'
    | 'cancelled'
    | 'interrupted';
  readonly decidedAt?: number;
  readonly decidedBy?: string;
  readonly decidedChannel?: 'web' | 'phone' | 'voice';
  readonly contentDigest?: string;
}
/**
 * Session-scoped. `submit` records a pending request durably and returns at once; the person decides later,
 * and an approved request runs through the executor registered for its operation kind.
 */
export interface PoApprovalService {
  lookupReviewReceipt?(binding: ReviewBindingV1): Promise<ReviewReceiptStatus>;
  requestReviewDecision?(
    input: PoReviewDecisionRequest,
  ): Promise<{ readonly id: string; readonly deduplicated?: true }>;
  expireHookGrantsByApprovalIds?(approvalIds: readonly string[]): Promise<void>;
  markLiveSettlementDelivered?(approvalId: string): Promise<boolean>;
  withdraw?(approvalId: string): Promise<boolean>;
  onChanged?(listener: () => void): () => void;
  decisionStatus?(approvalId: string): Promise<PoApprovalDecisionStatus | undefined>;
  listDecisions?(filter?: PoApprovalDecisionFilter): Promise<readonly PoApprovalDecisionStatus[]>;
  readPinnedArtifact?(approvalId: string, pinIndex: number): Promise<Uint8Array | undefined>;
  submit(request: PoApprovalRequest): Promise<{ readonly id: string }>;
  registerExecutor(kind: PoApprovalOperation['kind'], run: PoApprovalExecutor): () => void;
  /** True while this session has a pending, approved, running or recently changed approval. */
  active?(): Promise<boolean>;
  /** True while a `waitForDecision` request of this session is undecided or its outcome is not yet delivered. */
  blocksAutomaticResume?(): Promise<boolean>;
  /** Derived status of a `kind === 'grant'` approval for this session. */
  grantDecisionStatus?(approvalId: string): Promise<PoApprovalGrantDecisionStatus | undefined>;
  /** Persists a single-use minted hook grant (15m TTL, restart-safe). */
  mintHookGrant?(grant: PoApprovalGrantMintInput): Promise<void>;
  /** Non-destructively checks whether each hook grant key is currently minted and unexpired. */
  checkHookGrants?(
    keys: readonly PoApprovalGrantKey[],
    options?: { readonly requireInteractiveOwner?: true },
  ): Promise<readonly boolean[]>;
  /** Atomically spends all hook grant keys in one batch, returning false if any is missing or expired. */
  commitHookGrants?(
    keys: readonly PoApprovalGrantKey[],
    options?: { readonly requireInteractiveOwner?: true },
  ): Promise<boolean>;
}

export const PO_APPROVAL_CONTRACT = defineServiceContract<PoApprovalService>()(PO_APPROVAL_SERVICE, {
  scope: 'session',
  description: 'Request durable human approval and register executors for approved operations in this session.',
});
