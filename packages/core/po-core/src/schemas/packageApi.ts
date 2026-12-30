/**
 * The HTTP surface a package offers its host.
 *
 * A server plugin registers one with its host. The host mounts it under the API
 * route prefix, and the package writes routes relative to that mount.
 *
 * The handler is a plain fetch callback so no host and no package is committed
 * to one HTTP framework; a Hono app satisfies it through `app.fetch`.
 */

import type { PoApiScope } from '@agimon-ai/po-contract/serverContract';

import type { PoClientPluginInventory } from './brain';
import type { PoClientDeviceRegistry } from './clientDevices';
import type { PoHostExecutionBudget } from './hostExecutionBudget';
import type {
  PoComputerUseSessionAccess,
  PoDirectEventBus,
  PoHubSessionService,
  PoHubSessionApiRequest,
  PoSessionCommunicationEndpoint,
  PoSessionActivity,
  PoSessionWorkflow,
  PoSessionVoicePresence,
  PoSessionContext,
  PoSessionMemberStatus,
} from './hubChannel';
import type { PoInstalledDistribution, PoRepositorySyncView } from './installedDistribution';
import type { LocaleCatalog } from './locale';
import type { PoSessionStarter } from './packageApiCaller';
import type { PoRequestReceipts } from './packageApiReceipts';
import { defineServiceContract } from './serverScope';

export type {
  PoRequestReceipt,
  PoRequestReceiptKey,
  PoRequestReceiptReservation,
  PoRequestReceiptReserveResult,
  PoRequestReceipts,
} from './packageApiReceipts';
export { parsePoResourcePath, type PoResource, type PoResourcePath } from './packageApiPaths';
export type { PoInstalledDistribution, PoRepositorySyncView };

/**
 * Where an API runs: inside one session's server, one workspace, or the machine-wide host.
 * The multi-host global tier has no server scope; it is account data joined in the apps.
 */
export type { PoApiScope } from '@agimon-ai/po-contract/serverContract';

export const PO_API_SCOPES: readonly PoApiScope[] = ['host', 'workspace', 'session'];

/** Identity of an independently mounted plugin host. */
export type PoApiMount =
  | { scope: 'host' }
  | { scope: 'workspace'; workspaceId: string }
  | { scope: 'session'; sessionId: string };

/** Immutable browser contribution generation paired with a server mount. */
export interface PoWebComposition {
  id: string;
  scope: PoApiScope;
  revision: number;
  manifestUrl: string;
  rawAssetBaseUrl: string;
  verifiedAssetBaseUrl: string;
  /** Host-composition messages, absent on legacy hosts. Language labels still come from plugins. */
  localeCatalogs?: Readonly<Record<string, LocaleCatalog>>;
  /** `[slot, entry]` for each of this mount's plugin copies, the entry an absolute path below the asset prefixes. */
  pluginEntries: [string, string][];
  /** Every signed file this mount's slots can load, absolute below the asset prefixes. */
  assetPaths: string[];
  /** Per-plugin stylesheets of this mount's plugins only, so other mounts' classes never apply here. */
  stylePaths: string[];
  channels: string[];
  /** The slots resolved for this mount; the shared build may hold more. */
  plugins: string[];
}

/**
 * Immutable native contribution generation paired with a server mount. One signed CommonJS module per
 * plugin, served through the same immutable plugin routes as web compositions.
 */
export interface PoNativeComposition {
  id: string;
  scope: PoApiScope;
  revision: number;
  manifestUrl: string;
  rawAssetBaseUrl: string;
  localeCatalogs?: PoWebComposition['localeCatalogs'];
  /** `[pluginId, modulePath]` for each plugin of this mount that built; the shell loads each on its own. */
  pluginEntries: [string, string][];
  /** Shared host UI entry in the same signed generation; absent on legacy hosts. */
  uiEntry?: string;
  channels: string[];
  /** The `poNative.pluginId` values resolved for this mount; the shell installs only these. */
  plugins: string[];
}

/** Canonical public prefix. Scope selection never falls through to a parent. */
export function poApiMountPath(mount: PoApiMount & { workspaceId?: string }): string {
  if (mount.scope === 'host') return '/api/plugins';
  if (mount.scope === 'workspace') return `/api/workspaces/${encodeURIComponent(mount.workspaceId)}/plugins`;
  if (!mount.workspaceId) throw new Error('A session API path requires its workspace identity.');
  return `/api/workspaces/${encodeURIComponent(mount.workspaceId)}/sessions/${encodeURIComponent(mount.sessionId)}/plugins`;
}

/** Scope addressed by a public WebSocket upgrade. */
export type PoSocketMount =
  | { scope: 'host' }
  | { scope: 'workspace'; workspaceId: string }
  | { scope: 'session'; workspaceId: string; sessionId: string };

/** Only canonical resource paths may select a protocol listener. */
export function parsePoSocketPath(pathname: string): PoSocketMount | undefined {
  if (pathname === '/api/ws') return { scope: 'host' };
  const match = /^\/api\/workspaces\/([^/]+)(?:\/sessions\/([^/]+))?\/ws$/u.exec(pathname);
  if (!match) return undefined;
  try {
    const workspaceId = decodeURIComponent(match[1]);
    return match[2] === undefined
      ? { scope: 'workspace', workspaceId }
      : { scope: 'session', workspaceId, sessionId: decodeURIComponent(match[2]) };
  } catch {
    return undefined;
  }
}

/** The segment an API is mounted under, below this prefix. */
export const PO_API_ROUTE_PREFIX = '/api/plugins';
/**
 * Path pattern for mounted package API routes across host, workspace, and
 * session scopes. Shared between the HTTP listener and client API path tests.
 */
export const PO_PACKAGE_API_PATH_PATTERN =
  /^\/api(?:\/workspaces\/([^/]+)(?:\/sessions\/([^/]+))?)?\/(?:plugins\/([^/]+)|settings)(?:\/(.*))?$/u;
/** Selects the hub API bundle that owns the named cockpit session. */
export const PO_HUB_API_SESSION_QUERY_PARAM = 'hubSession';

export {
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_ACCESS_HEADER,
  PO_API_PEER_ADDRESS_HEADER,
  PO_API_CALLER_HEADERS,
  poApiCallerFrom,
  poSessionStarterFrom,
  parsePoSessionStarter,
  type PoApiCallerStepUp,
  type PoApiCallerAccess,
  type PoApiCaller,
  type PoSessionStarter,
} from './packageApiCaller';
export type { PoFederationCaller } from './packageApiCaller';

/**
 * A browser-reachable OAuth redirect the host serves on its own listener.
 *
 * A package brokering third-party OAuth cannot use a loopback redirect when the
 * operator's browser is on another machine: `127.0.0.1` resolves to whichever
 * machine the browser runs on. The host owns a listener that is reachable from
 * wherever the cockpit is being used, so it lends that instead of the package
 * opening a port of its own.
 */
export interface PoOAuthRedirect {
  /** Absolute URL to register as the redirect target, already origin-correct. */
  readonly redirectUri: string;
  /**
   * Accept redirects carrying this state. Must complete before the
   * authorization URL is surfaced, or the redirect races its own reservation.
   */
  reserve(state: string, timeoutMs?: number): Promise<void>;
  /** The client must validate the RFC 9207 issuer against its discovery metadata before exchanging the code. */
  wait(state: string, timeoutMs?: number): Promise<{ code: string; state: string; iss?: string }>;
  /** Drops a reservation whose flow ended without a redirect. */
  cancel(state: string): void;
}

/** Synchronous per-device exclusion across media APIs mounted at different scopes. */
export interface PoHostMediaArbitration {
  register(busy: () => boolean, deviceId: () => string | undefined): () => void;
  available(busy: () => boolean, deviceId: string): boolean;
}

/** One host's paired agent registrations, shared across its host and session mounts. */
export interface PoPeerAgentRegistry {
  register(sessionId: string, agent: { fetch(request: Request): Promise<Response> }, hubToken: string): () => void;
  get(sessionId: string): { fetch(request: Request): Promise<Response>; hubToken: string } | undefined;
}

/** One agent that edits files: a hub session or an in-process child run. */
export interface PoEditPresenceAgent {
  /** `session:<id>` or `run:<runId>`. Unique across the host. */
  readonly key: string;
  /** Read when a note is rendered, so a name registered after the edit still shows. */
  readonly label: () => string;
  /** Hub session id other agents can reach with intercom. */
  readonly contact: string;
  readonly isLive: () => boolean;
}

export interface PoEditPresenceEntry {
  readonly agent: PoEditPresenceAgent;
  /** `@file` tag of the bytes this agent's last successful edit or write left behind. */
  readonly tag: string;
  readonly at: number;
}

/** Last successful edits, keyed by canonical file path then agent key. */
export type PoEditPresenceLedger = Map<string, Map<string, PoEditPresenceEntry>>;

/** Workspace-owned file presence. Only file overlap grants an unrelated session contact. */
export interface PoEditPresence {
  /** Records a touch and returns other live editors of this canonical file. */
  touch(file: string, agent: PoEditPresenceAgent): readonly PoEditPresenceEntry[];
  record(file: string, entry: PoEditPresenceEntry): void;
  forget(agentKey: string): void;
  canCommunicate(sourceSessionId: string, targetSessionId: string): boolean;
  clear(): void;
}

export const PO_OAUTH_REDIRECT_SERVICE = 'po/oauth-redirect';
export const PO_OAUTH_REDIRECT_CONTRACT = defineServiceContract<() => PoOAuthRedirect | undefined>()(
  PO_OAUTH_REDIRECT_SERVICE,
  {
    scope: 'host',
    description: 'Borrow the cockpit OAuth redirect endpoint instead of opening a port of its own.',
  },
);

export const PO_EDIT_PRESENCE_SERVICE = 'po/edit-presence';
export const PO_EDIT_PRESENCE_CONTRACT = defineServiceContract<PoEditPresence>()(PO_EDIT_PRESENCE_SERVICE, {
  scope: 'workspace',
  description: 'Record and read which sessions are editing which files in a workspace.',
});

/** Why shareFile rejects while the host has no public tunnel origin. */
export const PO_SHARE_FILE_REMOTE_OFF_MESSAGE =
  'Remote access is off, so Po cannot share files with remote MCP servers. Turn it on and retry.';

/**
 * A file published at a short-lived public tunnel URL: 10 minutes, 3 downloads, and gone
 * when the tunnel revision changes. Call revoke as soon as the consumer is done with it.
 */
export interface PoSharedFile {
  /** Bearer link; never log or persist it. */
  url: string;
  fileName: string;
  mimeType: string;
  size: number;
  /** Expiry as epoch milliseconds. */
  expiresAt: number;
  maxDownloads: number;
  /** Idempotent. */
  revoke(): void;
}

/** Server-only admission for a registered file. Never construct this from browser input.
 * The opener must revalidate ownership, containment, symlinks and registered identity
 * on every call. Core pins identity again and bounds streaming to the admitted size.
 */
export interface PoOpenedRegisteredFile {
  identity: string;
  size: number;
  /** Single-use bounded stream. Ending or cancelling closes the opened resource. */
  stream(): ReadableStream<Uint8Array>;
  close(): Promise<void>;
}

export interface PoRegisteredFile {
  fileName: string;
  open(): Promise<PoOpenedRegisteredFile>;
}

/** What the host tells an API about itself when it starts. */
export interface PoApiContext {
  scope: PoApiScope;
  /** Installed CLI release and its catalog. Absent on hosts that do not ship the CLI. */
  distribution?: PoInstalledDistribution;
  /** Descriptive inventory of this exact published web mount. No plugin runtime values. */
  clientPlugins?: PoClientPluginInventory;
  /** Stable, opaque workspace id, shared by every session and member checkout of the workspace. */
  workspaceId?: string;
  /** Internal scope kind when this mount serves a session-scoped workspace rather than an ordinary workspace. */
  readonly workspaceKind?: 'session';
  /**
   * The admitted workspace root for a workspace mount. For a session mount it is the checkout
   * the session runs in; read sessionContext for both roots. Absent from host mounts.
   */
  workspaceRoot?: string;
  /** The session's baseline context; present on session mounts whose host knows its workspace. */
  sessionContext?: PoSessionContext;
  /** Explicit host home, never selected by a remote request. */
  homeDirectory?: string;
  /** The session this host serves; absent for a hub-scoped API. */
  sessionId?: string;
  /** Who started the session this host serves, recorded by the host. Absent for a local or unattributed start. */
  startedBy?: PoSessionStarter;
  /** The session's working directory; absent for a hub-scoped API. */
  cwd?: string;
  /** Session environment admitted by the server, never supplied by remote clients. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Shared only with child processes in this session, never with remote API clients. */
  internalToken?: string;
  /** Shared only with the cockpit hub for privileged cross-session coordination. */
  hubToken?: string;
  /**
   * Resolves a hub-issued opaque repository id to an admitted canonical root.
   * Hub APIs must never accept a browser-supplied filesystem path instead.
   */
  resolveRepository?(repositoryId: string): string | undefined;
  /** Reads the admitted repository's sync projection without exposing its state path. */
  readRepositorySync?(
    repositoryId: string,
  ): Promise<PoRepositorySyncView | undefined> | PoRepositorySyncView | undefined;
  /** Admitted workspaces available to this mount. */
  repositories?(): readonly { id: string; name: string; path: string; active: boolean }[];
  /** Publish a successful config write to the owning mount's refresh lifecycle. */
  configurationChanged?(): void;
  /**
   * Borrows the hub's OAuth redirect surface. Undefined when the hub cannot
   * currently serve one, in which case the package keeps its own behaviour.
   */
  oauthRedirect?(): PoOAuthRedirect | undefined;
  /** Canonical in-process lifecycle for sessions created by this host. */
  sessionService?: PoHubSessionService;
  /** Host-bound, authenticated inter-session event endpoint for this session. */
  sessionCommunication?: PoSessionCommunicationEndpoint;
  /** Same-process events shared by session APIs and hub channels. */
  directEvents?: PoDirectEventBus;
  /**
   * Publishes this session's activity line to every page's rail; undefined clears it.
   * Session mounts only. The last publisher wins.
   */
  publishActivity?(activity: PoSessionActivity | undefined, source?: string): void;
  /** Replaces the workflow runs the rail lists under this session. Session mounts only. */
  publishWorkflows?(workflows: readonly PoSessionWorkflow[]): void;
  /**
   * Publishes this session's per-source ask count to the session summary; 0 clears the source.
   * Session mounts only.
   */
  publishAsks?(count: number, source: string): void;
  /**
   * Publishes this session's independent Voice presence to the rail; undefined clears it.
   * Session mounts only. Setting Live atomically clears Live presence on any other session.
   */
  publishVoicePresence?(presence: PoSessionVoicePresence | undefined): void;
  /**
   * Publishes this session's own summary to the peers that may message it and keeps it on the session's record,
   * so it survives a restart. Trimmed and cut to one short line; undefined or empty clears it. Session mounts only.
   */
  publishSummary?(summary: string | undefined): void;
  /**
   * Publishes or clears this session's own member-set status (busy flag and short line) and persists it on its record.
   * Session mounts only.
   */
  publishStatus?(
    input: { text?: string; busy?: boolean } | undefined,
  ):
    | { status: PoSessionMemberStatus | null; persisted: boolean }
    | Promise<{ status: PoSessionMemberStatus | null; persisted: boolean }>;
  /** Host coordination for this session. Every method refuses a non-coordinator. */
  coordination?: PoSessionCoordination;
  /** Trusted in-process dispatch to an explicitly selected mounted API. No browser authentication is performed here. */
  requestApi?(
    mount: PoApiMount,
    basePath: string,
    request: Request,
    transport?: Pick<PoHubSessionApiRequest, 'resolveMediaRegistration'>,
  ): Promise<Response>;
  /** Present only on a session mounted by an authenticated Desktop host. */
  computerUse?: PoComputerUseSessionAccess;
  /** Desktop's macOS privacy permissions; present on hub mounts only when Desktop hosts this server. */
  desktopPermissions?: {
    /** A `change` asks macOS for a permission and needs the step-up computer-use activation needs. */
    authorize(headers: Headers, change: boolean): boolean;
    /** The permission states, after asking macOS for `permission` when it is set. */
    request(permission?: string): Promise<unknown>;
  };
  /** Deliver a typed method to the channel serving a session this mount reaches, retaining the caller's connection identity. */
  receiveChannel?(sessionId: string, frameType: string, payload: unknown, connectionId: string): boolean;
  /**
   * Tells connected clients this mount's `name` data changed, so they fetch it again instead of polling.
   * Scoped by the mount: `host:<name>` on the host mount, `workspace:<id>:<name>` on a workspace mount.
   */
  bumpRevision?(name: string): void;
  /** Sets a live session's undecided approval count on its rail card; 0 clears it. Host mount only. */
  setSessionPendingApprovals?(sessionId: string, count: number, options?: { readonly durableDormancy?: boolean }): void;
  /** Host-owned replay evidence, supplied only on the host mount. Never exposed to browsers or agents. */
  requestReceipts?: PoRequestReceipts;
  /** Canonical display names for declared clients, never an authorization directory. */
  clientDevices?: PoClientDeviceRegistry;
  /** One host's per-device media activity, shared across host and session scopes. */
  mediaArbitration?: PoHostMediaArbitration;
  /** One host-wide heavy-job budget, not a separate budget for every session. */
  executionBudget?: PoHostExecutionBudget;
  /** Paired agents belonging to this host only. */
  peerAgents?: PoPeerAgentRegistry;
  /**
   * Publishes a file from this session's cwd or attachments at a short-lived tunnel URL.
   * Session mounts only; rejects with PO_SHARE_FILE_REMOTE_OFF_MESSAGE while remote access is off.
   * The host asks no consent: the caller must obtain it before passing the URL on.
   */
  shareFile?(path: string, label: string): Promise<PoSharedFile>;
  /** Trusted in-process registered-file admission, separate from ordinary capped shareFile. */
  shareRegisteredFile?(file: PoRegisteredFile): Promise<PoSharedFile>;
  /**
   * This server's loopback origin, such as `http://127.0.0.1:4242`. Throws until the listener is up,
   * so read it when serving a request, not at start.
   */
  serverOrigin?(): string;
  onNotice(message: string): void;
}

/** What a coordinator session may ask its host to do. The host binds it to the calling session. */
export interface PoSessionCoordination {
  /** Validate scope and reserve a shared coordinator start before remote admission. Returns the workspace ID. */
  reserveRemoteStart?(request: {
    name: string;
    brief: string;
    workspaceId?: string;
    attemptId: string;
  }): Promise<string>;
  /**
   * Starts a session with no parent link and sends `brief` as its first prompt. Defaults to the caller's workspace.
   * Only a home coordinator may target another admitted, uncoordinated workspace. The hourly limit still applies.
   * A committed creation whose initial prompt failed returns its id and promptError. Never retry creation blindly.
   * `goal` is true when the session took the brief as its goal, false when it read it as an ordinary prompt.
   */
  startSession(request: {
    name: string;
    brief: string;
    workspaceId?: string;
  }): Promise<{ sessionId: string; promptError?: string; goal?: boolean }>;
  /**
   * Publishes or clears the calling incumbent coordinator's own workspace decisionBoundary.
   * Target workspace is derived strictly host-side from the authenticated calling session.
   */
  setDecisionBoundary?(request: { decisionBoundary: string | null; expectedRevision?: number }): Promise<{
    workspaceId: string;
    decisionBoundary: string | null;
    decisionBoundaryRevision: number;
    decisionBoundaryAuthor?: { readonly kind: 'owner' } | { readonly kind: 'member'; readonly sessionId: string };
  }>;
}

/** One accepted WebSocket on a public route. Text frames arrive as strings, binary frames as bytes. */
export interface PoApiSocket {
  readonly isOpen: boolean;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: string | Uint8Array) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
}

/**
 * Routes the host serves without its own token, for a client that holds a package-issued token instead.
 * Global scope only. The host calls `authenticate` before `fetch` or `upgrade` and answers 401 when it
 * returns false, so a handler is never reached unauthenticated. Requests must also come from a loopback
 * peer and Host, carry no Origin or a `chrome-extension://` one, and never arrive through the tunnel.
 */
export interface PoApiPublicRoutes {
  /** Path prefixes below the base path, such as `/extension`; each starts with `/`. */
  readonly paths: readonly string[];
  authenticate(request: Request): boolean | Promise<boolean>;
}

/**
 * One running surface. The host strips the mount prefix before calling, so
 * routes are declared relative ('/runners/:id/log') and a package never
 * repeats where it was mounted.
 */
export interface PoApiHandler {
  /** Member and transport capabilities are bound by the host, never reconstructed from this Request. */
  fetch(
    request: Request,
    admittedMember?: PoSessionStarter,
    transport?: Pick<PoHubSessionApiRequest, 'voiceAuthority' | 'resolveMediaRegistration'>,
  ): Response | Promise<Response>;
  /** Accepts a WebSocket upgrade on a public route; the host has already authenticated it. */
  upgrade?(request: Request, socket: PoApiSocket): void;
  /** Freeze new work and collect cleanup acknowledgements before the generation withdraws. */
  retire?(options: { readonly deadlineAtMs: number; readonly reason: string }): Promise<void>;
  close(): void;
}

export interface PoApi {
  /** Segment under /api/plugins/; globally unique across loaded packages. */
  basePath: string;
  /** Routes served without the host token; accepted for host-scope packages only. */
  publicRoutes?: PoApiPublicRoutes;
  start(context: PoApiContext): PoApiHandler;
}
