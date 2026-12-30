import type { PoChildSessionInput } from '../systems/child/types/childSessionInput';
import type { PoHubChannelConnection, PoHubMediaRegistration } from './hubChannelConnection';
import type { PoHubSessionReviveOptions, PoSessionRecoveryCheckResult } from './hubChannelRecovery';
export {
  isPoSessionRecoveryKind,
  parsePoSessionRecoveryChanges,
  parsePoSessionRecoveryCheckResult,
  parsePoSessionRecoveryRequest,
  parsePoSessionReviveOptions,
  PO_SESSION_RECOVERY_KINDS,
  type PoHubSessionReviveOptions,
  type PoSessionRecoveryBlocker,
  type PoSessionRecoveryChange,
  type PoSessionRecoveryCheckResult,
  type PoSessionRecoveryKind,
  type PoSessionRecoveryRequest,
} from './hubChannelRecovery';
export {
  type PoHubChannelConnection,
  type PoHubMediaIdentity,
  type PoHubMediaRegistration,
  poHubMediaIdentity,
  poHubMediaScopeKey,
} from './hubChannelConnection';
import type { PoBackgroundWorkSnapshot } from './backgroundWork';
import type { HomeProjection } from './home';
import type { HumanActor } from './humanIdentity';
export type { HumanActor };
import type {
  PoHubCreatorQuery,
  PoHubCreatorResolution,
  PoHubDormantSession,
  PoHubRemovedSession,
  PoHubSessionCreateRequest,
  PoHubSessionPromptOptions,
  PoHubSessionPromptReceipt,
  PoSessionCommunicationEndpoint,
} from './hubChannelPeers';
import type {
  PoDirectEventBus,
  PoHubReservedWorktreeProvisioner,
  PoHubReservedWorktreeRequest,
  PoHubSessionScope,
} from './hubChannelSelection';
import type { LiveBrowserWindowBounds, LiveDesktopEpoch } from './liveDesktop';

export {
  PO_SESSION_ATTENTION_EVENT,
  PO_SESSION_NOTIFICATION_EVENT,
  PO_SESSION_GROUPS_EVENT,
  type PoSessionGroups,
  type PoSessionNotification,
  type PoSessionAttention,
  type PoHubChannelFrame,
  type PoDirectEventSubscriptionOptions,
  type PoDirectEventBus,
  type PoSessionContext,
  type PoHubSessionScope,
  type PoHubReservedWorktreeRequest,
  type PoHubReservedWorktreeProvisioner,
  type PoHubSessionSelection,
  MAX_LAUNCH_PROFILE_NAME_LENGTH,
  parseLaunchSelection,
  WORKFLOW_STEP_SESSION_PROVENANCE,
  type PoSessionWorkflowStep,
  parsePoSessionWorkflowStep,
  WORKFLOW_DISPATCHER_SESSION_PROVENANCE,
  REMOTE_CONVERSATION_SESSION_PROVENANCE,
  VOICE_ORCHESTRATOR_SESSION_PROVENANCE,
  COORDINATOR_SESSION_PROVENANCE,
  type PoSessionAssistant,
  MIN_ASSISTANT_WAKE_PERIOD_MS,
  MAX_ASSISTANT_WAKE_PERIOD_MS,
  DEFAULT_ASSISTANT_WAKE_PERIOD_MS,
  isAssistantWakePeriodMs,
  type ResolvedWakePeriodBounds,
  defaultWakeMinPeriodMs,
  clampWakeDelayMs,
  resolveWakePeriodBounds,
  parseStoredAssistant,
  sessionMentionSlug,
  resolveSessionMention,
  sessionMentionToken,
} from './hubChannelSelection';
export {
  type PoSessionCommunicationSubject,
  type PoWorkspaceReportsTo,
  type PoSessionCommunicationPolicyInput,
  type PoSessionCommunicationPolicy,
  type PoSessionCoordinationPolicy,
  type PoHubCreatorQuery,
  type PoHubCreatorResolution,
  type PoHubDormantSession,
  type PoHubRemovedSession,
  poHubCreatorPersonKey,
  type PoHubSessionCreateRequest,
  type PoHubSessionPromptOptions,
  type PoHubSessionPromptReceipt,
  type PoSessionCommunicationEndpoint,
  type PoSessionMemberStatus,
  type PoSessionPeerDescription,
  type PoPeerCapabilityReference,
  type PoAppliedProfileIdentity,
  type PoSessionPeerProfile,
  type PoSessionPeerGraphEntry,
  type PoOrgChartReportingStatus,
  type PoOrgChartSeatState,
  type PoOrgChartDecisionBoundaryAuthor,
  type PoOrgChartWorkspaceNode,
  type PoOrgChartEffectiveSupervisor,
  type PoOrgChartPeerProjection,
  PO_FEDERATED_DIRECTORY_CONTRACT,
  type FederatedDirectory,
  PO_ORG_CHART_PROJECTION_SERVICE,
  type PoOrgChartProjectionService,
  PO_ORG_CHART_PROJECTION_CONTRACT,
  type PoDelegationAuthorityBinding,
  type PoDelegationAuthorityCheckReason,
  type PoDelegationAuthorityCheckResult,
  PO_DELEGATION_AUTHORITY_SERVICE,
  type PoDelegationAuthorityService,
  PO_DELEGATION_AUTHORITY_CONTRACT,
  type PoSessionPeerGraph,
  type PoPendingSessionSetup,
} from './hubChannelPeers';
export {
  assistantCardLabel,
  assistantDisplayName,
  type AssistantIdentityFacts,
  isAssistantSession,
} from './assistantIdentity';
export type {
  PoSessionActivity,
  PoSessionActivityTone,
  PoSessionIdentity,
  PoSessionVoicePresence,
  PoSessionVoicePresenceMode,
  PoSessionVoicePresenceState,
  PoSessionWorkflow,
} from './hubChannelPresence';
/** A host-owned setup can be fulfilled by any execution-directory provider. */
export interface PoHubSessionReservations {
  read(id: string, parentSessionId: string): { sessionId: string; cwd?: string };
  prepare(id: string, parentSessionId: string, cwd: string): Promise<{ sessionId: string; cwd: string }>;
  complete(id: string, parentSessionId: string): Promise<PoHubSessionScope>;
}
/** Exclusive usage of one session. Missing measurements are unknown, never zero. */
export interface PoHubSessionUsage {
  readonly tokens?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly total: number;
  };
  readonly costUsd?: number;
  readonly toolCount?: number;
}
/** Authoritative execution state. Missing background coordination, awaitingInput, or pendingApprovalCount is unknown, not safe/empty. */
export interface PoHubSessionExecutionState {
  readonly isIdle: boolean;
  readonly hasPendingMessages: boolean;
  readonly awaitingInput?: boolean;
  readonly pendingApprovalCount?: number;
  readonly backgroundWork?: PoBackgroundWorkSnapshot;
  /** Own durable usage only, excluding separately owned child sessions and lanes. */
  readonly usage?: PoHubSessionUsage;
}
/** Direct lifecycle owned by the canonical headless hub, never by a package transport. */
export interface PoHubSessionService {
  create(request: PoHubSessionCreateRequest): Promise<
    PoHubSessionScope & {
      /** In-process only. The admitting host binds an automated prompt to this exact workflow child. */
      workflowPrompt?: (text: string) => Promise<{ settled: Promise<void> }>;
    }
  >;
  close(sessionId: string): Promise<void>;
  isLive(sessionId: string): boolean;
  /** Reads a live child's ownership without starting a turn. */
  readExecutionState?(
    sessionId: string,
    options?: Pick<PoHubSessionPromptOptions, 'parentSessionId'>,
  ): Promise<PoHubSessionExecutionState>;
  /** A live child's newest saved messages, newest first, without starting a turn. */
  readMessages?(
    sessionId: string,
    options?: Pick<PoHubSessionPromptOptions, 'parentSessionId'> & { readonly limit?: number },
  ): Promise<readonly Record<string, unknown>[]>;
  /** Starts a turn in a live session, as if its user had submitted `text`. */
  prompt?(sessionId: string, text: string, options?: PoHubSessionPromptOptions): Promise<PoHubSessionPromptReceipt>;
  /** Aborts the live session's current turn. The session stays open. */
  abort?(sessionId: string, options?: Pick<PoHubSessionPromptOptions, 'parentSessionId'>): Promise<void>;
  /**
   * Adds guidance to a live session's running turn. A session with no turn in
   * progress takes it as its next message instead. An attributed input shows
   * its sender above the message; the model reads only the text.
   */
  steer?(
    sessionId: string,
    message: PoChildSessionInput,
    options?: Pick<PoHubSessionPromptOptions, 'parentSessionId'>,
  ): Promise<void>;
  /** Stops the runtime and releases its resources, keeping the history readable and the session revivable. */
  release?(
    sessionId: string,
    options?: Pick<PoHubSessionPromptOptions, 'parentSessionId'> & {
      /** Leave the session live unless the host can synchronously prove it has no work. */
      onlyIfIdle?: boolean;
    },
  ): Promise<void>;
  /** Global mount only: live session identities, read without starting a turn. */
  scopes?(): readonly PoHubSessionScope[];
  /** Global mount only: the workspace that holds the Home coordinator. */
  homeWorkspaceId?(): string | undefined;
  /** Global mount only: stopped sessions that keep their record. */
  dormant?(): readonly PoHubDormantSession[];
  /** Global mount only: called once after catalog restoration, or immediately if already restored. */
  onSessionsReady?(listener: () => void): () => void;
  /** Host catalog discovery, not a request to wake or an indication of dispatch readiness. */
  onSessionAvailable?(listener: (sessionId: string) => void): () => void;
  /** Global mount only: sessions removed from this workspace and not purged yet. A restored session leaves the list. */
  removed?(workspaceId: string): Promise<readonly PoHubRemovedSession[]>;
  /**
   * Global mount only: true once `scopes` and `dormant` together hold every session of this workspace that the host
   * stores, sandbox included. Before that, a session's absence proves nothing. Absent means never ready.
   */
  directoryReady?(workspaceId: string): boolean;
  /**
   * Global mount only: finds the live or dormant session that created something, else (creator gone) the newest
   * same-workspace session of the same person with the same applied profile, live before dormant. Never wakes one.
   */
  resolveCreator?(query: PoHubCreatorQuery): Promise<PoHubCreatorResolution | undefined>;
  /** Global mount only: reopens a stopped session under its own id or checks missing dependencies without waking. Automatic callers wait for restore readiness. */
  revive?(
    sessionId: string,
    options?: PoHubSessionReviveOptions,
  ): Promise<void | 'revived' | 'paused' | 'not_found' | PoSessionRecoveryCheckResult>;
  readonly reservations?: PoHubSessionReservations;
  /** Provisions a host-reserved Git worktree child. This is not exposed to remote MCP clients. */
  provisionReservedWorktree?(request: PoHubReservedWorktreeRequest): Promise<PoHubSessionScope>;
  /** Core host hook. A Git provider registers its implementation while its channel is mounted. */
  registerReservedWorktreeProvisioner?(provisioner: PoHubReservedWorktreeProvisioner): () => void;
  /**
   * Whether the live caller may message this peer. Durable local relationships can reach a saved
   * inbox. A messaging grant never authorizes waking or driving the recipient.
   */
  canCommunicate?(sourceSessionId: string, targetSessionId: string): boolean;
  /**
   * The sessions a person named to a session with `@session:`. A mention is `active` (the two may message) until the
   * mentioning session completes a compaction, then `expired` until the person approves it again or mentions it anew.
   * Only for a source session this mount serves.
   */
  readonly mentions?: PoHubSessionMentions;
  /** Core host hook. Session API construction removes this method before exposing the service to extensions. */
  bindCommunication?(sessionId: string): PoSessionCommunicationEndpoint;
}
/** A session one session's person named to it, as `mentions.list` reports it. */
export interface PoSessionMention {
  readonly sessionId: string;
  readonly name: string;
  readonly workspaceId?: string;
  /** False for a saved session. Check the communication endpoint for a durable inbox. */
  readonly live: boolean;
}
export interface PoHubSessionMentions {
  /** Mentions of live or stopped sessions that still exist; ids of deleted sessions are left out. */
  list(sourceSessionId: string): {
    readonly active: readonly PoSessionMention[];
    readonly expired: readonly PoSessionMention[];
  };
  /** The source compacted: every active mention expires. */
  expire(sourceSessionId: string): void;
  /** The person approved one expired mention again. False when it is not expired or the target is gone. */
  restore(sourceSessionId: string, targetSessionId: string): boolean;
}
export interface PoHubSessionApiRequest {
  readonly resolveMediaRegistration?: (
    client: import('./clientMetadata').PoClientMetadata,
    rotate?: boolean,
  ) => PoHubMediaRegistration | undefined;
  readonly voiceAuthority?: { readonly actor: HumanActor; readonly recheck: (sessionId: string) => boolean };
  basePath: string;
  path: string;
  method: string;
  body?: string | Uint8Array<ArrayBuffer> | null;
  signal?: AbortSignal;
  /** Forwarded by the authenticated host, including content type and trace context. */
  headers?: RequestInit['headers'];
}
export type PoComputerUseHostOperation =
  | 'status'
  | 'targets'
  | 'verify_window'
  | 'activate'
  | 'observe'
  | 'act'
  | 'stop'
  | 'annotate'
  | 'pause'
  | 'resume'
  | 'seal'
  | 'set_cursor_speed'
  | 'lease_status'
  | 'resync_sequence'
  | 'emergency_stop';
export interface PoComputerUsePolicy {
  readonly enabled: boolean;
  readonly liveDesktop: {
    readonly enabled: boolean;
    readonly vision: boolean;
    readonly control: boolean;
    readonly hybridInput: boolean;
    readonly defaultRetention: 'ephemeral' | 'record';
    readonly cursorSpeed: 'slow' | 'normal' | 'fast' | 'instant';
  };
}
export interface PoComputerUsePolicyEvent {
  readonly policy: PoComputerUsePolicy;
  readonly revokedGrants?: readonly { sessionId: string; grantId: string; reason: string }[];
}
export interface PoComputerUseFrame extends LiveDesktopEpoch {
  readonly bytes: Uint8Array;
}
export interface PoComputerUseControlEvent extends LiveDesktopEpoch {
  readonly event: string;
}
export interface PoComputerUseHostRequest {
  readonly operation: PoComputerUseHostOperation;
  readonly payload?: unknown;
  readonly signal?: AbortSignal;
}
export interface PoComputerUseHostBinding {
  readonly revocationFailure?: 'desktop_ipc_closed';
  pendingRevocation?(sessionId: string): { activationAttemptId: string; grantId?: string } | undefined;
  stopGrant?(target: { sessionId: string; activationAttemptId: string; grantId?: string }): Promise<boolean>;
  verifyRevoked?(target: { sessionId: string; activationAttemptId: string; grantId?: string }): Promise<boolean>;
  readonly policy?: PoComputerUsePolicy;
  subscribePolicy?(sessionId: string, listener: (event: PoComputerUsePolicyEvent) => void): () => void;
  subscribeFrames?(
    sessionId: string,
    grantId: string,
    minAcceptedEpoch: number,
    listener: (frame: PoComputerUseFrame) => void,
  ): () => void;
  subscribeControlEvents?(
    sessionId: string,
    grantId: string,
    minAcceptedEpoch: number,
    listener: (event: PoComputerUseControlEvent) => void,
  ): () => void;
  readonly available: boolean;
  /** Global opt-in, separate from the presence of a native host. */
  readonly enabled?: boolean;
  request(scope: PoHubSessionScope, request: PoComputerUseHostRequest): Promise<unknown>;
  /** Checks a proof injected by the owning Desktop process, never a renderer marker. */
  authorize?(headers: Headers): boolean;
  /** Pins a session to Desktop before asking for a native grant. Ownership is not persisted. */
  claimSession?(sessionId: string, headers?: Headers): void;
  /**
   * Transport claim for a human-approved activation, distinct from native or paired pinning.
   * Throws when the session is already pinned, delegated, or claimed by another approval. Same id is idempotent.
   * Reachable only through trusted in-process access, never HTTP.
   */
  claimApproved?(sessionId: string, approvalId: string): void;
  /** Frees the claim so the session can take another approval. A different approval id is ignored. */
  releaseApproved?(sessionId: string, approvalId: string): void;
  /** Direct authenticated Fast switch on the active call. */
  claimFast?(sessionId: string, requestId: string, channel: 'web' | 'phone'): void;
  releaseFast?(sessionId: string, requestId: string): void;
  /** The approval that claimed this session, if any. */
  approvalOf?(sessionId: string): string | undefined;
  ownsSession?(sessionId: string): boolean;
  /** Server-authenticated paired identity, checked against live native approval for this session. */
  authorizeSession?(sessionId: string, headers: Headers): boolean;
  authorizeRecording?(sessionId: string, headers: Headers): boolean;
  authorizeActivation?(headers: Headers): boolean;
  /** Own pending activation only, never general session control. */
  authorizePending?(sessionId: string, headers: Headers): boolean;
  revokeDevice?(deviceId: string): void;
  /**
   * The Desktop window, or a paired device. A `change` (asking macOS for a permission) also
   * needs the step-up activation needs. Independent of the computer-use setting.
   */
  authorizePermissions?(headers: Headers, change: boolean): boolean;
  /** Desktop's macOS permission states, after asking macOS for `permission` when it is set. */
  permissions?(permission?: string): Promise<unknown>;
  readRecording?(scope: PoHubSessionScope, artifactId: string, range: string): Promise<Response>;
  forgetSession?(sessionId: string): void;
  /** Without `sessionId` the listener hears every session's ownership change. */
  subscribe?(listener: () => void, sessionId?: string): () => void;
  close?(): void;
}
/** Narrow, host-bound access. An extension cannot select another session's identity. */
export interface PoComputerUseSessionAccess {
  readonly policy?: PoComputerUsePolicy;
  subscribePolicy?(listener: (event: PoComputerUsePolicyEvent) => void): () => void;
  subscribeFrames?(
    grantId: string,
    minAcceptedEpoch: number,
    listener: (frame: PoComputerUseFrame) => void,
  ): () => void;
  subscribeControlEvents?(
    grantId: string,
    minAcceptedEpoch: number,
    listener: (event: PoComputerUseControlEvent) => void,
  ): () => void;
  readonly available: boolean;
  readonly enabled?: boolean;
  authorize(headers: Headers): boolean;
  authorizeRecording?(headers: Headers): boolean;
  authorizeActivation?(headers: Headers): boolean;
  authorizePending?(headers: Headers): boolean;
  claim(headers?: Headers): void;
  claimApproved?(approvalId: string): void;
  releaseApproved?(approvalId: string): void;
  /** Direct authenticated Fast switch on the active call. */
  claimFast?(requestId: string, channel: 'web' | 'phone'): void;
  releaseFast?(requestId: string): void;
  approvalClaim?(): string | undefined;
  /** Windows Desktop offers for this session; allowed before any claim. */
  targets?(signal?: AbortSignal): Promise<unknown>;
  verifyWindow?(grantId: string, bounds: LiveBrowserWindowBounds, signal: AbortSignal): Promise<number | undefined>;
  fetchRecording?(artifactId: string, range: string): Promise<Response>;
  subscribe(listener: () => void): () => void;
}

export interface PoHubChannelHost {
  sessions(): readonly PoHubSessionScope[];
  /** Host facts and storage for trusted in-process channels, never client-supplied roots. */
  readonly homeDirectory?: string;
  /** Canonical hub lifecycle for sessions created by channel commands. */
  sessionService?: PoHubSessionService;
  /** Same-process events emitted by session packages. */
  readonly directEvents: PoDirectEventBus;
  publish(sessionId: string, payload: unknown, clientFilter?: { deviceId: string }): void;
  mediaConnection?(registration: PoHubMediaRegistration): PoHubChannelConnection | undefined;
  publishToConnection?(
    connectionId: string,
    sessionId: string,
    payload: unknown,
    registration?: PoHubMediaRegistration,
  ): boolean;
  requestSessionApi(scope: PoHubSessionScope, request: PoHubSessionApiRequest): Promise<Response>;
  computerUse?: PoComputerUseHostBinding;
  onNotice(message: string): void;
  /** Global mount only: admits, or returns, the workspace in the host folder with this name. */
  admitWorkspace?(request: { name: string }): Promise<{ id: string; root: string }>;
  /** Global mount only: the host's admitted workspaces, read live. */
  workspaces?(): readonly PoHubWorkspace[];
}

export interface PoHubWorkspace {
  readonly id: string;
  readonly root: string;
  readonly name?: string;
  readonly available?: boolean;
  /** The sandbox provider that runs this workspace; absent means it runs on this host. */
  readonly sandbox?: string;
  /**
   * The sandbox's live state. On a workspace that runs on this host, `unavailable` only means the sandbox
   * cannot be switched on now; its sessions still run here.
   */
  readonly sandboxState?: 'starting' | 'running' | 'stopping' | 'unavailable' | 'failed';
  readonly sandboxReason?: string;
}

export interface PoHubChannelSource {
  payloadFor(scope: PoHubSessionScope, connection?: PoHubChannelConnection): unknown;
  /** Read-only compact projection of already-owned state. Must not start work or add watchers. */
  homeFor?(scope: PoHubSessionScope): HomeProjection;
  /** Called when the first authorized viewer starts or the last authorized viewer stops watching this channel for a session. */
  viewerChanged?(scope: PoHubSessionScope, active: boolean): void;
  sessionAdded?(scope: PoHubSessionScope): void;
  /** The host committed a change to this live session's bot settings. */
  sessionBotChanged?(scope: PoHubSessionScope): void;
  sessionRemoved?(sessionId: string): void;
  /** The person removed the session for good, record included. Not called when a session only closes or releases. */
  sessionDeleted?(sessionId: string): void;
  /**
   * The person deleted the session and its record for good, after the removal succeeded. Unlike `sessionDeleted`,
   * never called when a session is only handed to or released from a sandbox, closed or released.
   */
  sessionPermanentlyDeleted?(sessionId: string): void;
  /** The person deleted the workspace registration, after it succeeded. Not called when a workspace only stops. */
  workspaceDeleted?(workspaceId: string): void;
  close(): void;
}
export type PoHubChannelLifecycle = 'session' | 'hub';
export interface PoHubChannel {
  /** No initial snapshot or broadcast. Only registered, targeted connection updates are delivered. */
  readonly deliveryMode?: 'targeted_ephemeral';
  frameType: string;
  lifecycle?: PoHubChannelLifecycle;
  /** When true, protocol re-evaluates `payloadFor(scope, connection)` per subscribed connection on updates and access loss. */
  perConnection?: boolean;
  start(host: PoHubChannelHost): PoHubChannelSource;
  receiveWithoutSubscription?: boolean;
  receive?(scope: PoHubSessionScope, payload: unknown, connection: PoHubChannelConnection): void;
  disconnected?(connection: PoHubChannelConnection): void;
}
