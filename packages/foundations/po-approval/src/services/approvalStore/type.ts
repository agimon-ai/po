import type {
  PoApprovalDescription,
  PoApprovalOperation,
  PoApprovalPinnedArtifact,
  PoApprovalRequest,
} from '@agimon-ai/po-core/approval';
import type { ReviewBindingV1, ReviewReceiptStatus } from '@agimon-ai/po-core/review';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

/**
 * pending: waiting for the person. approved: decided, not run yet (the session may be dormant).
 * running: the executor started. Terminal: succeeded, failed, denied, withdrawn, cancelled, interrupted.
 */
export type ApprovalState =
  | 'pending'
  | 'approved'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'withdrawn'
  | 'cancelled'
  | 'interrupted';

export interface ApprovalRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly operation: PoApprovalOperation;
  readonly requirement: 'ask' | 'human';
  readonly description: PoApprovalDescription;
  /** The saved call arguments. Never leaves the server. */
  readonly input: unknown;
  readonly review?: { readonly binding: ReviewBindingV1; readonly ttlMs: number };
  /** Server-only replay format. Absent on legacy records whose input is one argument. */
  readonly argumentFormat?: 'positional';
  readonly environmentBinding?: PoApprovalRequest['environmentBinding'];
  readonly state: ApprovalState;
  /** Server-only key that excludes another pending approval in this session. */
  readonly correlationId?: string;
  readonly conflictKey?: string;
  /** Rises on every write; a decision names the revision it saw. */
  readonly revision: number;
  /** Why it failed, was refused, or is waiting; plain text for the agent and the card. */
  readonly reason?: string;
  readonly result?: unknown;
  /** The person's note on a denial, or on an escalation approve/deny decision. */
  readonly feedback?: string;
  readonly createdAt: number;
  readonly decidedAt?: number;
  readonly finishedAt?: number;
  /** Set once the outcome reached the agent; terminal records without it are delivered on the next attach. */
  readonly deliveredAt?: number;
  /** Canonical transport-authenticated decider identity (`host:owner` or `member:...`). */
  readonly decidedBy?: string;
  readonly decidedChannel?: 'web' | 'phone' | 'voice';
  /** SHA-256 digest of canonical action + pinned evidence bytes at submit/attachEvidence/escalate. */
  readonly contentDigest?: string;
  /** Immutable content-addressed artifact snapshots pinned at submit/attachEvidence/escalate. */
  readonly artifactPins?: readonly PoApprovalPinnedArtifact[];
  /** Optional idempotency key for deduplicating optional nominee escalations. */
  readonly idempotencyKey?: string;
  /** Optional nominee escalation binding captured under workspaces.json.lock. */
  readonly originWorkspaceId?: string;
  readonly coordinatorWorkspaceId?: string;
  readonly delegationAuthorityEpoch?: number;
  readonly coordinationRevision?: number;
  /** True when an ambiguous legacy row was quarantined during startup upgrade migration. */
  readonly quarantined?: true;
}

export type ApprovalInsertProvenance = Partial<
  Pick<
    ApprovalRecord,
    | 'review'
    | 'state'
    | 'decidedBy'
    | 'decidedChannel'
    | 'contentDigest'
    | 'artifactPins'
    | 'decidedAt'
    | 'idempotencyKey'
    | 'originWorkspaceId'
    | 'coordinatorWorkspaceId'
    | 'delegationAuthorityEpoch'
    | 'coordinationRevision'
  >
>;

export type ApprovalPatch = Partial<
  Pick<
    ApprovalRecord,
    | 'state'
    | 'description'
    | 'reason'
    | 'result'
    | 'feedback'
    | 'decidedAt'
    | 'finishedAt'
    | 'deliveredAt'
    | 'decidedBy'
    | 'decidedChannel'
    | 'contentDigest'
    | 'artifactPins'
    | 'quarantined'
  >
>;

export interface ApprovalStoreOptions {
  /** The `approval` namespace's connection in the shared Po database (`close()` is a no-op there). */
  database: ScopedPoDbNamespace;
  now?: () => number;
  id?: () => string;
}

export interface HookGrantLookupKey {
  readonly approvalId?: string;
  readonly sessionId: string;
  readonly owner: string;
  readonly operationName: string;
  readonly pin: string;
}

export interface HookGrantInput extends HookGrantLookupKey {
  readonly approvalId: string;
  readonly operationKind: 'tool' | 'codemode' | 'grant';
  readonly caller?: 'main' | 'child';
  readonly expiresAt: number;
}

export type HookGrantState = 'minted' | 'spent' | 'expired';

export interface ApprovalStore {
  lookupReviewReceipt(sessionId: string, binding: ReviewBindingV1, now: number): Promise<ReviewReceiptStatus>;
  revokeReviewReceipt(
    sessionId: string,
    id: string,
    revision: number,
    revokedBy: string,
    now: number,
  ): Promise<boolean>;
  settleReviewDecision(input: {
    record: ApprovalRecord;
    revision: number;
    decision: 'approve' | 'deny';
    decidedBy: string;
    channel: 'web' | 'phone';
    feedback?: string;
    now: number;
  }): Promise<ApprovalRecord | undefined>;
  insert(request: PoApprovalRequest, provenance?: ApprovalInsertProvenance): Promise<ApprovalRecord>;
  get(id: string): Promise<ApprovalRecord | undefined>;
  findByIdempotencyKey(sessionId: string, idempotencyKey: string): Promise<ApprovalRecord | undefined>;
  /** Finds the latest in-flight (`pending`, `approved`, `running`) row matching `(sessionId, idempotencyKey)`. */
  findInFlightByIdempotencyKey?(sessionId: string, idempotencyKey: string): Promise<ApprovalRecord | undefined>;
  /** Durable restart-safe hook grant operations (Step 9b, the `approval_hook_grants` table). */
  expireHookGrantsByApprovalIds?(sessionId: string, approvalIds: readonly string[]): Promise<void>;
  mintHookGrant?(grant: HookGrantInput): Promise<void>;
  checkHookGrants?(
    keys: readonly HookGrantLookupKey[],
    options?: { readonly requireInteractiveOwner?: true },
  ): Promise<readonly boolean[]>;
  commitHookGrants?(
    keys: readonly HookGrantLookupKey[],
    options?: { readonly requireInteractiveOwner?: true },
  ): Promise<boolean>;
  hookGrantStatus?(approvalId: string): Promise<HookGrantState | undefined>;
  /** Oldest first. */
  list(filter?: {
    correlationId?: string;
    sessionId?: string;
    states?: readonly ApprovalState[];
  }): Promise<ApprovalRecord[]>;
  /**
   * Applies `patch` only while the record is in one of `from` (and at `revision` when given).
   * Resolves undefined when it was not, so a stale or duplicate write changes nothing.
   */
  update(
    id: string,
    from: readonly ApprovalState[],
    patch: ApprovalPatch,
    revision?: number,
  ): Promise<ApprovalRecord | undefined>;
  /** Sets only `description.artifactFolder`, keeping `revision` and `contentDigest`; undefined when the id is unknown. */
  setArtifactFolder?(id: string, folder: string): Promise<ApprovalRecord | undefined>;
  close(): Promise<void>;
}
