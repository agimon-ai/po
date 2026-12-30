import type {
  PoAppliedProfileIdentity,
  PoComputerUseHostBinding,
  PoDirectEventBus,
  PoHubChannel,
  PoHubChannelConnection,
  PoHubDormantSession,
  PoHubRemovedSession,
  PoHubSessionApiRequest,
  PoHubSessionCreateRequest,
  PoHubSessionScope,
  PoHubSessionService,
  PoOrgChartProjectionService,
  PoPositionsService,
  PoSessionCommunicationPolicy,
  PoSessionCoordinationPolicy,
  PoHubSessionReservations,
  PoPendingSessionSetup,
  PoSessionActivity,
  PoSessionWorkflow,
  PoSessionIdentity,
  PoSessionVoicePresence,
  PoSessionAssistant,
  PoSessionMemberStatus,
  PoSessionWorkflowStep,
} from '../exports/hubChannel';
import type { PoNativeComposition, PoSessionStarter, PoWebComposition } from '../exports/packageApi';
import type { PoApiContext, PoApiHandler, PoApiMount, PoApiPublicRoutes } from '../exports/packageApi';
import { type PoPluginCaller, type PoPluginDirection, type PoPluginRegistry } from '../exports/pluginProtocol';
import { type LoadedServerPackage, type PoServerPackageFailure, PoServerScope } from '../exports/serverPlugin';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { type HomeRequest, type HomeSnapshot } from '../schemas/home';
import { type PoNotificationRequest } from '../schemas/notification';
import type { PoPlatform } from '../schemas/platform';
import type {
  HeadlessProfileIdentity,
  SessionProfileIdentityOutcome,
  SessionProfileIdentityResolutionInput,
} from '../schemas/profileIdentity';
import type { PoSessionLifecycleAttempt, PoSessionLifecycleAuthority } from '../services/sessionLifecycle/type';
import { type PoChildThread } from '../systems/child/types/childSession';
import type { HeadlessSessionHost, HeadlessSessionHostOptions } from '../systems/main/types/headlessSessionHost';
import type { HeadlessSessionCloseOptions, HeadlessSessionManager } from '../systems/main/types/headlessSessionManager';
import type { LiveSessionMetadataChange } from '../types/server/durableSessionOperations';
import type { HeadlessSessionProfile, NotificationDeliveryReceipt, SessionGitStatus } from './headlessHubSessionTypes';
import type {
  HeadlessWorkspace,
  HeadlessWorkspaceAdmission,
  HeadlessWorkspaceSandboxState,
} from './headlessHubWorkspaceTypes';

export interface HubConnectionBinding {
  connection(registrationId?: string): PoHubChannelConnection | undefined;
  subscribed(sessionId: string, frameType: string, registrationId?: string): boolean;
}

export type { HeadlessSessionProfile, NotificationDeliveryReceipt, SessionGitStatus } from './headlessHubSessionTypes';
/** A profile's persona presentation: display name and icon as a data: URL. */
/** Resolved presentation identity with optional canonical owner key for takeover prevention. */
export type {
  HeadlessProfileIdentity,
  ResolvedSessionProfileIdentity,
  SessionProfileIdentityOutcome,
  SessionProfileIdentityResolutionInput,
} from '../schemas/profileIdentity';

export interface HeadlessHubSession {
  readonly id: string;
  readonly workspaceId?: string;
  webComposition?: PoWebComposition;
  nativeComposition?: PoNativeComposition;
  readonly name: string;
  readonly cwd: string;
  readonly createdAt: string;
  readonly parentSessionId?: string;
  readonly sessionProvenance?: string;
  /** The run and job a workflow step session works on; absent for any other session. */
  readonly workflowStep?: PoSessionWorkflowStep;
  readonly interaction?: 'interactive' | 'unattended';
  /** Who started the session, recorded by the host from a verified caller or the parent. */
  readonly startedBy?: PoSessionStarter;
  /** User-assigned groups; sessions sharing one may message each other. Empty when none. */
  readonly groups?: readonly string[];
  /** Host-owned bot marker; absent for an ordinary session. */
  readonly bot?: PoSessionAssistant;
  /** Counts bot setting changes, apart from any Calendar event revision. */
  readonly botRevision?: number;
  readonly updatedAt?: string;
  readonly phase?: 'idle' | 'turn' | 'compaction' | 'retry';
  readonly phaseSince?: string;
  readonly pendingMessageCount?: number;
  /** False also covers unavailable legacy history, not proof that nothing was sent. */
  readonly everPrompted?: boolean;
  readonly awaitingInput?: boolean;
  readonly lastSettledAt?: string;
  /** Authoritative session-owned work; null is unknown, absent is an older host. */
  readonly backgroundWorkActive?: boolean | null;
  readonly backgroundJobs?: HeadlessSessionHost['backgroundJobs'];
  /** Branch and dirty flag of the session cwd; absent outside a git work tree. */
  readonly git?: SessionGitStatus;
  /** Selected profile; absent when the session runs without one. */
  readonly profile?: HeadlessSessionProfile;
  readonly pendingSetups?: readonly PoPendingSessionSetup[];
  /** The line the session's extension last published about work it runs; absent when none. */
  readonly activity?: PoSessionActivity;
  readonly workflows?: readonly PoSessionWorkflow[];
  /** Independent Voice presence for the owning session; absent when Voice is not active. */
  readonly voicePresence?: PoSessionVoicePresence;
  /** Persona name and org chart position, supplied by the host; absent for an ordinary session. */
  readonly identity?: PoSessionIdentity;
  /** The session's short self-reported summary, shown to peers; absent when none. */
  readonly summary?: string;
  /** Tool calls recorded for the person's approval and not yet decided; absent when none. */
  readonly pendingApprovalCount?: number;
  /** Per-source asks waiting for the person; absent when none. */
  readonly pendingAsks?: Readonly<Record<string, number>>;
  /** Profile/config root (workspace root on member checkouts); falls back to workspace/cwd when absent. */
  readonly configRoot?: string;
  /** Admitted host/session home directory captured before profile environment overrides. */
  readonly configHomeDirectory?: string;
  /** Allowlisted pre-profile environment locator. Host-private: never projected to a wire view or session scope. */
  readonly configEnvironment?: Readonly<{ readonly PO_HOME?: string; readonly PO_ENVIRONMENT?: string }>;
  /** Environment admitted for this session, when supplied by the host. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly host: HeadlessSessionHost;
}

export type { HeadlessWorkspace, HeadlessWorkspaceAdmission, HeadlessWorkspaceSandboxState };

export type HeadlessHubEvent =
  | { kind: 'upsert'; session: HeadlessHubSession }
  /** `dormant`: the session stopped running but keeps its record, so it lists as dormant. */
  | { kind: 'removed'; sessionId: string; dormant?: true }
  /** A dormant session's record changed; clients reread it from the dormant list. */
  | { kind: 'dormant_changed'; sessionId: string }
  | { kind: 'workspace_upsert'; workspace: HeadlessWorkspace }
  | { kind: 'workspace_removed'; workspaceId: string }
  /** A host or workspace plugin composition was republished with different content. */
  | { kind: 'compositions' }
  /** A revision topic rose; clients holding it fetch that data again. */
  | { kind: 'revisions' }
  | {
      kind: 'channel';
      frameType: string;
      sessionId: string;
      payload: unknown;
      mediaRegistrationId?: string;
      connectionId?: string;
      deviceId?: string;
    }
  /** A live session frame every hub client needs: notification entries and agent dialogs. */
  | {
      kind: 'frame';
      sessionId: string;
      frame: Record<string, unknown>;
      localization?: PoNotificationRequest['localization'];
    };

export interface HeadlessHubOptions {
  /** Stable identity when rebuilding a hub inside a Durable Object without raw media arbitration. */
  readonly mediaReleaseOwner?: object;
  manager: HeadlessSessionManager;
  /** Bound the caller's wait, not the lifetime of the manager's cleanup. */
  waitForSessionShutdown?: (id: string, cleanup: Promise<void>, origin?: 'sweep') => Promise<void>;
  /** Host capabilities for the host and workspace scope roots, injected by the composition root. */
  platform: PoPlatform;
  /** Resolves the hub credential, because the server reads its token file after the hub exists. */
  hubToken?: () => string | undefined;
  /** Creates a session through the canonical cockpit lifecycle for hub channels. */
  createSession?: (
    request: PoHubSessionCreateRequest,
    /** For workspace mounts or explicit host selections, reject a cwd outside that workspace before admission. */
    placement?: { workspaceId: string },
  ) => Promise<PoHubSessionScope>;
  onNotice?: (message: string) => void;
  /** Reports a host or workspace package whose build did not install. */
  onPackageFailed?: (mount: PoApiMount, failure: PoServerPackageFailure) => void;
  /** A compatible ancestor build mounted instead of the requested build. */
  readonly onPackageBorrowed?: (mount: PoApiMount, packageName: string) => void;
  /** How replaced host and workspace packages swap generations, read per install; defaults to `atomic`. */
  swapMode?: () => 'atomic' | 'replace';
  sessionReservations?: PoHubSessionReservations;
  requestSessionApi?: (scope: PoHubSessionScope, request: PoHubSessionApiRequest) => Promise<Response>;
  /**
   * The API a workspace whose scope this hub does not serve (a sandboxed one) still answers on the host, such as its
   * settings. Asked only when no served scope has the API.
   */
  unservedWorkspaceApi?: (workspaceId: string, basePath: string) => PoApiHandler | undefined;
  computerUse?: PoComputerUseHostBinding;
  clientDevices?: PoApiContext['clientDevices'];
  admitWorkspace?: (request: HeadlessWorkspaceAdmission) => Promise<HeadlessWorkspace>;
  /** Stopped sessions that keep their record, offered to host channels only. */
  dormantSessions?: () => readonly (PoHubDormantSession & {
    readonly startedBy?: PoSessionStarter;
    readonly interaction?: 'interactive' | 'unattended';
    readonly appliedProfile?: PoAppliedProfileIdentity;
  })[];
  /** Removed sessions the host has not purged yet, offered to host channels only. */
  removedSessions?: (workspaceId: string) => Promise<readonly PoHubRemovedSession[]>;
  /** Host-owned session policy. No binding means no cross-session communication. */
  communicationPolicy?: PoSessionCommunicationPolicy;
  /** Read the current host service on each routing decision, including after a reload. */
  positions?: () => Pick<PoPositionsService, 'verifyCaller'> | undefined;
  /** Host-owned coordinator hierarchy, for the logbook. No binding means no session coordinates another. */
  coordinationPolicy?: PoSessionCoordinationPolicy;
  /** Host-owned org-chart projection wired into `readPeerGraph`. */
  orgChartProjection?: PoOrgChartProjectionService;
  /** Reopens a stopped session under its own id, offered to host channels only. */
  reviveSession?: PoHubSessionService['revive'];
  /** True once the stored session directory of the workspace is fully known, sandbox included. */
  directoryReady?: (workspaceId: string) => boolean;
  onSessionsReady?: PoHubSessionService['onSessionsReady'];
  onSessionAvailable?: (listener: (sessionId: string) => void) => () => void;
  onWorkspaceRemoved?: (workspaceId: string) => void | Promise<void>;
  /** Reject to abort a live metadata write before the runtime emits its frame. */
  onSessionMetadataChanged?: (sessionId: string, change: LiveSessionMetadataChange) => Promise<void>;
  /** Called when a live session applies or explicitly clears its full profile source identity. Return `false` if not persisted. */
  onAppliedProfileChanged?: (
    sessionId: string,
    profile: PoAppliedProfileIdentity | undefined,
  ) => boolean | void | Promise<boolean | void>;
  /** Reads a session cwd's git status using its admitted shell. */
  readSavedSelection?: (
    sessions: PoPlatform['sessions'],
    sessionId: string,
  ) => Promise<{ profile?: string } | undefined>;
  readGitStatus?: (cwd: string, shell: ReturnType<PoPlatform['env']>) => Promise<SessionGitStatus | undefined>;
  /** Resolves a profile's persona presentation for a workspace root; sessions show no avatar without it. */
  resolveProfileIdentity?: (
    root: string,
    profile: string,
  ) => HeadlessProfileIdentity | undefined | Promise<HeadlessProfileIdentity | undefined>;
  /** Host profile catalog locator for saved sessions without a live config. */
  dormantProfileConfig?: Pick<
    SessionProfileIdentityResolutionInput['session'],
    'configHomeDirectory' | 'configEnvironment'
  >;
  /** Owner-verified, tri-state async profile identity resolver for live session avatars and refresh propagation. */
  resolveSessionProfileIdentity?: (
    input: SessionProfileIdentityResolutionInput,
  ) => SessionProfileIdentityOutcome | Promise<SessionProfileIdentityOutcome>;
  /**
   * Publishes a session's web and native compositions for one preset of a workspace root plus the
   * layers the session was approved to add, so the session mounts only those plugins. Called when the
   * session registers, whenever its preset or added layers change, and on `refreshSessionCompositions`;
   * without it a session keeps its creation compositions.
   */
  publishSessionCompositions?: (
    sessionId: string,
    root: string,
    preset: string,
    extraLayers: readonly string[],
  ) => Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>;
  /** Disable caller-neutral Home projection memoization (rollback switch). */
  readonly disableHomeProjectionCache?: boolean;
}

export interface HeadlessHub {
  readonly sessionService: PoHubSessionService;
  /** Host composition only. Packages see a session-bound view. */
  readonly lifecycle: PoSessionLifecycleAuthority;
  /** Lifecycle-owned event path shared by session packages and hub channels. */
  readonly directEvents: PoDirectEventBus;
  readonly computerUse?: PoComputerUseHostBinding;
  readHome?(request: HomeRequest, visible: (id: string) => boolean, scoped?: boolean): Promise<HomeSnapshot>;
  snapshot(): readonly HeadlessHubSession[];
  session(sessionId: string): HeadlessHubSession | undefined;
  runtime(sessionId: string): HeadlessSessionHost['runtime'] | undefined;
  /** The session's profile avatar image, when its profile has an icon. */
  sessionAvatar(sessionId: string): { mimeType: string; bytes: Uint8Array } | undefined;
  /** Verified profile presentation for a stopped session without waking it. */
  dormantSessionProfile?(
    record: {
      readonly sessionId: string;
      readonly workspaceId?: string;
      readonly cwd?: string;
      readonly appliedProfile?: PoAppliedProfileIdentity;
    },
    pass?: { cache: Map<string, unknown>; pending?: Promise<void>[] },
  ): HeadlessSessionProfile | undefined;
  /** Resolves the verified profile avatar bytes for a stopped session without waking it. */
  resolveDormantSessionAvatar?(record: {
    readonly sessionId: string;
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly appliedProfile?: PoAppliedProfileIdentity;
  }): Promise<{ mimeType: string; bytes: Uint8Array; iconVersion: string } | undefined>;
  /** The live session's full applied profile source identity, when published by po-profile. */
  appliedProfile?(sessionId: string): PoAppliedProfileIdentity | undefined;
  onEvent(listener: (event: HeadlessHubEvent) => void): () => void;
  /** Records an authenticated recipient's in-app delivery acknowledgement for a notification event. */
  recordNotificationDelivery?(receipt: Omit<NotificationDeliveryReceipt, 'receivedAt'>): void;
  /** Returns true when that exact recipient already acknowledged the event within the bounded window. */
  hasNotificationDelivery?(recipientId: string, sessionId: string, eventKey: string): boolean;
  /** Subscribes to newly recorded recipient-bound notification delivery receipts. */
  onNotificationDelivery?(listener: (receipt: NotificationDeliveryReceipt) => void): () => void;
  /** Registers a live-connection checker so push deferral only waits when the recipient has a live client. */
  registerLiveRecipientChecker?(check: (recipientId: string, sessionId: string) => boolean): () => void;
  /** True when at least one authenticated live client for `recipientId` can reach `sessionId`. */
  hasLiveRecipient?(recipientId: string, sessionId: string): boolean;
  /** Acquires a reference-counted session hold across protocol, channel, thread, HTTP, and RPC owners. */
  acquireSessionHold?(sessionId: string, kind?: 'viewer'): () => void;
  /** Returns the current active hold count for `sessionId`. */
  sessionHoldCount?(sessionId: string): number;
  /** Assistant release requires a sweep owner that rechecks durable routing at the unregister fence. */
  dehydrateIfIdle?(
    sessionId: string,
    source?: 'sweep' | 'autostop',
    canReleaseAssistant?: () => boolean,
  ): Promise<boolean>;
  /**
   * Registers a live session. `publishCompositions`, when given, replaces `publishSessionCompositions`
   * for this session, for hosts such as sandbox mirrors that publish without a preset.
   */
  register(
    session: HeadlessHubSession,
    publishCompositions?: () => Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>,
  ): void;
  /** Promote an existing queued preparation when a person joins its revival. */
  promoteCreation(sessionId: string): boolean;
  /** Acquire once before preparing the host; create joins this same lifecycle attempt. */
  withCreationPermit<T>(
    attempt: PoSessionLifecycleAttempt,
    workspace: string,
    parentId: string | undefined,
    signal: AbortSignal,
    run: () => Promise<T>,
  ): Promise<T>;
  /** Runs a watched reload under the shared permit pool; `partitionKey` (a session id) shares it fairly. */
  withWatcherPermit<T>(run: () => Promise<T>, partitionKey?: string): Promise<T>;
  create(
    options: HeadlessSessionHostOptions & {
      readonly reconcileGroups?: readonly string[];
      /** Reconcile the host record before publishing a resumed session or an authorized role change. */
      readonly reconcileAssistant?: {
        readonly settings: PoSessionAssistant | null;
        readonly revision: number;
        readonly expectedRevision?: number;
      };
      readonly restoredCreatedAt?: string;
    },
    attempt?: PoSessionLifecycleAttempt,
    assertCommit?: () => void,
  ): Promise<HeadlessHubSession>;
  closeSession(sessionId: string, options?: HeadlessSessionCloseOptions): Promise<void>;
  /** Publishes removal of a persisted session that has no live host. */
  notifySessionRemoved(sessionId: string): void;
  /** The person deleted this session for good, after its record was removed. Not for hand-off, close or release. */
  notifySessionDeleted(sessionId: string): void;
  /** The person deleted this workspace registration, after it was removed. */
  notifyWorkspaceDeleted(workspaceId: string): void;
  /** Publishes a changed record of a persisted session that has no live host. */
  notifyDormantChanged(sessionId: string, assistantChange?: PoHubSessionScope): void;
  /** Publishes setup-only children through the parent's normal session updates. */
  setPendingSessionSetups?(sessionId: string, pending: readonly PoPendingSessionSetup[]): void;
  /** Replaces the session's activity line; undefined clears it (scoped by source when provided). Unknown sessions are ignored. */
  setSessionActivity?(sessionId: string, activity: PoSessionActivity | undefined, source?: string): void;
  /** Replaces the workflow runs listed under a session; an empty list clears them. */
  setSessionWorkflows?(sessionId: string, workflows: readonly PoSessionWorkflow[]): void;
  /** Replaces this session's ask count for one source; 0 or non-positive clears that source. */
  setSessionPendingAsks?(sessionId: string, count: number, source: string): void;
  /** Per-source asks waiting for the person for a live or recorded dormant session; absent when none. */
  sessionPendingAsks?(sessionId: string): Readonly<Record<string, number>> | undefined;
  /** Replaces this session's Voice presence; undefined clears it. Live clears any other Live owner atomically. */
  setSessionVoicePresence?(sessionId: string, presence: PoSessionVoicePresence | undefined): void;
  /** Replaces every session's identity, live and dormant, and publishes only the ones that changed. */
  setSessionIdentities?(identities: ReadonlyMap<string, PoSessionIdentity>): void;
  /** The identity of a live or dormant session. */
  sessionIdentity?(sessionId: string): PoSessionIdentity | undefined;
  /** Replaces the session's summary, trimmed and cut to one short line; empty clears it. Unknown sessions are ignored. */
  setSessionSummary?(sessionId: string, summary: string | undefined): void;
  /**
   * Replaces or clears the session's member-set status (busy flag and short line). Emits no hub event.
   * `expiresAt` is for host revival only; ordinary writes stamp now + 4h. Unknown sessions return undefined.
   */
  setSessionStatus?(
    sessionId: string,
    input: { text?: string; busy?: boolean } | undefined,
    expiresAt?: string,
  ): PoSessionMemberStatus | undefined;
  /**
   * Grants `sessionId` each session its person named as `@session:<token>` in `text`, until `sessionId` compacts.
   * Call only with text the person sent from a client, never with agent or peer text. `mayActIn` leaves out a
   * target the sending person may not act in.
   */
  grantMentionedSessions?(sessionId: string, text: string, mayActIn?: (targetSessionId: string) => boolean): void;
  /** Replaces a live or recorded dormant session's undecided approval count; 0 clears it. */
  setSessionPendingApprovals?(sessionId: string, count: number, options?: { readonly durableDormancy?: boolean }): void;
  /** Durable queue counts remain available while the session has no live host. */
  sessionPendingApprovalCount?(sessionId: string): number | undefined;
  /** True only when the approval authority verified every pending approval is persisted and can wake this dormant session. */
  sessionPendingApprovalsDurable?(sessionId: string): boolean;
  /** Dispatches an authenticated package API request inside the owning process. */
  requestSessionApi(scope: PoHubSessionScope, request: PoHubSessionApiRequest): Promise<Response>;
  /**
   * Publishes a host or workspace scope's host, one mount table for the life of the scope, built
   * from `context` (the host scope by default), then installs its first `packages`. A workspace
   * is announced available only once they install. When any step fails the scope is discarded with
   * whatever it installed, so serving it again starts clean.
   */
  serveScope(context?: PoApiContext, packages?: readonly (PoEffectServerPlugin | LoadedServerPackage)[]): Promise<void>;
  /**
   * Installs packages into a served host or workspace scope. Installation only adds: a package
   * already installed from the same build is skipped, one whose build changed is replaced (and its
   * previous build restored when the new one fails), and one missing from `packages` stays.
   * Resolves with every package installed there.
   */
  installPackages(
    mount: PoApiMount,
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
  ): Promise<readonly string[]>;
  /** Disposes the named packages of a served host or workspace scope; resolves with the rest. */
  uninstallPackages(mount: PoApiMount, names: readonly string[]): Promise<readonly string[]>;
  /**
   * The scope a session's own scope opens below: its workspace's when it has one, else the global
   * scope. Contracts bound at those levels reach the session's packages as native services.
   */
  sessionParentScope(workspaceId: string | undefined): Promise<PoServerScope>;
  workspaces(): readonly HeadlessWorkspace[];
  /** Per shared mount (`host`, `workspace:<id>`), a counter that rises each time its plugin composition changes. */
  compositionRevisions?(): Readonly<Record<string, number>>;
  /** Raises the named mounts' counters after their compositions were republished with different content. */
  touchCompositions?(mounts: readonly PoApiMount[]): void;
  /** Republishes every live session's compositions after a new build, upserting only the sessions whose content changed. */
  refreshSessionCompositions?(): void;
  /** Refreshes live session profile presentations across all active non-sandboxed sessions, coalescing concurrent triggers. */
  refreshSessionProfiles?(): Promise<void>;
  /** Reads the session's live authoritative applied profile identity or pending explicit clear for initial persistence. */
  appliedProfileState?(sessionId: string): {
    readonly appliedProfile?: PoAppliedProfileIdentity;
    readonly explicitClear: boolean;
  };
  /** Acknowledges durable persistence of an applied profile identity (or explicit clear) after recording a live session. */
  markAppliedProfilePersisted?(sessionId: string, identity: PoAppliedProfileIdentity | undefined): void;
  /** Per topic (`host:<name>`, `workspace:<id>:<name>`), a counter that rises each time that data changes. */
  revisions?(): Readonly<Record<string, number>>;
  /** Raises one topic's counter so connected clients fetch its data again instead of polling. */
  bumpRevision?(topic: string): void;
  registerWorkspace(workspace: HeadlessWorkspace): void;
  /** Install the full set of changes before any listener can observe an updated workspace. */
  registerWorkspaces?(workspaces: readonly HeadlessWorkspace[]): void;
  admitWorkspace(request: HeadlessWorkspaceAdmission): Promise<HeadlessWorkspace>;
  removeWorkspace(workspaceId: string): Promise<void>;
  /**
   * Unloads a served workspace scope and keeps the workspace registered, for a workspace whose sessions moved into a
   * sandbox. The caller makes sure no session of the hub still runs below that scope.
   */
  unloadWorkspaceScope?(workspaceId: string): Promise<void>;
  requestApi(
    mount: PoApiMount,
    basePath: string,
    request: Request,
    transport?: Pick<PoHubSessionApiRequest, 'resolveMediaRegistration'>,
  ): Promise<Response>;
  /** A host API's public routes and handler, for the listener that authenticates them itself. */
  apiOperation(mount: PoApiMount, basePath: string, method: string, path: string): string | undefined;
  publicApi(basePath: string): { routes: PoApiPublicRoutes; handler: PoApiHandler } | undefined;
  /** The dispatch table hub packages mount into, shared with session hosts this hub serves. */
  readonly pluginRegistry: PoPluginRegistry;
  invokePlugin(call: unknown, direction: PoPluginDirection, caller?: PoPluginCaller): Promise<unknown>;
  registerChannel(channel: PoHubChannel, mount?: PoApiMount): () => void;
  channelTypes(): readonly string[];
  channelFrames(
    sessionId: string,
    connection?: PoHubChannelConnection,
    frameTypes?: ReadonlySet<string>,
  ): Array<{ type: string; sessionId: string; payload: unknown }>;
  /** Acquires viewer interest for a session's channels (all types when `frameTypes` is omitted, or only the named types). */
  acquireChannelInterest?(sessionId: string, frameTypes?: readonly string[]): () => void;
  /** Projects one channel frame for a specific connection when the channel opts into per-connection projection. */
  channelFrameFor?(
    sessionId: string,
    frameType: string,
    connection?: PoHubChannelConnection,
  ):
    | { readonly perConnection: boolean; readonly deliveryMode?: 'targeted_ephemeral'; readonly payload: unknown }
    | undefined;
  /** A child run of the session, for the browser thread projection. */
  childThread(sessionId: string, threadId: string): PoChildThread | undefined;
  /** Calls `ready` once when that child thread may resolve; undefined when its session cannot say. */
  watchChildThread?(sessionId: string, threadId: string, ready: () => void): (() => void) | undefined;
  receiveChannel(
    sessionId: string,
    frameType: string,
    payload: unknown,
    connectionId: string,
    desktopAuthorized?: boolean,
    computerUseAuthorized?: boolean,
    client?: PoHubChannelConnection['client'],
    hostOwnerVerified?: boolean,
    interactiveChannel?: PoHubChannelConnection['interactiveChannel'],
    mediaRegistration?: PoHubChannelConnection['mediaRegistration'],
  ): void;
  bindChannelConnection?(connectionId: string, binding: HubConnectionBinding): void;
  disconnectChannels(connectionId: string): void;
  close(): Promise<void>;
}

export type { StartedChannel } from './headlessHubState';
