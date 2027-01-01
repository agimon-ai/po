import type { PoAttachmentFiles, PoPrivateDocuments, ProtocolLink } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';
import type {
  WorkspaceCoordination,
  WorkspaceDecisionBoundaryAuthorApi,
  WorkspaceDelegationAuthorityApi,
} from '@agimon-ai/po-core/apiContracts';
import type { PoClientDeviceRegistry } from '@agimon-ai/po-core/clientDevices';
import type { PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { HeadlessHub, HeadlessHubSession, HeadlessWorkspace } from '@agimon-ai/po-core/headlessHub';
import type { ConnectionAccess } from '@agimon-ai/po-core/headlessProtocol';
import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { RemovedSession, SavedSession } from '@agimon-ai/po-core/history';
import type {
  PoHubSessionReservations,
  PoHubSessionReviveOptions,
  PoHubSessionSelection,
  PoPosition,
  PoPositionResult,
  PoSessionAssistant,
  PoSessionRecoveryCheckResult,
} from '@agimon-ai/po-core/hubChannel';
import {
  PO_API_CALLER_HEADERS,
  type PoApiHandler,
  type PoApiPublicRoutes,
  type PoApiSocket,
  type PoOAuthRedirect,
  type PoSessionStarter,
} from '@agimon-ai/po-core/packageApi';
import type { AccessAuditEntry, SessionShare } from '@agimon-ai/po-core/packageApi';
import type { PoWireScope } from '@agimon-ai/po-core/pluginProtocol';
import type { AccountRelayPrincipal, AccountRelayScope } from '@agimon-ai/po-core/protocol';
import type { HostRegistries, PoSessionMcpServer } from '@agimon-ai/po-core/server';
import type { ServerTelemetry } from '@agimon-ai/po-core/serverTelemetry';
import type {
  ActivityRunPage,
  GroupedTranscriptPage,
  TranscriptItemsPage,
  TranscriptPage,
  TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import type { PoProtocolService } from '@agimon-ai/po-transport';
import type { WebSocket } from 'ws';

import type { CliHeadlessHttpService } from '../../bin/hostBootstrap';
import type { HistoryWindow } from './headlessHistory';
import type { HeadlessDirectories } from './headlessServerHttp';

/**
 * The canonical public shape of a package API request, as dispatch reads it.
 *
 * Groups: workspace id, session id, plugin base path, and the remainder handed
 * to the package. `settings` is the host's own API and sits beside `plugins`
 * rather than under it.
 *
 * Exported so the browser's URL construction can be pinned against it. The two
 * are written independently, in halves of this package that may not import each
 * other, and a disagreement between them is not a 404 from the route: the
 * service worker answers an unrecognised path out of the signed bundle cache,
 * so the symptom appears nowhere near the cause.
 */
export { PO_PACKAGE_API_PATH_PATTERN } from '@agimon-ai/po-core/packageApi';

export const HEALTH_ROLE = 'hub';
export const PROTOCOL_VERSION = 1;
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Body and WebSocket frame cap for package public routes. */
export const PUBLIC_MAX_BYTES = 1024 * 1024;
export const PUBLIC_PLUGIN_PATH = /^\/api\/plugins\/([^/]+)(\/.*)?$/u;
export const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu;
export const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export const EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';
/**
 * Headers that mark a forwarded request. The remote runtime's forward always attaches the host token
 * and sealed requests carry caller stamps, so a public route answers any of these with 404.
 */
export const FORWARDED_MARKERS = [
  'x-po-token',
  ...PO_API_CALLER_HEADERS,
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'cf-connecting-ip',
  'cf-ray',
];
export const DIRECTORY_SUGGESTION_LIMIT = 12;
export const DIRECTORY_CHILDREN_LIMIT = 500;
export const HOME_PREFIX = '~';
export const WORKSPACE_NAME_MAX_LENGTH = 80;
export const WORKSPACE_INSTRUCTIONS_MAX_LENGTH = 100_000;
export const WORKSPACE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u;
export const MAX_REMOTE_PLUGINS = 200;
export const PLUGIN_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
/** Restart closes the session host, which aborts a running turn, so it waits for idle. */
export const RESTART_WHILE_RUNNING_ERROR =
  'The session is running a turn. Stop it or wait for it to finish before reloading extensions.';

export interface HeadlessServerOptions {
  accountRelay?: {
    scope(principal: AccountRelayPrincipal): AccountRelayScope | undefined;
    includeCreated(principal: AccountRelayPrincipal, workspaceId: string, sessionId: string): Promise<boolean>;
  };
  headlessHub: HeadlessHub;
  protocol: Pick<PoProtocolService, 'createServer'>;
  headlessHttp?: CliHeadlessHttpService;
  clientDevices?: PoClientDeviceRegistry;
  /** Internal mirror-only receivers do not attribute forwarded inputs to their host owner. */
  humanInputAttribution?: boolean;
  /** Only attributed connections may use the host's session-scoped handlers. */
  nodeConsultHost?: import('./nodeConsultProvider').NodeConsultHost;
  collaboration?: ConnectionAccess['collaboration'];
  notifyAttention?: ConnectionAccess['notifyAttention'];
  /** Read a single recipient's attention without taking the session lease. */
  readSessionAttention?: (
    sessionId: string,
    actorId: string,
    current: () => boolean,
  ) => Promise<
    | readonly {
        kind: 'mention' | 'reply';
        mentionId: string;
        messageId: string;
        createdAt: number;
      }[]
    | undefined
  >;
  port: number;
  host?: string;
  /** Requests other than health require this bearer token when set. */
  token?: string;
  hostControlToken?: string;
  /** Only the non-contained local host exposes its authenticated registry dispatcher. */
  hostRegistries?: Pick<HostRegistries, 'dispatch'>;
  /** Rollback switch: retain reconciliation and dispatch guards when disabled. */
  earlyPromptAdmission?: boolean;
  openingAdmissions?: ReturnType<typeof import('./openingAdmission').createOpeningAdmissions>;
  hostRunId?: string;
  telemetry?: ServerTelemetry;
  /** Host-admitted environment, used to find files a stopped session left behind. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Admitted host filesystem and home for the folder pickers and `~` paths; without it those routes are absent. */
  directories?: HeadlessDirectories;
  /** The host's owner-only documents, where sessions leave their context detail; without them a stopped session has none. */
  privateDocuments?: PoPrivateDocuments;
  /** The host's private upload storage; without it attachment uploads are refused. */
  attachmentFiles?: PoAttachmentFiles;
  onNotice?: (message: string) => void;
  /** Allocates a durable folder for a new session without a person-selected workspace. */
  createGeneralSession?: (request: {
    name?: string;
    /** Only present when the launcher chose a profile, or chose none. */
    selection?: PoHubSessionSelection;
    /** Host-internal callers only; the public route never forwards these. */
    sessionProvenance?: string;
    model?: string;
    /** The verified caller that asked for the session; never read from the request body. */
    startedBy?: PoSessionStarter;
  }) => Promise<{ sessionId: string }>;
  /**
   * Finds, revives or creates the home coordinator, then gives every existing workspace its own coordinator.
   * Absent on hosts without coordinators, where `POST /api/coordinators/home` answers 501.
   */
  ensureHomeCoordinator?: (request: {
    profile: string;
    model?: string;
    name: string;
  }) => Promise<{ sessionId: string; created: boolean }>;
  /**
   * The person's explicit add: the home coordinator without a workspace id, else that workspace's. The host picks
   * the persona. Absent on hosts without coordinators, where `POST /api/coordinators` answers 501.
   */
  addCoordinator?: (
    workspaceId?: string,
    profile?: string,
  ) => Promise<{ sessionId: string; created: boolean } | { profileRequired: true; error: string }>;
  /** Promotes a session to its workspace's coordinator, demoting any other, or demotes it. */
  setSessionRole?: (
    sessionId: string,
    coordinator: boolean,
    review: { workspaceId: string; coordinatorSessionIds: readonly string[] } | undefined,
    assistant?: boolean,
  ) => Promise<{ ok: true } | { conflict: string }>;
  /** The host owns durable mutation and reopening after a validated workspace move. */
  moveSession?: (sessionId: string, workspaceId: string) => Promise<void>;
  /** `nativeClient` is set when the phone app asks (`?client=native`), so the host can prepare its build. */
  compositions?: (request: { nativeClient: boolean }) => unknown;
  /** The update background sync staged; only the owner of this computer sees or applies it. */
  stagedUpdate?: { available: () => boolean; apply: () => Promise<void> };
  /**
   * Workspace and session compositions of this host's own signed plugin copies for another host's sessions,
   * limited to the given plugin ids. Undefined before the first web build.
   */
  remoteCompositions?: (pluginIds: readonly string[]) => unknown;
  requestAsset?: (request: Request) => Promise<Response | undefined>;
  /** Independently authenticated by the destination federation boundary. */
  requestNetwork?: (request: Request) => Promise<Response | undefined>;
  acceptNetworkRelay?: (socket: PoApiSocket, url: URL) => Promise<void>;
  sessionHistory?: (session: HeadlessHubSession, window?: HistoryWindow) => Promise<SavedSession[]>;
  workspaceHistory?: (workspaceId: string, window?: HistoryWindow) => Promise<SavedSession[]>;
  resumeWorkspaceSession?: (workspaceId: string, targetSessionId: string) => Promise<string>;
  /** Sessions removed from a workspace's History that can still be restored, newest first. */
  removedSessions?: (workspaceId: string) => Promise<RemovedSession[]>;
  /** Returns a removed session to History; false once it is being deleted or is already gone. */
  restoreRemovedSession?: (workspaceId: string, sessionId: string) => Promise<boolean>;
  /**
   * Sets (a provider id) or clears (`null`) the sandbox provider of a workspace and re-registers it. The
   * change applies to new sessions only; sessions already running on the host are left alone.
   * Answers `{ error }` when the host refuses, for example for a provider id it does not know.
   */
  setWorkspaceSandbox?: (
    workspaceId: string,
    sandbox: string | null,
  ) => Promise<{ workspace: HeadlessWorkspace } | { error: string }>;
  /** Registered sandbox providers by priority, and the one the default sandbox means now, when known. */
  listSandboxes?: () => {
    providers: {
      id: string;
      label?: string;
      priority?: number;
      available: boolean;
      pending?: boolean;
      reason?: string;
    }[];
    defaultId?: string;
  };
  declaredWorkspaces?: (path: string) => Promise<{
    root: string;
    declarations: { name: string; instructions?: string; workspaceId?: string }[];
  }>;
  setWorkspaceInstructions?: (
    workspaceId: string,
    instructions: string,
  ) => Promise<{ workspace: HeadlessWorkspace } | { error: string }>;
  positions?: () => readonly PoPosition[];
  /** Business data: read it for the host owner only. */
  progressSources?: () => import('./assistantProgress').ProgressSources;
  positionResults?: () => Promise<readonly PoPositionResult[]>;
  workspaceCoordination?: (
    visibleWorkspaceIds: readonly string[],
    owner: boolean,
  ) => Promise<{
    reviews: WorkspaceCoordination['reviews'];
    declarationErrors: ReadonlyMap<string, string>;
    decisionBoundaries?: ReadonlyMap<
      string,
      {
        readonly decisionBoundary?: string;
        readonly decisionBoundaryRevision: number;
        readonly decisionBoundaryAuthor?: WorkspaceDecisionBoundaryAuthorApi;
        readonly reviewToken?: string;
      }
    >;
    delegationAuthority?: ReadonlyMap<string, WorkspaceDelegationAuthorityApi>;
    nomineeWorkspaceIds?: ReadonlySet<string>;
  }>;
  /**
   * The owner approves (the exact member workspace ids the repository declares now) or clears (`null`) this
   * workspace as its repository's coordinator. Answers `{ error }` when the declaration no longer matches.
   */
  setWorkspaceCoordination?: (
    workspaceId: string,
    coordination: { members: string[] } | null,
    reviewToken: string,
  ) => Promise<{ workspace: HeadlessWorkspace } | { error: string; stale?: true }>;
  /** Sets or clears a workspace's plain-text decisionBoundary with owner reviewToken fencing. */
  setWorkspaceDecisionBoundary?: (
    workspaceId: string,
    decisionBoundary: string | null,
    reviewToken: string,
  ) => Promise<{ workspace: HeadlessWorkspace } | { error: string; stale?: true; status?: 400 | 404 | 409 }>;
  /** Sets or clears the single optional delegationAuthorityWorkspaceId on an approved coordinator workspace. */
  setWorkspaceDelegationAuthority?: (
    workspaceId: string,
    nomineeWorkspaceId: string | null,
    reviewToken: string,
  ) => Promise<{ workspace: HeadlessWorkspace } | { error: string; stale?: true; status?: 400 | 404 | 409 }>;
  readDormantApi?: (
    record: OpenSessionRecord,
    basePath: string,
    request: Request,
    current: () => boolean,
  ) => Promise<Response | undefined>;
  readDormantReceipt?: (
    record: OpenSessionRecord,
    clientRequestId: string,
    actorKey: string,
    current: () => boolean,
  ) => Promise<string | undefined>;
  readDormantSummary?: (
    record: OpenSessionRecord,
    current: () => boolean,
  ) => Promise<Pick<HeadlessHubSession, 'git' | 'updatedAt'> | undefined>;
  readDormantNativeSidebar?: (
    record: OpenSessionRecord,
    current: () => boolean,
  ) => Promise<
    | (Omit<NonNullable<HeadlessHubSession['nativeComposition']>, 'scope' | 'uiEntry'> & { scope: PoWireScope })
    | undefined
  >;
  readDormantSidebar?: (
    record: OpenSessionRecord,
    current: () => boolean,
  ) => Promise<(Omit<NonNullable<HeadlessHubSession['webComposition']>, 'scope'> & { scope: PoWireScope }) | undefined>;
  readDormantTranscript?: (
    record: OpenSessionRecord,
    request: TranscriptPageRequest & { format?: 'grouped-v1' | 'items-v1' | 'activity-run-v1'; items?: number },
    context: Context,
  ) => Promise<TranscriptPage | GroupedTranscriptPage | TranscriptItemsPage | ActivityRunPage>;
  restartSession?: (session: HeadlessHubSession) => Promise<void>;
  resumeSession?: (session: HeadlessHubSession, targetSessionId: string) => Promise<string>;
  /** Recorded sessions this server has not reopened, surfaced so a client can ask for one. */
  dormantSessions?: () => readonly OpenSessionRecord[];
  removeDormantSession?: (record: OpenSessionRecord) => void | Promise<void>;
  /** Explicit Remove only, after live work stops. The host cleans output and removes the open-session record. */
  removeSessionFiles?: (sessionId: string) => Promise<void>;
  /** Stores new groups on a dormant session's record; a revived session adopts them. */
  setDormantGroups?: (record: OpenSessionRecord, groups: readonly string[]) => void | Promise<void>;
  /**
   * Stores a new assistant marker and its settings revision on a dormant session's record without waking it; a revived
   * session adopts them. Absent means a dormant assistant's period cannot be changed.
   */
  setDormantAssistant?: (
    record: OpenSessionRecord,
    bot: PoSessionAssistant | null,
    revision: number,
  ) => void | Promise<void>;
  /** Join remembered workspace preparation on first Send, never on a saved read. */
  prepareSubmitWorkspace?: (workspaceId: string) => Promise<void>;
  reviveSession?: (
    record: OpenSessionRecord,
    options?: PoHubSessionReviveOptions,
  ) => Promise<void | 'paused' | PoSessionRecoveryCheckResult>;
  /** Explicit opt-in that reviveSession supports dormant recovery check/apply without waking on check. */
  dormantRecovery?: true;
  /** Session MCP routes and their lifecycle, from the composition root. Absent serves no Session MCP route. */
  sessionMcp?: PoSessionMcpServer;
  isSessionPersisted?: (sessionId: string, cwd: string) => boolean;
  /**
   * False serves no public route: neither a global API's declared public paths nor the public session MCP
   * endpoints, so every request but health needs the token. A contained server passes false. Default true.
   */
  publicRoutes?: boolean;
  /** Read on each sign-in so enabling or disabling Remote Access takes effect immediately. */
  publicOAuthRedirect?(): PoOAuthRedirect | undefined;
  /** Largest protocol WebSocket message accepted, in bytes. Defaults to the ws library's limit. */
  webSocketMaxPayload?: number;
  /** True while this host admits a team: every remote caller is then a named teammate or the owner. */
  teamMode?: () => boolean;
  /** Keeps one line for each change a named person made or was refused. Absent keeps no log. */
  audit?: (entry: AccessAuditEntry) => void;
  /** Attested host identity and current verified roster incarnation, never from client metadata. */
  originHostId?: string;
  teamIncarnation?: (person: { issuer: string; subject: string; org: string }) => number | undefined;
  /** Whether this person belongs to the host's team right now. Absent admits every stamped teammate. */
  teamMember?: (person: { issuer: string; subject: string; org: string }) => boolean;
  /** What each session's starter shared with the team, kept on the session's record. Absent keeps every session private. */
  sessionShares?: {
    get(sessionId: string): SessionShare | undefined;
    /** False when the session has no record to keep it on, or it could not be saved. */
    set(sessionId: string, share: SessionShare): Promise<boolean>;
  };
}

export interface HeadlessServer {
  /** Prefer the live public callback, otherwise use loopback. Unavailable on contained servers. */
  oauthRedirect(): PoOAuthRedirect | undefined;
  readonly url: string;
  /** Present when a Session MCP server was given. */
  readonly sessionReservations?: PoHubSessionReservations;
  /** Hands an in-process link (a relayed device) to the protocol as if it had upgraded at `pathname`. */
  acceptProtocol(
    pathname: string,
    link: ProtocolLink,
    headers: Readonly<Record<string, string | string[] | undefined>>,
    client?: PoClientMetadata,
    /** `cloud-chat` limits the link to one session's chat. Set by the host, never read from the link's bytes. */
    policy?: 'cloud-chat' | 'paired-mobile',
  ): boolean;
  /** Call after team membership changed, so a connection that lost its reach is dropped at once. */
  reauthorize(): void;
  /** Whether the caller these trusted stamps name may see the session. For in-process callers such as push. */
  reaches(stamps: Readonly<Record<string, string>>, sessionId: string): boolean;
  close(): Promise<void>;
}

export type Client = { socket: WebSocket };

export type PublicRoute = { path: string; routes: PoApiPublicRoutes; handler: PoApiHandler };
