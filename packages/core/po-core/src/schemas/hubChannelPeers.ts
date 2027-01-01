import type { PoHubSessionSelection, PoSessionAssistant, PoSessionWorkflowStep } from './hubChannelSelection';
import type { PoSessionStarter } from './packageApi';
import { defineServiceContract } from './serverScope';
import type { PoWorkflowContextService } from './workflow';

/** Facts a host supplies to its injected communication policy, never an agent-supplied identity. */
export interface PoSessionCommunicationSubject {
  readonly id: string;
  readonly workspaceId?: string;
  readonly parentSessionId?: string;
  readonly sessionProvenance?: string;
  readonly groups?: readonly string[];
}

/**
 * Owner-approved repository coordination, host-owned and never repository-authored: the member workspace reports to
 * the coordinator of `workspaceId`. `suspended` withdraws the edge, after a declaration drifted from what the owner
 * approved, without handing the member back to Home.
 */
export interface PoWorkspaceReportsTo {
  readonly workspaceId: string;
  readonly suspended?: true;
}

export interface PoSessionCommunicationPolicyInput {
  readonly source: PoSessionCommunicationSubject;
  readonly target: PoSessionCommunicationSubject;
  readonly sessions: readonly PoSessionCommunicationSubject[];
  readonly dormantSessions: readonly PoHubDormantSession[];
  readonly workspaces: readonly {
    readonly id: string;
    readonly kind?: 'session';
    readonly available?: boolean;
    readonly sandbox?: string;
    /** Absent on hosts without repository coordination, which keep the implicit hierarchy. */
    readonly reportsTo?: PoWorkspaceReportsTo;
  }[];
  readonly filesOverlap: boolean;
  /** Current direct reporting relationship of two trusted position holders. Messaging only. */
  readonly positionRole?: 'manager' | 'report';
  /** The person named one session to the other with `@session:` in a message they sent. */
  readonly mentioned?: boolean;
  /** A host package placed one session for the other as its owner (`startedByOf`). Messaging only. */
  readonly launched?: boolean;
}

export type PoSessionCommunicationPolicy = (input: PoSessionCommunicationPolicyInput) => boolean;

/**
 * True when `input.target` coordinates `input.source` in the session hierarchy. Only hierarchy counts:
 * a shared group, a mention or shared files let sessions talk, never make one coordinate another.
 */
export type PoSessionCoordinationPolicy = (input: PoSessionCommunicationPolicyInput) => boolean;

/** What a package asks the host to find for an event's creator. Identity never rides in the answer. */
export interface PoHubCreatorQuery {
  readonly workspaceId: string;
  /** The recorded creator, or for a legacy event its owning session. */
  readonly creatorSessionId?: string;
  /** The profile the creator applied, used only when the creator is gone. */
  readonly profile?: string;
  /** A host-authored, creator-session-specific fingerprint of the person who started the creator. */
  readonly personKey?: string;
}

/** A same-workspace session the host trusts as the creator, or its stand-in with the same profile and person. */
export interface PoHubCreatorResolution {
  readonly sessionId: string;
  readonly live: boolean;
  readonly match: 'creator' | 'profile';
}

/** A stopped session that keeps its record and can be revived. */
export interface PoHubDormantSession {
  /** Host-persisted trusted assistant marker, rechecked against the live session after revival. */
  readonly bot?: PoSessionAssistant; // po-assistant-terminology: ignore - persisted session field
  readonly sessionId: string;
  readonly name: string;
  /** An assistant's name and position, for cards that say who is asking. Absent for an ordinary session. */
  readonly assistantLabel?: string;
  readonly workspaceId: string;
  readonly sessionProvenance?: string;
  /** The session that started it; a workflow step session's run resumes there, never in the step session. */
  readonly parentSessionId?: string;
  /** Owner-persisted group memberships of this dormant session. */
  readonly groups?: readonly string[];
}

/** A session the person removed whose files the host still keeps until its purge. */
export interface PoHubRemovedSession {
  readonly sessionId: string;
  readonly name: string;
  /** ISO time of the removal. */
  readonly removedAt: string;
}

/** Scopes a durable starter comparison to one creator session without saving the starter itself. */
export async function poHubCreatorPersonKey(creatorSessionId: string, starter: PoSessionStarter): Promise<string> {
  const data = new TextEncoder().encode(
    JSON.stringify([creatorSessionId, starter.issuer, starter.subject, starter.org ?? null]),
  );
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface PoHubSessionCreateRequest {
  /** Global mount only: pins a new top-level session to an admitted workspace. The host validates cwd membership. */
  readonly workspaceId?: string;
  readonly cwd: string;
  readonly name: string;
  readonly parentSessionId?: string;
  /** Host mount only: a fresh child is refused if its parent does not exist in this workspace. */
  readonly requiredParentWorkspaceId?: string;
  readonly sessionProvenance?: string;
  /** The run and job a workflow step session works on; shown in session lists. */
  readonly workflowStep?: PoSessionWorkflowStep;
  /** Trusted server-side spawner only, never accepted from public HTTP or tool input. */
  readonly interaction?: 'interactive' | 'unattended';
  /**
   * Host create paths only: the verified caller of a top-level create. The hub drops it from package
   * requests, and a child always takes its parent's instead.
   */
  readonly startedBy?: PoSessionStarter;
  /**
   * Host packages placing a top-level session in a workspace: the id of a session in that workspace whose recorded
   * starter the new session takes, and which may then message it. The host looks the owner up, so a package never
   * supplies an identity.
   */
  readonly startedByOf?: string;
  readonly signal?: AbortSignal;
  /** Host-issued reservation, not a caller-chosen target session id. */
  readonly reservationId?: string;
  /** Pinned axes stay put when the workspace defaults change between turns. */
  readonly selection?: PoHubSessionSelection;
  /** Opaque short-lived grant authorizing a package caller to launch a foreign profile. */
  readonly profileGrant?: string;
  /** Pi model selector, `provider/id`, validated like `--model`. */
  readonly model?: string;
  /** Pi thinking level, validated like `--thinking`. */
  readonly thinking?: string;
  /** Text appended to the session's system prompt, like `--append-system-prompt`. */
  readonly appendSystemPrompt?: string;
  /** Variables layered over the host environment for the new session and the tools it runs. */
  readonly environment?: Readonly<Record<string, string>>;
  /** The only tools the new session's agent may see or call, like a Team agent's `tools:` list. */
  readonly tools?: readonly string[];
  /** Trusted in-process step bootstrap only. Never accepted from a remote request or persisted. */
  readonly workflowContext?: PoWorkflowContextService;
  /**
   * Trusted in-process step bootstrap only, with `workflowContext`: reopens this dormant workflow step
   * session, a child of `parentSessionId`, under its own id with the fresh context, environment, tools
   * and appended prompt. Refused when it is live, not a recorded step child of the parent, or in
   * another folder. A host that cannot reopen returns a new session instead, so compare the returned id.
   */
  readonly reopenSessionId?: string;
  /** Trusted in-process callers only: packages the new session cannot work without. Creation fails when one is not installed. */
  readonly requiredPackages?: readonly string[];
  /** Trusted workflow requirement. Never grants either tool. */
  readonly requireCodeMode?: boolean;
}

export interface PoHubSessionPromptOptions {
  readonly signal?: AbortSignal;
  /** Refuses the prompt unless the target is a direct child of this session. */
  readonly parentSessionId?: string;
}

/** A prompt the session admitted. `settled` resolves once the agent settles and rejects on a harness fault. */
export interface PoHubSessionPromptReceipt {
  readonly settled: Promise<void>;
  /** The text was a slash command the session ran instead of prompting its model. */
  readonly handledCommand?: boolean;
}

/** Host-bound inter-session events. The source identity is attached by the hub, never by payload data. */
export interface PoSessionCommunicationEndpoint {
  readonly sessionId: string;
  /** Current human-readable session name, read live so renames are reflected. */
  readonly sessionName?: string;
  /** An assistant's name and position, read live. Absent for an ordinary session. */
  readonly assistantLabel?: string;
  /** This session's own group names, read live so group edits are reflected. */
  readonly groups?: readonly string[];
  publish(targetSessionId: string, type: string, payload: unknown): boolean;
  subscribe(type: string, listener: (sourceSessionId: string, payload: unknown) => void): () => void;
  onPeerReady(listener: (peerSessionId: string) => void): () => void;
  /** Run recovery only once the hub can check this endpoint's own identity and relationships. */
  onRegistered?(listener: () => void): () => void;
  /** Describes an authorized live peer or a local peer with a durable inbox. */
  describePeer?(peerSessionId: string): PoSessionPeerDescription | undefined;
  /** Ready endpoints and authorized dormant contacts. Listing never revives a session. */
  listPeers?(): readonly PoSessionPeerDescription[];
  /** Assistant directory identities only. Never a grant to publish, read history or control a session. */
  listLocalContacts?(): readonly { sessionId: string; name: string; state?: 'dormant' }[];
  /** Check both endpoints of an already approved local delivery, including a reply to an ordinary sender. */
  localContactState?(id: string): 'live' | 'dormant' | undefined;
  /** Stopped local sessions sharing at least one owner-persisted group with this session (non-routable diagnostics). */
  listStoppedGroupPeers?(): readonly {
    readonly sessionId: string;
    readonly name: string;
    readonly sharedGroups: readonly string[];
  }[];
  /**
   * Detached graph of this session and the peers `listPeers` returns, with their profiles' allowlisted peer
   * capabilities. Read-only discovery: delivery reauthorizes on its own, so an entry is never an access grant.
   */
  readPeerGraph?(): PoSessionPeerGraph;
  /** Publish or clear this session's applied profile only. The host scopes the outbound profile ID. */
  setPeerProfile?(
    profile: PoSessionPeerProfile | undefined,
    options?: { persistClear?: boolean },
  ): void | Promise<void>;
  close(): void;
}

/** Member-set busy flag and short activity line, expiring lazily at `expiresAt`. */
export interface PoSessionMemberStatus {
  readonly text?: string;
  readonly busy?: true;
  readonly expiresAt: string;
}

/** How a session sees a peer it may message, so an agent can address it by the name a person uses. */
export interface PoSessionPeerDescription {
  readonly sessionId: string;
  /** A saved local contact, not a live endpoint. Only durable delivery can reach it. */
  readonly state?: 'dormant';
  readonly name: string;
  readonly profile?: string;
  /** Same-workspace trusted assistant and its actual local coordinator, never fallback supervision. */
  readonly memberRole?: 'manager' | 'report';
  /** A direct position contact. Unlike a workspace coordinator, this grants no logbook or history access. */
  readonly positionRole?: 'manager' | 'report';
  /** Groups both sessions belong to; empty when related through parentage or file overlap. */
  readonly sharedGroups: readonly string[];
  /** True when this local pair currently communicates solely via shared groups (no non-group route). */
  readonly groupOnly?: true;
  /** The peer coordinates you, so your logbook entries go to it. Absent for remote peers. */
  readonly coordinator?: true;
  /** You coordinate the peer, so its logbook entries come to you. Absent for remote peers. */
  readonly coordinated?: true;
  /** The peer's short self-reported summary; absent when it has none. */
  readonly summary?: string;
  /** The peer's member-set status; absent when unset or expired. */
  readonly status?: PoSessionMemberStatus;
  /** Live turn phase of a local peer; absent for remote peers. */
  readonly phase?: 'idle' | 'turn' | 'compaction' | 'retry';
  /** The local peer waits on its person for an answer. */
  readonly awaitingInput?: boolean;
  /** ISO 8601 time the local peer last settled, for ordering only; absent when it never settled. */
  readonly lastSettledAt?: string;
}

/** One capability a profile offers peers, named exactly as `inspectCapabilities` names it. Grants nothing. */
export interface PoPeerCapabilityReference {
  readonly kind: 'skill' | 'tool';
  readonly source: string;
  readonly name: string;
}

/** Authoritative source identity of an applied profile, distinguishing personal, repo, and plugin origins. */
export interface PoAppliedProfileIdentity {
  readonly name: string;
  readonly origin: 'personal' | 'repository' | 'plugin';
  readonly sourceId: string;
  /** Repository root for repository-defined profiles; absent for personal or global plugin profiles. */
  readonly sourceRoot?: string;
  /** Unambiguous integration binding key (`null` for unintegrated profiles; absent on unproven legacy records). */
  readonly bindingKey?: string | null;
  /** 64-char lowercase hex SHA-256 digest of the declaring catalog file for personal profiles; never raw home paths. */
  readonly catalogDigest?: string;
}

export interface PoSessionPeerProfile {
  readonly catalogKey: string;
  readonly label: string;
  readonly identity?: PoAppliedProfileIdentity;
  readonly capabilities: readonly PoPeerCapabilityReference[];
}

/** The caller or one peer it may message right now, as `readPeerGraph` reports it. */
export interface PoSessionPeerGraphEntry {
  readonly sessionId: string;
  readonly state?: 'dormant';
  readonly name: string;
  /** The calling session itself. */
  readonly self?: true;
  /** Calling session's own normalized group names (present on `self` when non-empty). */
  readonly groups?: readonly string[];
  /** Groups shared between the caller and this live peer (present on peers when non-empty). */
  readonly sharedGroups?: readonly string[];
  /** Live turn phase of a local peer. */
  readonly phase?: 'idle' | 'turn' | 'compaction' | 'retry';
  /** The local session waits on its person for an answer. */
  readonly awaitingInput?: boolean;
  /** The local session's member-set status; absent when unset or expired. */
  readonly status?: PoSessionMemberStatus;
  /** Host-confirmed durable trusted assistant marker; absent for ordinary sessions. */
  readonly trustedAssistant?: boolean;
  /** The peer coordinates the caller. */
  readonly coordinator?: true;
  /** The caller coordinates the peer. */
  readonly coordinated?: true;
  /** The applied profile: `id` is opaque and scoped to the workspace, so same-named profiles never merge. */
  readonly profile?: { readonly id: string; readonly label: string };
  /**
   * `configured`: declared on the applied profile. `applied`: those the session has active and discoverable now;
   * absent while its inventory is unready or switching, never stale.
   */
  readonly capabilities: {
    readonly configured: readonly PoPeerCapabilityReference[];
    readonly applied?: readonly PoPeerCapabilityReference[];
  };
}

export type PoOrgChartReportingStatus =
  | 'approved'
  | 'suspended'
  | 'implicit-home'
  | 'sandboxed'
  | 'unavailable'
  | 'redacted';

export type PoOrgChartSeatState = 'live' | 'dormant' | 'unassigned' | 'redacted';

export type PoOrgChartDecisionBoundaryAuthor =
  | { readonly kind: 'owner' }
  | { readonly kind: 'member'; readonly sessionId?: string };

/** Caller-scoped, visibility-redacted workspace node in the org chart peer projection. */
export interface PoOrgChartWorkspaceNode {
  readonly workspaceId: string;
  readonly name?: string;
  /** Attributed peer guidance prose, returned ONLY as structured Brain data (never injected into privileged prompts). */
  readonly decisionBoundary?: string;
  readonly decisionBoundaryRevision: number;
  readonly decisionBoundaryAuthor?: PoOrgChartDecisionBoundaryAuthor;
  /** Workspace-level reporting edge from approved repository coordination (topology). */
  readonly reportsToWorkspaceId?: string;
  readonly reportingStatus: PoOrgChartReportingStatus;
  readonly seatState: PoOrgChartSeatState;
  readonly incumbentSessionId?: string;
  readonly incumbentSessionName?: string;
  readonly isDelegationAuthorityNominee: boolean;
  readonly nomineeStatus?: 'active' | 'unavailable' | 'suspended';
}

/** Caller's effective direct supervisor resolved via `supervisorWorkspace()` (local coordinator first, else reportsTo). */
export interface PoOrgChartEffectiveSupervisor {
  readonly kind: 'local-coordinator' | 'upstream-coordinator' | 'home' | 'suspended' | 'unavailable' | 'none';
  readonly workspaceId?: string;
  readonly workspaceName?: string;
  readonly seatState: PoOrgChartSeatState;
  readonly incumbentSessionId?: string;
  readonly incumbentSessionName?: string;
}

export function isOrgChartId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

/** Caller-filtered, redacted org-chart projection exposed through `readPeerGraph` and `PO_ORG_CHART_PROJECTION_SERVICE`. */
export interface PoOrgChartPeerProjection {
  readonly selfWorkspaceId?: string;
  readonly selfPositionAssigned?: boolean;
  readonly selfPositionId?: string;
  readonly selfPositionRole?: 'lead' | 'member';
  readonly selfDirectReportCount?: number;
  readonly selfActiveObjectiveCount?: number;
  readonly selfActiveBlockerCount?: number;
  readonly selfIsCoordinator: boolean;
  readonly selfHasDecisionBoundary: boolean;
  readonly selfDecisionBoundaryRevision: number;
  readonly selfIsDelegationAuthorityNominee: boolean;
  readonly effectiveSupervisor: PoOrgChartEffectiveSupervisor;
  readonly chartCoordinatorWorkspaceId?: string;
  readonly delegationAuthorityWorkspaceId?: string;
  readonly delegationAuthorityStatus?: 'none' | 'active' | 'unavailable' | 'suspended';
  readonly workspaces: readonly PoOrgChartWorkspaceNode[];
}

export const PO_ORG_CHART_PROJECTION_SERVICE = 'po/org-chart-projection';

/** Host-scoped org-chart projection injected as a contract so po-core and po-help never import po-session. */
export interface PoOrgChartProjectionService {
  projectForPeerGraph(sourceSessionId: string): PoOrgChartPeerProjection;
  /** Every workspace and its current reporting line, unredacted. Host code only: never return it to a session. */
  workspaceStructure?(): readonly PoOrgChartWorkspaceStructure[];
}

/** The workspace structure that applies where a position has no explicit reporting line. */
export interface PoOrgChartWorkspaceStructure {
  readonly id: string;
  readonly name?: string;
  readonly home: boolean;
  readonly available: boolean;
  readonly reportsTo?: { readonly workspaceId: string; readonly suspended: boolean };
  /** The live or dormant workspace coordinator. */
  readonly coordinatorSessionId?: string;
}

export const PO_ORG_CHART_PROJECTION_CONTRACT = defineServiceContract<PoOrgChartProjectionService>()(
  PO_ORG_CHART_PROJECTION_SERVICE,
  {
    scope: 'host',
    description:
      'Project caller-scoped org chart workspaces, decision boundaries, effective supervisor, and nominee status.',
  },
);

/** Durable binding captured on optional nominee escalation cards and re-verified at decision commit and startup. */
export interface PoDelegationAuthorityBinding {
  readonly originWorkspaceId: string;
  readonly originIncumbentSessionId: string;
  readonly coordinatorWorkspaceId: string;
  readonly delegationAuthorityEpoch: number;
  readonly coordinationRevision: number;
}

export type PoDelegationAuthorityCheckReason =
  | 'not_nominated'
  | 'not_incumbent'
  | 'not_main_foreground'
  | 'seat_ambiguous'
  | 'seat_vacant'
  | 'reporting_suspended'
  | 'workspace_unavailable'
  | 'epoch_mismatch'
  | 'revision_mismatch';

export type PoDelegationAuthorityCheckResult =
  | { readonly ok: true; readonly binding: PoDelegationAuthorityBinding }
  | { readonly ok: false; readonly reason: PoDelegationAuthorityCheckReason; readonly message: string };

export const PO_DELEGATION_AUTHORITY_SERVICE = 'po/delegation-authority';

/** Host-scoped delegation-authority verification and cross-store lock coordination for optional nominee escalations. */
export interface PoDelegationAuthorityService {
  /** Acquires `workspaces.json.lock` before SQLite writes so nomination changes and escalation commits serialize. */
  withRegistryLock<T>(fn: () => Promise<T>): Promise<T>;
  /** Verifies that `sessionId` is the live main foreground incumbent of the active nominated seat (call inside lock). */
  verifyEscalationCaller(sessionId: string): PoDelegationAuthorityCheckResult;
  /** Re-verifies a stored binding against current registry and occupancy state (call inside lock or reconciliation). */
  verifyEscalationBinding(
    binding: PoDelegationAuthorityBinding,
    options?: { readonly skipIncumbentCheck?: boolean },
  ): PoDelegationAuthorityCheckResult;
  /** Registers a listener invoked inside `workspaces.json.lock` whenever a coordinator's nomination or chart changes. */
  onNominationChanged?(listener: (coordinatorWorkspaceId: string) => Promise<void> | void): () => void;
  /** True once the host has finished restoring its dormant session catalog. */
  sessionsReady?(): boolean;
  /** Registers a one-shot/broadcast callback fired once the restored dormant session catalog is ready. */
  onSessionsReady?(listener: () => void): () => void;
}

export const PO_DELEGATION_AUTHORITY_CONTRACT = defineServiceContract<PoDelegationAuthorityService>()(
  PO_DELEGATION_AUTHORITY_SERVICE,
  {
    scope: 'host',
    description: 'Verify optional nominee escalation authority and serialize registry-before-SQLite revocation checks.',
  },
);

export interface PoSessionPeerGraph {
  readonly peers: readonly PoSessionPeerGraphEntry[];
  readonly orgChart?: PoOrgChartPeerProjection;
}
export interface PoPendingSessionSetup {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly cwd?: string;
  readonly setupKind?: 'managed-worktree' | 'existing-directory';
  readonly status?: 'provisioning' | 'failed' | 'interrupted';
  readonly errorCode?: 'SESSION_WORKTREE_PROVISION_FAILED' | 'SESSION_UNAVAILABLE';
}

/** Caller-bound discovery only. A reference grants no messaging or execution rights. */
export interface FederatedDirectory {
  discover(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<readonly { readonly sessionId: string; readonly name: string }[]>;
}

export const PO_FEDERATED_DIRECTORY_CONTRACT = defineServiceContract<FederatedDirectory>()('po/federated-directory', {
  scope: 'host',
  description: 'Discover authorized remote sessions for a local session without exposing private host metadata.',
});
