import {
  AsyncContext,
  HostCrypto,
  HostNetwork,
  HostProcess,
  RuntimeMetrics,
  type PoAsyncContextService,
  type PoHostCryptoService,
  type PoHostNetworkService,
  type PoHostProcessService,
  type PoRuntimeMetricsService,
} from '@agimon-ai/po-contract';
import { type PoClientMetadata, poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import type { CallerAccess } from '@agimon-ai/po-core/packageApi';
import {
  PO_API_CALLER_ACCESS_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_HEADERS,
  PO_API_CALLER_FEDERATION_HEADER,
  type PoFederationCaller,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  PO_API_PEER_ADDRESS_HEADER,
  parsePoSocketPath,
} from '@agimon-ai/po-core/packageApi';
import {
  COMPLETION_SPAN_MIN_BYTES,
  COMPLETION_SPAN_MIN_DURATION_MS,
  contentClass,
} from '@agimon-ai/po-core/packageApiServer';
import { accountRelayHttpRoute, type AccountRelayPrincipal, type AccountRelayScope } from '@agimon-ai/po-core/protocol';
import { createTextLink, type ProtocolLink } from '@agimon-ai/po-core/protocolTransport';
import { observe, type ServerTelemetry } from '@agimon-ai/po-core/serverTelemetry';
import {
  isPublicSessionMcpRoute,
  isSessionMcpHostRoute,
  isSessionMcpPhoneRoute,
} from '@agimon-ai/po-core/sessionMcpContract';
import type { HubFederationPlatform } from '@agimon-ai/po-federation';
import { remoteChatRoute } from '@agimon-ai/po-session/access';
import { WebSecurityCrypto, type WebSecurityCryptoInput } from '@agimon-ai/po-web-security/node';
import { Effect, Option, Path, Result, type Scope } from 'effect';
import { Base64, Base64Url } from 'effect/encoding';
import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';

import { TAILCAT_ORIGIN } from '../../constants/remoteContract';
import {
  DEVICE_COOKIE,
  REMOTE_API_ROUTE,
  REMOTE_CHANNEL_ROUTE,
  REMOTE_HTTP_ROUTE,
  STEP_UP_HEADER,
} from '../../constants/remoteContract';
import type { TunnelAvailability, TunnelConfig, TunnelLauncher, TunnelStartResult } from '../../types/remoteContract';
import type { DevProxyTransport } from '../devProxyForward';
import { isDevProxyPath, parseProxyPath } from '../devProxyPolicy';
import { registerDevProxyRoutes } from '../devProxyRoutes';
import { relayDevProxySocket, type DevProxySocketFactory } from '../devProxySocket';
import type { DevProxyStoreAsync } from '../devProxyStore';
import { createDefaultHubFederation } from '../hubFederation';
import { lanOrigin, type LanTlsOptions, prepareLanTls } from '../lanTls';
import type { LoopbackProbe } from '../loopbackAddress';
import { type PrivateRelayOptions, validatePrivateRelay } from '../privateRelay';
import {
  createPublicFileShares,
  openPinned,
  PUBLIC_FILE_SHARE_PREFIX,
  resolveShareable,
  type PublicFileShareFileSystem,
  type PublicFileShares,
} from '../publicFileShares';
import {
  createPublicOAuthRedirects,
  PUBLIC_OAUTH_CALLBACK_PATH,
  type PublicOAuthRedirects,
} from '../publicOAuthRedirects';
import { createRemoteAccess, type RemoteAccess } from '../remoteAccess';
import { createRemoteAccessRouter, type RemoteAccessRouter, type RemoteTransport } from '../remoteAccessRouter';
import { isTailscaleServeHostname } from '../remoteAccessSettings';
import { federationAuthority, type RemoteAccessStoreAsync } from '../remoteAccessStore';
import { concatBytes, decoder, frameBytes, utf8 } from '../remoteBytes';
import {
  cloudRelayAllowed,
  isLanNativeRoute,
  isPrivateRelayRoute,
  isPublicPairingRoute,
  isProxyRoute,
  proxyPublicOrigin,
  LAN_SOCKET_PATH,
  originVerdict,
  PRIVATE_RELAY_PROTOCOL_ROUTE,
  type GuardListener,
  localOriginPolicy,
} from '../remoteGuardPolicy';
import {
  acquireRemoteRunEffect,
  acquireRemoteTimer,
  type RemoteRunEffect,
  type RemoteTimer,
  standaloneRunEffect,
  standaloneTimer,
} from '../remoteJobs';
import { ownDeviceRemoteRoute } from '../remoteRouteAccess';
import { registerRemoteRoutes } from '../remoteRoutes';
import { createTailcatPeers } from '../tailcatPeers';
import type { TailcatFileSystem, TailcatSpawnProcess } from '../tailcatPeers/type';
import {
  type CommandResult,
  createTunnelLauncher,
  detectTailscaleHostname,
  findTailcat,
  forgetTailcatKey,
  type NamedTunnelMonitorOptions,
  type ProbeResult,
  probeRemoteOrigin,
  reapStaleTunnel,
  remoteOriginFailure,
  resolveTunnelBinary,
  type TunnelFileSystem,
  type TunnelSpawnProcess,
  type TunnelSyncFileSystem,
} from '../tunnelProcess';
import { isQuickTunnelHost, stepUpActionFor } from '../webauthnPolicy';
import { createBrowserEnrollment } from './browserEnrollment';
import { cloudExchanges, type CloudExchange } from './cloudExchanges';

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const PROTOCOL_ADMISSION_TIMEOUT_MS = 10_000;
const MAX_PROTOCOL_FIRST_FRAME_BYTES = 8 * 1024;
const TUNNEL_HEADERS_TIMEOUT_MS = 5_000;
const TUNNEL_REQUEST_TIMEOUT_MS = 10_000;
const TUNNEL_CONNECTION_LIMIT = 64;
const TUNNEL_REQUESTS_PER_SOCKET = 100;
const SEALED_HTTP_VERSION = 1;
const INTERNAL_ORIGIN = 'http://po.local';
const SERVE_SELF_TEST_TIMEOUT_MS = 15_000;
const HTTP_ERROR_MIN = 400;
/**
 * The relay carrier's streamed form of a sealed request. This header holds the sealed envelope `{v, n, c}` whose
 * plaintext is the inner request's JSON (v, method, target, headers, no body), sealed with the device's HTTP channel
 * exactly as in the sealed gateway; the outer request body is the inner body. It must fit, with the other headers,
 * inside the carrier's 16 KiB metadata record.
 */
const RELAY_REQUEST_HEADER = 'x-po-relay-request';
const MAX_RELAY_REQUEST_HEADER_BYTES = 12 * 1024;
/**
 * Set to `1` by the host, overriding any handler value, on every streamed response the sealed gateway dispatched: the
 * device cookie and HTTP channel were proven and the guards ran, so even a step-up 401 is the application's answer.
 * A response without it, such as a closed route or a lost device, came from the relay layer and is not.
 */
const RELAY_RESPONSE_HEADER = 'x-po-relay-response';
/**
 * Selects the live protocol on `PRIVATE_RELAY_PROTOCOL_ROUTE`. Its value is the socket path the protocol would have
 * been upgraded on, and only `LAN_SOCKET_PATH` is served. The host answers `1` in the same header once it admitted the
 * stream, so a client can tell a live protocol from a relay-level refusal.
 */
const RELAY_PROTOCOL_HEADER = 'x-po-relay-protocol';
/** What a client too slow to read may leave queued for it, before it is closed. */
const MAX_PROTOCOL_QUEUED_BYTES = 8 * 1024 * 1024;

function sendProtocolFrame(client: RemoteWebSocket, data: string | Uint8Array): void {
  if (client.readyState !== client.OPEN) return;
  if (
    client.bufferedAmount + (typeof data === 'string' ? utf8.encode(data).length : data.byteLength) >
    MAX_PROTOCOL_QUEUED_BYTES
  ) {
    client.close(1008, 'slow consumer');
    return;
  }
  client.send(data);
}
const FRAME_LENGTH_BYTES = 4;
const SEALED_HTTP_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
/** HMAC-authenticated peer routes are the only non-device tunnel APIs. */
const SESSION_PEER_ROUTES: readonly string[] = Object.freeze([
  '/api/plugins/session-peer/inbox',
  '/api/plugins/session-peer/control',
]);
const VOICE_PEER_ROUTES: readonly string[] = Object.freeze([
  '/api/plugins/voice/peer',
  '/api/plugins/voice/peer-ownership',
  '/api/plugins/voice/peer-media',
  '/api/plugins/voice/peer-agent',
]);
/** The one public file share shape: a 256-bit base64url token and nothing after it. */
const PUBLIC_FILE_SHARE_ROUTE = /^\/mcp-file\/([A-Za-z0-9_-]{43})$/u;
/** Everything under this name is reserved for shares, so a near miss never reaches another route. */
const PUBLIC_FILE_SHARE_NAMESPACE = PUBLIC_FILE_SHARE_PREFIX.slice(0, -1);

/** The local cockpit's proxy to other hubs, matched decoded and case-blind so no spelling slips through. */
function isHostProxyPath(path: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path).toLowerCase();
  } catch {
    return true; // A path that does not decode is refused rather than guessed at.
  }
  return decoded === '/hosts' || decoded.startsWith('/hosts/');
}
const FORBIDDEN_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'cookie',
  'forwarded',
  'host',
  'origin',
  'transfer-encoding',
  'upgrade',
  'x-po-token',
  'x-po-desktop',
  ...PO_API_CALLER_HEADERS,
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
]);

interface SealedHttpRequest {
  v: number;
  method: string;
  target: string;
  headers: Array<[string, string]>;
  body?: string;
}

function sealedRequest(value: unknown, enrollment = false): SealedHttpRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const request = value as Partial<SealedHttpRequest>;
  if (
    request.v !== SEALED_HTTP_VERSION ||
    typeof request.method !== 'string' ||
    !SEALED_HTTP_METHODS.includes(enrollment ? request.method.toUpperCase() : request.method) ||
    typeof request.target !== 'string' ||
    !request.target.startsWith('/') ||
    request.target.startsWith('//') ||
    // oxlint-disable-next-line no-control-regex -- Refuse normalization and authority escapes before dispatch.
    /[\\#\u0000-\u0020]/u.test(request.target) ||
    !Array.isArray(request.headers) ||
    !request.headers.every(
      (header) => Array.isArray(header) && header.length === 2 && header.every((part) => typeof part === 'string'),
    ) ||
    (request.body !== undefined && typeof request.body !== 'string')
  )
    return undefined;
  const parsed = new URL(request.target, INTERNAL_ORIGIN);
  // Keep strict canonical spelling for the general gateway. Enrollment only ever dispatches
  // two normalized targets; even nested channel/request calls go to its explicit 403 gate.
  if (enrollment && parsed.origin === INTERNAL_ORIGIN)
    return {
      ...request,
      method: request.method.toUpperCase(),
      target: parsed.pathname + parsed.search,
    } as SealedHttpRequest;
  if (
    parsed.origin !== INTERNAL_ORIGIN ||
    parsed.pathname + parsed.search !== request.target ||
    parsed.pathname === REMOTE_HTTP_ROUTE ||
    parsed.pathname === REMOTE_CHANNEL_ROUTE
  )
    return undefined;
  return request as SealedHttpRequest;
}

function decodedBody(value: string | undefined): Uint8Array<ArrayBuffer> | undefined {
  if (value === undefined) return new Uint8Array(0);
  if (!/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/u.test(value)) return undefined;
  const body = Result.getOrUndefined(Base64.decode(value));
  if (body === undefined || Base64.encode(body) !== value) return undefined;
  const copy = new Uint8Array(new ArrayBuffer(body.byteLength));
  copy.set(body);
  return copy;
}

interface ListenerBindings {
  listener: GuardListener;
  /** Set on the private-network listener's own requests: they meet a shorter route list than the tunnel's. */
  lan?: true;
  /** Set only by `fetchPrivateRelay`: the same short route list as the private network's, and the one place a stream is admitted. */
  privateRelay?: true;
  /** Set on requests Tailscale Serve proxied in: no raw federation, and Cloudflare's client-IP header means nothing. */
  serve?: true;
  /** Set on the Tailcat listener: the private network's route list, plus federation that carries a host proof or envelope. */
  tailcat?: true;
  /** The relay request's path as the carrier spelled it, standing in for the socket's raw URL. */
  rawPath?: string;
  incoming?: RemoteIncomingMessage;
  sealedDeviceId?: string;
  /** Whether the sealed gateway verified a step-up for this re-dispatched request. */
  sealedStepUp?: 'verified' | 'not-required';
}

/** Only public exposure intent is durable. Credentials and pairing state never belong here. */
export interface TunnelIntent {
  hostname: string;
  closesAt?: number;
}

export type { LanTlsOptions } from '../lanTls';
export type { PrivateRelayOptions } from '../privateRelay';

/** A Cloud account the composition root matched to this computer's saved link. */
export type CloudRelayCaller = AccountRelayPrincipal;

export interface RemoteRuntimeOptions {
  readonly asyncContext: PoAsyncContextService;
  readonly hostCrypto: PoHostCryptoService;
  readonly webSecurityCrypto?: WebSecurityCryptoInput;
  readonly path: Path.Path;
  readonly runtimeMetrics?: PoRuntimeMetricsService;
  readonly hostProcess?: Pick<PoHostProcessService, 'pid' | 'platform' | 'kill' | 'onExit'>;
  readonly hostNetwork?: Pick<PoHostNetworkService, 'resolvePublic4' | 'pinnedFetch'>;
  readonly remoteAccessStore: RemoteAccessStoreAsync;
  readonly devProxyStore: DevProxyStoreAsync;
  readonly loopbackProbe?: LoopbackProbe;
  readonly devProxyTransport?: DevProxyTransport;
  readonly createRemoteServer?: RemoteServerFactory;
  readonly createWebSocketServer?: RemoteWebSocketServerFactory;
  readonly createWebSocket?: DevProxySocketFactory;
  readonly tunnelFs?: TunnelFileSystem;
  readonly tunnelSyncFs?: TunnelSyncFileSystem;
  readonly tunnelSpawnProcess?: TunnelSpawnProcess;
  readonly tunnelRunCommand?: (binary: string, args: string[]) => Promise<CommandResult>;
  readonly tailcatFs?: TailcatFileSystem;
  readonly tailcatSpawnProcess?: TailcatSpawnProcess;
  readonly tailcatFetch?: (input: URL | string, init?: RequestInit) => Promise<Response>;
  readonly tunnelFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly frontendFetch?: (input: URL | string, init?: RequestInit) => Promise<Response>;
  readonly publicFileShareFs?: PublicFileShareFileSystem;
  /** Resolve the complete binding, epoch, and admission against current host authority. */
  accountRelayScope?(caller: AccountRelayPrincipal): AccountRelayScope | undefined;
  accountRelayGrant?(request: Request): Promise<Response>;
  accountRelayStop?(): Promise<void>;
  bootId?: string;
  /**
   * Opt-in private-network exposure: an HTTPS listener on one private interface instead of the tunnel.
   * While set, remote access never starts a tunnel and has no public origin. Absent by default.
   */
  lanTls?: LanTlsOptions;
  /**
   * Opt-in outbound relay through the hosted Cloud broker: no listener, no tunnel, no public origin. Excludes
   * `lanTls`. Requests arrive from the composition root's authenticated carrier through `fetchPrivateRelay`.
   */
  privateRelay?: PrivateRelayOptions;
  /** Owner-only setup. Never called for requests arriving from another device. */
  persistedIntent?: (transport: 'relay' | 'tunnel') => Promise<boolean>;
  privateRelaySetup?: {
    state(): { linked: boolean; origin?: string; org?: string; host?: string; subject?: string };
    /** A device code: the person opens `url` in Po Cloud and checks it shows `userCode`. */
    unlink?(): Promise<void>;
    start(origin: unknown, name?: unknown): Promise<{ url: string; userCode: string; expiresAt: number }>;
    finish(): Promise<'pending' | 'linked'>;
    carrier(): PrivateRelayOptions;
  };
  liveActivityReaches?: import('../remoteAccess').RemoteAccessOptions['liveActivityReaches'];
  /** Fired after durable commit, including token rotation. Never carries a client status. */
  onLiveActivityEnrolled?: import('../remoteRoutes').RemoteRoutesOptions['onLiveActivityEnrolled'];
  homeDirectory: string;
  /** Host-admitted environment, read for PO_HOME. */
  environment?: Readonly<Record<string, string | undefined>>;
  registrationToken: string;
  bundleTrust(): { publicKey: string; revision: number } | undefined;
  /** Signs `po/host-channel-key/v1` fields with the shell signer, for native device reconnects. */
  attestHost?: (fields: readonly string[]) => string | undefined;
  onNotice(message: string): void;
  /** The cohosted issuer resolves a one-use identity proof, never an account signing key. */
  pairingAccount?: import('../remoteRoutes').RemoteRoutesOptions['pairingAccount'];
  /** Auth-owned public routes only, when this issuer is the tunnel origin. Never uses the host-token forwarder. */
  publicAuth?: {
    issuer(): string | undefined;
    fetch(request: Request): Promise<Response>;
  };
  /** The listener to which a sealed, authenticated request is forwarded. */
  forward(request: Request): Promise<Response>;
  /** Destination verifier, composed with the hub's local pins and current issuer feed. */
  federation?: {
    verify(request: Request): Promise<PoFederationCaller | undefined>;
    /** What a paired device is on this host. Absent stamps nothing, as on a personal host. */
    callerAccess?(deviceId: string, verified?: PoFederationCaller): CallerAccess;
    /** The team this host admits right now. */
    team?(): import('@agimon-ai/po-core/packageApi').HostTeam | 'loading' | undefined;
    federationHost?: () => { hostId: string; hostPublicKey: string; enrollmentGeneration?: number } | undefined;
    enrollAccount?: import('../remoteRoutes').RemoteRoutesOptions['enrollAccount'];
    claimAccount?: import('../remoteRoutes').RemoteRoutesOptions['claimAccount'];
    unlinkAccount?: import('../remoteRoutes').RemoteRoutesOptions['unlinkAccount'];
    bindAccountDevice?: import('../remoteRoutes').RemoteRoutesOptions['bindAccountDevice'];
  };
  federationPlatform?: HubFederationPlatform & import('../hubFederation/execution').ExecutionRollout;
  runFederationEffect?: RemoteRunEffect;
  /** Hands a paired device's relayed Chord link to the protocol host, as an upgrade at `pathname` would. */
  acceptProtocol(
    pathname: string,
    link: ProtocolLink,
    deviceId: string,
    client?: PoClientMetadata,
    /** Set on a team host: who the device's person is there. Absent on a personal host. */
    access?: Exclude<CallerAccess, 'refused' | undefined>,
    /** Only device-key sessions have a host-verified iOS or Android pairing. */
    trustedDeviceId?: string,
  ): boolean;
  /**
   * Hands a broker-tagged Cloud stream's chat link to the protocol host, limited to the one session at `pathname`.
   * The caller is the one the composition root matched to the saved link. Absent means Cloud chat is closed.
   */
  acceptCloudChat?(pathname: string, link: ProtocolLink, caller: CloudRelayCaller, client?: PoClientMetadata): boolean;
  onDeviceDropped?: (deviceId: string) => void;
  onStateChanged?: () => void;
  onTunnelIntentChanged?: (intent: TunnelIntent | undefined) => void;
  /** Whether the Po Cloud relay is on, so the owner can bring it back after a restart. Never fires while closing. */
  onRelayIntentChanged?: (on: boolean) => void;
  launchTunnel?: TunnelLauncher;
  /** Opt-in periodic reachability monitoring for named Cloudflare tunnels. Off by default; never restarts. */
  namedTunnelMonitor?: NamedTunnelMonitorOptions & {
    /** Test seam: stands in for the public origin probe used by tunnel monitoring. */
    probe?: (url: string, signal: AbortSignal) => Promise<ProbeResult>;
  };
  /** Test seam: reaches the Tailscale Serve origin from outside for its self-test. */
  probeServe?: (url: string, signal: AbortSignal) => Promise<ProbeResult>;
  /** Test seam: stands in for `tailscale status --json`. */
  detectTailscale?: () => Promise<string | undefined>;
  /** Ports the host itself listens on, which a dev proxy target may never name. */
  reservedPorts?: () => readonly (number | undefined)[];
  /** Records slow, large or failing sealed HTTP exchanges, to attribute heap and event-loop cost. */
  telemetry?: ServerTelemetry;
  /** Keeps a line in the host's audit log when the gateway itself refuses a device its team cannot name. */
  audit?: (entry: import('@agimon-ai/po-core/serverPlugin').PoAuditEntry) => void;
}

export interface RemoteRuntime {
  readonly federationClient?: import('@agimon-ai/po-core').PoFederationClient;
  /** Signed transport for the owned-host Calendar pair; a host binds it as `po/calendar-host-pair`. */
  readonly calendarHostPair?: unknown;
  /** The team this host admits right now: undefined on a personal host, `loading` until it has been read once. */
  team(): import('@agimon-ai/po-core/packageApi').HostTeam | 'loading' | undefined;
  /** What a paired device is on this host: undefined on a personal host, `refused` when a team host cannot name it. */
  callerAccess(deviceId: string): CallerAccess;
  readonly remote: RemoteAccess;
  /** Short-lived public links served by the tunnel listener itself, never forwarded to the hub. */
  readonly fileShares: PublicFileShares;
  /** Public OAuth callback surface served by the tunnel listener itself, never forwarded to the hub. */
  readonly oauthRedirects: PublicOAuthRedirects;
  fetchLocal(request: Request): Promise<Response>;
  requestNetwork?(request: Request): Promise<Response | undefined>;
  networkComposition?(): Promise<{
    network?: {
      hostId: string;
      networkId: string;
      enrollmentGeneration?: number;
      team?: string;
    };
  }>;
  workspaceProviders?(workspaceId: string): Promise<{ providers?: import('@agimon-ai/po-core').FederationProvider[] }>;
  startNetwork?(): Promise<void>;
  executionRequest?(request: import('../hubFederation/execution').ExecutionRequest): Promise<Response>;
  networkPeer?(): Promise<unknown>;
  hostRequests?(): Promise<Omit<import('@agimon-ai/po-core/modelGateway').HostRequests, 'machineName'> | undefined>;
  /** Stable binding for account Vault grants and in-flight operations, not an authorization token. */
  accountVaultIdentity?(): string | undefined;
  /** One signed call to the account's cloud host, such as the shared vault; `undefined` when not enrolled. */
  accountCall?(operation: string, input: unknown, grant?: unknown): Promise<unknown>;
  acceptNetworkRelay?(socket: import('@agimon-ai/po-core/packageApi').PoApiSocket, url: URL): Promise<void>;
  /**
   * Answers one request the relay carrier delivers for a client of this host's private relay. Only the bootstrap
   * routes and the sealed gateway are served, each under the tunnel's own origin, device and step-up rules. The
   * caller authenticates the carrier; nothing here trusts the request's own headers for who sent it.
   */
  fetchPrivateRelay(request: Request): Promise<Response>;
  /**
   * Answers one request from a stream the broker tagged as a Cloud account's. The composition root has already
   * matched `caller` to the saved link; this decides the route on its own, assigns the caller stamps itself and
   * never reads who the caller is from the request. The stream boundary admits one request per stream.
   */
  fetchCloudRelay(request: Request, caller: CloudRelayCaller, requestId?: string): Promise<Response>;
  /** Called after synchronously invalidating the grant or device in accountRelayScope. */
  revokeCloudRelay(reason: string, deviceAdmissionId?: string): void;
  /** Automatically restores only a valid, unchanged named hostname and unexpired deadline. */
  restoreTunnel(intent: TunnelIntent): Promise<{ ok: true } | { ok: false; error: string }>;
  tunnelIntent(): TunnelIntent | undefined;
  /** Re-opens the Po Cloud relay after a restart, only while this computer is still linked. */
  restoreRelay(): Promise<{ ok: true } | { ok: false; error: string }>;
  close(): Promise<void>;
}

export interface RemoteIncomingHeaders {
  readonly host?: string | undefined;
  readonly origin?: string | undefined;
  readonly cookie?: string | undefined;
  readonly 'sec-websocket-protocol'?: string | undefined;
  readonly [header: string]: string | string[] | undefined;
}

export interface RemoteIncomingMessage {
  readonly headers: RemoteIncomingHeaders;
  readonly url?: string | undefined;
  readonly method?: string | undefined;
  readonly socket: { readonly remoteAddress?: string | undefined };
  once(event: 'aborted', listener: () => void): unknown;
  off(event: 'aborted', listener: () => void): unknown;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array | string>;
}

export interface RemoteServerResponse {
  readonly headersSent: boolean;
  readonly destroyed: boolean;
  readonly writable: boolean;
  readonly writableEnded: boolean;
  readonly socket: { readonly writable?: boolean } | null;
  writeHead(
    statusCode: number,
    headers?: Record<string, string | number | string[] | undefined>,
  ): { end(chunk?: string | Uint8Array): unknown };
  write(chunk: Uint8Array | string): boolean;
  end(chunk?: string | Uint8Array): unknown;
  destroy(error?: Error): unknown;
  once(event: 'close' | 'drain', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'close' | 'drain', listener: () => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
}

export interface RemoteUpgradeSocket {
  write(data: string | Uint8Array): unknown;
  end(data?: string | Uint8Array): unknown;
  destroy(): unknown;
}

export type RemoteRequestListener = (request: RemoteIncomingMessage, response: RemoteServerResponse) => void;

export interface RemoteServerTlsOptions {
  readonly cert: string;
  readonly key: string;
  readonly minVersion: 'TLSv1.2';
  readonly handshakeTimeout: number;
}

export interface RemoteHttpServer {
  headersTimeout: number;
  requestTimeout: number;
  maxConnections: number;
  maxRequestsPerSocket: number | null;
  on(
    event: 'upgrade',
    listener: (request: RemoteIncomingMessage, socket: RemoteUpgradeSocket, head: Uint8Array) => void,
  ): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  listen(port?: number, hostname?: string, listeningListener?: () => void): unknown;
  address(): string | { readonly port: number } | null;
  closeAllConnections(): void;
  close(callback?: (error?: Error) => void): unknown;
}

export type RemoteServerFactory = (onRequest: RemoteRequestListener, tls?: RemoteServerTlsOptions) => RemoteHttpServer;

export type RemoteWebSocketData = Uint8Array | Uint8Array[] | ArrayBuffer;

export interface RemoteWebSocket {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array): void;
  send(data: Uint8Array, options: { binary: boolean }, callback: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'message', listener: (data: RemoteWebSocketData, binary: boolean) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Uint8Array) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'message', listener: (data: RemoteWebSocketData) => void): unknown;
}

export interface RemoteWebSocketServerOptions {
  readonly noServer: true;
  readonly maxPayload: number;
}

export interface RemoteWebSocketServer {
  readonly clients: Iterable<Pick<RemoteWebSocket, 'terminate'>>;
  handleUpgrade(
    request: RemoteIncomingMessage,
    socket: RemoteUpgradeSocket,
    head: Uint8Array,
    callback: (client: RemoteWebSocket) => void,
  ): void;
  close(callback?: (error?: Error) => void): void;
}

export type RemoteWebSocketServerFactory = (options: RemoteWebSocketServerOptions) => RemoteWebSocketServer;

async function readBody(request: RemoteIncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = typeof chunk === 'string' ? utf8.encode(chunk) : chunk;
    size += bytes.byteLength;
    if (size > MAX_REQUEST_BYTES) throw new Error('The tunnel request body is too large.');
    chunks.push(bytes);
  }
  return concatBytes(chunks);
}

/** Headers a relayed client may set. Everything else, such as an address claim or a caller stamp, is dropped. */
/** The socket paths a Cloud stream may name: the host protocol a paired device uses, or one session's own chat. */
const CLOUD_CHAT_SOCKET = /^\/api\/workspaces\/[A-Za-z0-9_-]{1,128}\/sessions\/[A-Za-z0-9_-]{1,128}\/ws$/u;
/** Request headers a Cloud stream may pass on. Everything else, any caller stamp included, is dropped. */
const CLOUD_FORWARDED_HEADERS = ['accept', 'content-type', 'range', 'x-po-client-metadata'] as const;
const RELAY_FORWARDED_HEADERS = ['content-type', 'cookie', 'origin', 'user-agent', 'x-po-client-metadata'] as const;

async function readWebBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
  onNotice: (message: string) => void,
): Promise<Uint8Array<ArrayBuffer> | 'too-large'> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch((error: unknown) => {
        onNotice(`request body cancel failed: ${String(error)}`);
      });
      return 'too-large';
    }
    chunks.push(value);
  }
  return concatBytes(chunks);
}

/** What the protocol admission drives, whether the peer is a WebSocket or the relay's framed streams. */
interface ProtocolWire {
  /** One sealed envelope's bytes, as the peer reads them. */
  send(data: Uint8Array): void;
  /** Ends the connection, with the close code and reason where the wire has them. */
  close(code?: number, reason?: string): void;
  /** Delivers each whole frame the peer sends. Returns what stops that. */
  onMessage(listener: (frame: Uint8Array) => void): () => void;
  /** Runs once, with why, when the peer closes or fails. */
  onEnd(listener: (reason: string) => void): void;
}

/**
 * The relay's protocol wire. Each direction is frames: a 4-byte big-endian length, then that many bytes of one sealed
 * envelope. A declared length is checked against `limit` before a byte of the frame is allocated, so a peer cannot
 * make the host reserve memory by lying about it, and a frame cut short by the end of the stream is a failure.
 */
function framedWire(input: {
  body: ReadableStream<Uint8Array>;
  signal: AbortSignal;
  /** The largest frame the peer may send at this position. */
  limit(index: number): number;
  onNotice(message: string): void;
}): { wire: ProtocolWire; response: ReadableStream<Uint8Array> } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let messageListener: ((frame: Uint8Array) => void) | undefined;
  let endListener: ((reason: string) => void) | undefined;
  const reader = input.body.getReader();
  const abort = (): void => shut('client closed');
  const shut = (reason?: string): void => {
    if (closed) return;
    closed = true;
    input.signal.removeEventListener('abort', abort);
    try {
      controller.close();
    } catch {
      reason ??= 'client closed';
    }
    void reader.cancel().catch((error: unknown) => {
      input.onNotice(`framed stream cancel failed: ${String(error)}`);
    });
    if (reason !== undefined) endListener?.(reason);
  };
  const response = new ReadableStream<Uint8Array>(
    {
      start(started) {
        controller = started;
      },
      cancel() {
        shut('client closed');
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: MAX_PROTOCOL_QUEUED_BYTES }),
  );
  const pump = async (): Promise<void> => {
    const header = new Uint8Array(FRAME_LENGTH_BYTES);
    let filled = 0;
    let payload: Uint8Array | undefined;
    let received = 0;
    let index = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          shut(filled === 0 && payload === undefined ? 'client closed' : 'client error');
          return;
        }
        const chunk = value;
        let offset = 0;
        while (offset < chunk.length) {
          if (payload === undefined) {
            const taken = Math.min(FRAME_LENGTH_BYTES - filled, chunk.length - offset);
            header.set(chunk.subarray(offset, offset + taken), filled);
            filled += taken;
            offset += taken;
            if (filled < FRAME_LENGTH_BYTES) continue;
            const length = new DataView(header.buffer).getUint32(0);
            if (length === 0 || length > input.limit(index)) {
              shut('client error');
              return;
            }
            payload = new Uint8Array(length);
            received = 0;
          } else {
            const taken = Math.min(payload.length - received, chunk.length - offset);
            payload.set(chunk.subarray(offset, offset + taken), received);
            received += taken;
            offset += taken;
            if (received === payload.length) {
              const frame = payload;
              payload = undefined;
              filled = 0;
              index += 1;
              messageListener?.(frame);
              if (closed) return;
            }
          }
        }
      }
    } catch (error: unknown) {
      input.onNotice(`framed stream pump failed: ${String(error)}`);
      shut('client error');
    }
  };
  if (input.signal.aborted) shut('client closed');
  else
    input.signal.addEventListener('abort', abort, {
      once: true,
    });
  return {
    response,
    wire: {
      send(data) {
        if (closed) return;
        // A client that stopped reading is closed rather than buffered for without end.
        if (FRAME_LENGTH_BYTES + data.length > (controller.desiredSize ?? 0)) {
          shut('client too slow');
          return;
        }
        const frame = new Uint8Array(FRAME_LENGTH_BYTES + data.length);
        new DataView(frame.buffer).setUint32(0, data.length);
        frame.set(data, FRAME_LENGTH_BYTES);
        controller.enqueue(frame);
      },
      // Told to the admission too, as a socket's `close` event is: a revoked device must not leave its link open.
      close() {
        shut('client closed');
      },
      onMessage(listener) {
        messageListener = listener;
        void pump();
        return () => {
          messageListener = undefined;
        };
      },
      onEnd(listener) {
        endListener = listener;
      },
    },
  };
}

/**
 * The same response with `extra` headers set over its own, and `release` run once when its body ends, fails or is
 * cancelled. A response with no body releases at once. Status and every chunk stream through unchanged. The headers
 * are copied because a fetched response's are read-only.
 */
function releasedWith(response: Response, release: () => void, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  const init = {
    status: response.status,
    statusText: response.statusText,
    headers,
  };
  if (response.body === null) {
    release();
    return new Response(null, init);
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
  return new Response(body, init);
}

function canWrite(response: RemoteServerResponse, signal: AbortSignal): boolean {
  return (
    !signal.aborted &&
    !response.destroyed &&
    response.writable &&
    !response.writableEnded &&
    response.socket?.writable === true
  );
}

function disconnectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'AbortError' ||
    ('code' in error &&
      (error.code === 'ECONNRESET' || error.code === 'EPIPE' || error.code === 'ERR_STREAM_PREMATURE_CLOSE'))
  );
}

async function writeResponse(
  response: RemoteServerResponse,
  result: Response,
  signal: AbortSignal,
  notice: (message: string) => void,
  runEffect: RemoteRunEffect = standaloneRunEffect,
): Promise<void> {
  if (!canWrite(response, signal)) {
    await result.body?.cancel(signal.reason);
    return;
  }
  response.writeHead(result.status, Object.fromEntries(result.headers.entries()));
  if (result.body === null) {
    response.end();
    return;
  }
  if (!canWrite(response, signal)) {
    await result.body.cancel(signal.reason);
    return;
  }
  const reader = result.body.getReader();
  const onAbort = (): void => {
    void reader.cancel(signal.reason).catch(() => notice('Remote response reader cancellation failed.'));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  // Remember which side failed first when tearing down the socket on upstream errors.
  let upstreamError: Error | undefined;
  try {
    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (canWrite(response, signal)) upstreamError = error instanceof Error ? error : new Error(String(error));
        throw error;
      }
      if (chunk.done) {
        if (canWrite(response, signal)) response.end();
        break;
      }
      if (!canWrite(response, signal)) {
        await reader.cancel(signal.reason).catch(() => notice('Remote response reader cancellation failed.'));
        break;
      }
      if (!response.write(chunk.value) && canWrite(response, signal)) {
        const waitForDrain = (resolve: () => void, reject: (error: unknown) => void): (() => void) => {
          const cleanup = (): void => {
            response.off('drain', onDrain);
            response.off('close', onClose);
            response.off('error', onError);
            signal.removeEventListener('abort', onDrainAbort);
          };
          const onDrain = (): void => {
            cleanup();
            resolve();
          };
          const onClose = (): void => {
            cleanup();
            resolve();
          };
          const onError = (error: Error): void => {
            cleanup();
            reject(error);
          };
          const onDrainAbort = (): void => {
            cleanup();
            reject(signal.reason ?? new Error('Aborted'));
          };
          response.once('drain', onDrain);
          response.once('close', onClose);
          response.once('error', onError);
          signal.addEventListener('abort', onDrainAbort, { once: true });
          return cleanup;
        };
        await runEffect(
          Effect.callback<void, unknown>((resume) =>
            Effect.sync(
              waitForDrain(
                () => resume(Effect.void),
                (error) => resume(Effect.fail(error)),
              ),
            ),
          ),
        );
      }
    }
  } catch (error) {
    response.destroy();
    if (upstreamError) throw upstreamError;
    if (!signal.aborted || !disconnectError(error)) throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

/** One local control plane and a second socket dedicated to remote traffic. */
export function createRemoteRuntime(options: RemoteRuntimeOptions): RemoteRuntime {
  return buildRemoteRuntime(options, standaloneTimer, options.runFederationEffect ?? standaloneRunEffect);
}

function proxyHeader(name: string): boolean {
  return name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'x-po-host-control';
}

function buildRemoteRuntime(
  options: RemoteRuntimeOptions,
  timer: RemoteTimer,
  runEffect: RemoteRunEffect,
): RemoteRuntime {
  const { path } = options;
  const lanTls = options.lanTls;
  const privateRelay = options.privateRelay === undefined ? undefined : validatePrivateRelay(options.privateRelay);
  const relaySetup = options.privateRelaySetup;
  let relayRestoreFailed = false;
  const exchanges = cloudExchanges();
  let activeRelay: PrivateRelayOptions | undefined;
  if (lanTls !== undefined && (privateRelay !== undefined || relaySetup !== undefined))
    throw new Error('Private network and private relay exposure cannot both be on.');
  const serveHostname = options.environment?.PO_TAILSCALE_SERVE_HOSTNAME;
  const configuredOrigin = options.environment?.PO_REMOTE_PUBLIC_ORIGIN;
  const publicOrigin = configuredOrigin === undefined ? undefined : proxyPublicOrigin(configuredOrigin);
  if (publicOrigin && (serveHostname !== undefined || lanTls !== undefined || privateRelay !== undefined))
    throw new Error(
      'PO_REMOTE_PUBLIC_ORIGIN cannot be combined with Tailscale Serve, private LAN or environment-configured relay.',
    );
  const servePort = 7543;
  if (serveHostname !== undefined) {
    if (!isTailscaleServeHostname(serveHostname))
      throw new Error('PO_TAILSCALE_SERVE_HOSTNAME must be the exact device DNS name (device.tailnet.ts.net).');
    if (lanTls !== undefined || privateRelay !== undefined)
      throw new Error('Tailscale Serve cannot be used with the private LAN or environment-configured relay.');
  }
  const envServeOrigin = publicOrigin ?? (serveHostname === undefined ? undefined : `https://${serveHostname}`);
  /** Serve's origin for a start with this tunnel setting: the operator's environment override wins. */
  const serveOriginFor = (tunnel: TunnelConfig): string | undefined =>
    envServeOrigin ?? (tunnel.kind === 'tailscale' ? `https://${tunnel.hostname}` : undefined);
  const store = options.remoteAccessStore;
  // Forwards to same-owner peers' Tailcat listeners; the network layer decides which peers and swaps addresses.
  const tailcatPeers = createTailcatPeers({
    hostCrypto: options.hostCrypto,
    ...(options.tailcatFs === undefined ? {} : { fs: options.tailcatFs }),
    ...(options.hostProcess === undefined ? {} : { hostProcess: options.hostProcess }),
    ...(options.tailcatSpawnProcess === undefined ? {} : { spawnProcess: options.tailcatSpawnProcess }),
    ...(options.tailcatFetch === undefined ? {} : { fetch: options.tailcatFetch }),
    timer,
    runEffect,
    path,
    stateDir: store.directory,
    binary: () => findTailcat(path, options.environment, options.tunnelFs),
    onNotice: (message) => options.onNotice(message),
  });
  const authority = federationAuthority(path, store.directory, options.federationPlatform?.openAuthority);
  const defaultFederation =
    options.federationPlatform && store.hubTrust
      ? createDefaultHubFederation({
          hostCrypto: options.hostCrypto,
          ...options.federationPlatform,
          runEffect,
          store: store.hubTrust,
          cloudLaunchEnabled: () => store.cloudLaunch?.read().enabled === true,
          ...authority,
          now: Date.now,
          forwardPlugin: (request) => options.forward(request),
          tailcat: {
            nodeKey: () => tailcatPeers.nodeKey(),
            origin: (hostId) => tailcatPeers.origin(hostId),
            connect: (hostId, address) => tailcatPeers.connect(hostId, address),
            admit: (hostId, nodeKey) => remote.instance('tunnel').admitTailcatPeer(hostId, nodeKey),
            retain: (hostIds) => {
              tailcatPeers.retain(hostIds);
              remote.instance('tunnel').retainTailcatPeers(hostIds);
            },
          },
        })
      : undefined;
  const federation = options.federation ?? defaultFederation;
  // A phone that signs back in with its device key holds a new session. The account it enrolled with is pinned
  // to the trusted device behind that session, so that is who gets named.
  const callerAccess = (deviceId: string, verified?: PoFederationCaller): CallerAccess => {
    const account = remote.accountOf(deviceId);
    if (!account) return federation?.callerAccess?.(remote.trustedDeviceOf(deviceId) ?? deviceId, verified);
    const team = federation?.team?.();
    if (
      !team ||
      team === 'loading' ||
      team.issuer !== account.issuer ||
      team.org !== account.org ||
      team.role(account.subject) === undefined
    )
      return 'refused';
    return {
      // Even the owner's account stays a member here. Only the existing owner QR pin grants host authority.
      access: 'member',
      caller: {
        principal: { issuer: account.issuer, subject: account.subject },
        org: account.org,
        // Pairing provenance, not an account-device signing key. Never used for account enrollment or network grants.
        device: { keyId: `pairing:${deviceId}` },
      },
    };
  };
  /** True on a personal host, and on a team host for the owner's own device. */
  const ownerDevice = (deviceId: string): boolean => {
    const access = callerAccess(deviceId);
    return access === undefined || (access !== 'refused' && access.access === 'owner');
  };
  reapStaleTunnel(path, store.directory, (message) => options.onNotice(message), {
    syncFs: options.tunnelSyncFs,
    hostProcess: options.hostProcess,
  });
  const devProxy = options.devProxyStore;
  const loopbackProbe = options.loopbackProbe;
  const app = new Hono<{ Bindings: ListenerBindings }>();
  // Hono handles rejected route promises before app.fetch returns to the listener.
  app.onError((error, context) => {
    if (context.env.listener === 'tunnel' && context.req.raw.signal.aborted && disconnectError(error))
      return new Response(null, { status: 499 });
    if ('getResponse' in error && typeof error.getResponse === 'function') {
      const response: unknown = error.getResponse();
      if (response instanceof Response) return response;
    }
    options.onNotice(`${context.env.listener} request failed: ${String(error)}`);
    return context.text('Internal Server Error', 500);
  });
  let remote: RemoteAccessRouter;
  let closing = false;
  let lastIntent: TunnelIntent | undefined;
  let frontendOrigin: string | undefined;
  const tunnelIntent = (): TunnelIntent | undefined => {
    if (envServeOrigin !== undefined) return undefined;
    const access = remote.instance('tunnel');
    const state = access.state();
    const tunnel = access.settings().tunnel;
    if (state.status !== 'on' || !('hostname' in tunnel) || state.publicUrl === undefined) return undefined;
    if (new URL(state.publicUrl).hostname !== tunnel.hostname) return undefined;
    return {
      hostname: tunnel.hostname,
      ...(state.closesAt === undefined ? {} : { closesAt: Date.parse(state.closesAt) }),
    };
  };
  let lastRelayOn = false;
  const publishIntent = (): void => {
    if (closing) return;
    const relayOn = dual && remote.instance('relay').state().status === 'on';
    if (relayOn !== lastRelayOn) {
      lastRelayOn = relayOn;
      options.onRelayIntentChanged?.(relayOn);
    }
    const intent = tunnelIntent();
    if (intent?.hostname === lastIntent?.hostname && intent?.closesAt === lastIntent?.closesAt) return;
    lastIntent = intent;
    options.onTunnelIntentChanged?.(intent);
  };
  const fileShares = createPublicFileShares({
    openPinned: (filePath) => openPinned(filePath, options.publicFileShareFs),
    resolveShareable: (pathApi, request, homeDirectory, environment) =>
      resolveShareable(pathApi, request, homeDirectory, environment, options.publicFileShareFs),
    path,
    homeDirectory: options.homeDirectory,
    environment: options.environment ?? {},
    publicOrigin: () => remote.publicOrigin(),
    publicOriginRevision: () => remote.publicOriginRevision(),
    onNotice: (message) => options.onNotice(message),
  });
  const oauthRedirects = createPublicOAuthRedirects({
    timer,
    runEffect,
    publicOrigin: () => remote.publicOrigin(),
  });
  /** Exact share route on the decoded path, and the raw path must not have needed decoding. */
  const publicFileShareToken = (request: Request, path: string): string | undefined =>
    new URL(request.url).pathname === path ? PUBLIC_FILE_SHARE_ROUTE.exec(path)?.[1] : undefined;
  const inFileShareNamespace = (request: Request, path: string): boolean =>
    path.startsWith(PUBLIC_FILE_SHARE_NAMESPACE) ||
    new URL(request.url).pathname.startsWith(PUBLIC_FILE_SHARE_NAMESPACE);
  // The private-network listener answers one fixed list of paths and nothing else. This runs before every
  // other rule, so a route added later stays closed here until someone names it on purpose.
  app.use('*', async (context, next) => {
    if (publicOrigin && context.env.serve) {
      const path = context.env.incoming?.url?.split('?')[0];
      if (path !== context.req.path || !isProxyRoute(context.req.method, path))
        return context.json({ error: 'Remote transport required.' }, 401);
    }
    if (context.env.listener === 'tunnel' && !context.env.sealedDeviceId) {
      const device = remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'), false);
      if (
        device &&
        remote.trustKind(device) === 'pairing-enrollment' &&
        !(
          context.req.method === 'POST' &&
          (context.req.path === REMOTE_CHANNEL_ROUTE || context.req.path === REMOTE_HTTP_ROUTE)
        )
      )
        return context.json({ error: 'Only sealed enrollment is available.' }, 403);
    }
    if (context.env.lan !== true && context.env.privateRelay !== true) return next();
    const rawPath = context.env.incoming?.url?.split('?')[0] ?? context.env.rawPath;
    const served = context.env.privateRelay === true ? isPrivateRelayRoute : isLanNativeRoute;
    // A same-owner peer reaches Tailcat through its own forward. Federation is admitted here only with a host proof
    // or envelope header; every rule after this, and each handler's signature, nonce and expiry checks, still apply.
    const signedFederation =
      context.env.tailcat === true &&
      (context.req.header('x-po-host-proof') !== undefined ||
        context.req.header('x-po-federation-envelope') !== undefined) &&
      (context.req.path.startsWith('/api/network/') ||
        /^\/api\/networks\/[^/]+\/network\//u.test(context.req.path) ||
        context.req.path.includes('/plugins/'));
    if (rawPath !== context.req.path || (!signedFederation && !served(context.req.method, context.req.path)))
      return context.json({ error: 'Not found.' }, 404);
    return next();
  });
  app.use('*', async (context, next) => {
    // Match the incoming spelling, not a decoded or URL-normalized path.
    const rawPath = context.env.incoming?.url?.split('?')[0];
    const publicGatewayPeer =
      context.env.listener === 'tunnel' &&
      context.req.header('x-po-host-proof') !== undefined &&
      ((context.req.method === 'GET' && rawPath === '/api/plugins/gateway/catalog') ||
        (context.req.method === 'POST' && rawPath === '/api/plugins/gateway/calls'));
    const computerNetwork =
      context.req.path.startsWith('/api/network/') || /^\/api\/networks\/[^/]+\/network\//u.test(context.req.path);
    // On Serve, raw federation needs a host proof or federation envelope header before any route sees it.
    // The handlers below still verify the signature, nonce and expiry.
    const allowRawFederation =
      context.env.serve !== true ||
      context.req.header('x-po-host-proof') !== undefined ||
      context.req.header('x-po-federation-envelope') !== undefined;
    if (allowRawFederation && computerNetwork) {
      const result = await defaultFederation?.requestNetwork(context.req.raw);
      if (result) return result;
    }
    if (
      allowRawFederation &&
      !publicGatewayPeer &&
      context.req.header('x-po-federation-envelope') &&
      (context.req.path.includes('/plugins/') || remoteChatRoute(context.req.method, new URL(context.req.url)))
    ) {
      const request = context.req.raw;
      if (!(await options.federationPlatform?.resolve(request.clone())))
        return context.json({ status: 'unavailable', reason: 'package-not-mounted' }, 503);
      const caller = await federation?.verify(request.clone());
      if (!caller) return context.json({ error: 'The destination request proof was refused.' }, 401);
      const headers = new Headers(request.headers);
      for (const name of PO_API_CALLER_HEADERS) headers.delete(name);
      headers.delete('x-po-identity-token');
      headers.delete('x-po-federation-envelope');
      headers.delete('x-po-federation-grant');
      headers.set(PO_API_CALLER_FEDERATION_HEADER, JSON.stringify(caller));
      return options.forward(new Request(request, { headers }));
    }
    if (context.env.listener === 'local') return next();
    const path = context.req.path;
    const publicSessionMcp = isPublicSessionMcpRoute(context.req.method, path);
    const publicSessionPeer = context.req.method === 'POST' && SESSION_PEER_ROUTES.includes(path);
    const publicVoicePeer = context.req.method === 'POST' && VOICE_PEER_ROUTES.includes(path);
    const publicFileShare =
      (context.req.method === 'GET' || context.req.method === 'HEAD') &&
      publicFileShareToken(context.req.raw, path) !== undefined;
    const issuerApi = !computerNetwork && /^\/api\/(?:auth|networks|account)\//u.test(path);
    // The auth package owns native-app CSRF checks. This exception never reaches computer routes.
    const nativeAuth = rawPath === path && issuerApi && context.req.header('origin') === 'po://';
    const verdict = originVerdict({
      listener: 'tunnel',
      // Exact OAuth, MCP, and HMAC-authenticated peer routes authenticate at the
      // application layer. Treat an absent Origin like a server-to-server read.
      method:
        nativeAuth || publicSessionMcp || publicSessionPeer || publicVoicePeer || publicGatewayPeer
          ? 'GET'
          : context.req.method,
      isUpgrade: false,
      origin: nativeAuth ? undefined : context.req.header('origin'),
      host: context.req.header('host'),
      local: localOriginPolicy(0),
      tunnel: remote.tunnelPolicy(),
    });
    if (verdict !== 'allow') {
      // Only the fixed verdict word, never the caller's Host or Origin; scoped to the claim to keep bot noise out.
      if (path === '/api/remote/pair') options.onNotice(`tunnel pairing claim refused: ${verdict}`);
      return context.json(
        {
          error: `Tunnel request refused: ${verdict}.${verdict === 'bad-host' ? ' Raw reverse proxies are unsupported. Use Private Relay, a configured tunnel, or PO_REMOTE_PUBLIC_ORIGIN on the guarded listener.' : ''}`,
        },
        403,
      );
    }
    // A provider redirect has no paired-device cookie. Only the original tunnel GET
    // may redeem a one-time state; never forward the code or attach host authority.
    if (path === PUBLIC_OAUTH_CALLBACK_PATH) {
      return context.req.method === 'GET' && rawPath === path && new URL(context.req.raw.url).pathname === path
        ? oauthRedirects.serve(context.req.raw)
        : context.json({ error: 'Not found.' }, 404);
    }
    if (issuerApi) {
      const origin = remote.publicOrigin();
      const issuer = options.publicAuth?.issuer();
      const from = new URL(context.req.url);
      if (!origin || issuer?.replace(/\/$/u, '') !== origin || rawPath !== from.pathname || path !== from.pathname)
        return context.json({ error: 'No same-origin sign-in server is available.' }, 404);
      const headers = new Headers(context.req.raw.headers);
      for (const name of [
        ...PO_API_CALLER_HEADERS,
        'x-po-token',
        'x-po-desktop',
        'x-po-web-registration',
        'x-po-identity-token',
        'x-po-federation-envelope',
        'x-po-federation-grant',
        'x-po-host-proof',
      ])
        headers.delete(name);
      headers.set(PO_API_PEER_ADDRESS_HEADER, context.env.incoming?.socket.remoteAddress ?? '');
      return options.publicAuth!.fetch(
        new Request(new URL(`${from.pathname}${from.search}`, origin), new Request(context.req.raw, { headers })),
      );
    }
    if (publicGatewayPeer) {
      const headers = new Headers(context.req.raw.headers);
      for (const name of PO_API_CALLER_HEADERS) headers.delete(name);
      headers.delete('x-po-identity-token');
      headers.delete('x-po-federation-envelope');
      headers.delete('x-po-federation-grant');
      // The destination verifies the host proof. No local caller authority is assigned here.
      return options.forward(new Request(context.req.raw, { headers }));
    }
    // The token is the credential, so a share needs no device. Near misses never fall through.
    if (publicFileShare) return next();
    if (inFileShareNamespace(context.req.raw, path)) return context.json({ error: 'Not found.' }, 404);
    if (isPublicPairingRoute(context.req.method, path) || publicSessionMcp || publicSessionPeer || publicVoicePeer)
      return next();
    const device = remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'));
    if (device === undefined) return context.json({ error: 'This device is not paired.' }, 401);
    if (context.env.sealedDeviceId === device) return next();
    // A proxied dev site issues its own subresource requests and form posts, none of which can go
    // through a gateway that seals whole JSON responses. The same predicate the proxy route uses
    // refuses dot segments, so a path granted here cannot resolve into /api/.
    // A dev site is the owner's own work in progress, not the team's.
    if (isDevProxyPath(path))
      return ownerDevice(device)
        ? next()
        : context.json({ error: 'Only the owner of this computer can do that.' }, 403);
    if (context.req.method === 'POST' && (path === REMOTE_CHANNEL_ROUTE || path === REMOTE_HTTP_ROUTE)) return next();
    if (context.env.privateRelay === true && context.req.method === 'POST' && path === PRIVATE_RELAY_PROTOCOL_ROUTE)
      return next();
    if ((context.req.method === 'GET' || context.req.method === 'HEAD') && !path.startsWith('/api/')) return next();
    return context.json({ error: 'Remote HTTP requests must use the sealed gateway.' }, 401);
  });

  /**
   * The protocol admission, shared by every wire that carries it: the first frame must open on the device's protocol
   * channel and pass the metadata guard within the deadline, every frame re-checks the device, and revoking the device
   * closes the wire. A WebSocket and the relay's framed streams both run it, so neither can skip a check.
   */
  const serveProtocol = (input: {
    pathname: string;
    device: string;
    channel: NonNullable<ReturnType<RemoteAccess['channelFor']>>;
    access: Exclude<CallerAccess, 'refused'>;
    wire: ProtocolWire;
  }): void => {
    const { pathname, device, channel, access, wire } = input;
    // Frames arrive from the carrier's own callbacks, so the transport is fixed here, not looked up per frame.
    const own = remote.current();
    serveProtocolWire({
      wire,
      track: (close) => own.trackSocket(device, close),
      authorized: () => own.isDeviceAuthorized(device),
      seal: (text) => {
        const sealed = channel.seal(text);
        return sealed.ok ? utf8.encode(JSON.stringify(sealed.envelope)) : undefined;
      },
      open: (bytes) => {
        let envelope: unknown;
        try {
          envelope = JSON.parse(decoder.decode(bytes)) as unknown;
        } catch {
          return undefined;
        }
        const opened = channel.open(envelope);
        return opened.ok ? decoder.decode(opened.plaintext) : undefined;
      },
      accept: (link, metadata) =>
        options.acceptProtocol(pathname, link, device, metadata, access, own.trustedDeviceOf(device)),
      touch: () => remote.touch(device),
    });
  };
  /**
   * The protocol admission over one wire. The caller decides how a frame is sealed and opened and who may keep the
   * wire open, so the admission itself is the same for a paired device and for a Cloud chat stream.
   */
  const serveProtocolWire = (input: {
    wire: ProtocolWire;
    track(close: (code?: number, reason?: string) => void): () => void;
    authorized(): boolean;
    seal(text: Uint8Array): Uint8Array | undefined;
    /** The frame's text, or undefined when it does not open. */
    open(bytes: Uint8Array): string | undefined;
    accept(link: ProtocolLink, metadata: PoClientMetadata | undefined): boolean;
    touch?(): boolean;
  }): void => {
    const { wire } = input;
    const untrack = input.track((code, reason) => relay.link.close(code, reason));
    let admitted = false;
    let admissionTimer: (() => void) | undefined;
    let stopMessages: () => void = () => undefined;
    const relay = createTextLink(
      {
        send: (text) => {
          const sealed = input.seal(utf8.encode(text));
          if (sealed === undefined) {
            relay.ended('seal failed');
            return;
          }
          wire.send(sealed);
        },
        close: (code, reason) => {
          admissionTimer?.();
          stopMessages();
          untrack();
          wire.close(code, reason);
        },
      },
      { waitForPeer: true },
    );
    const onMessage = (bytes: Uint8Array): void => {
      if (!input.authorized()) {
        relay.ended('device revoked');
        return;
      }
      if (!admitted && bytes.byteLength > MAX_PROTOCOL_FIRST_FRAME_BYTES) {
        relay.ended('protocol admission frame too large');
        return;
      }
      const text = input.open(bytes);
      if (text === undefined) {
        relay.ended('invalid envelope');
        return;
      }
      if (!admitted) {
        let first: unknown;
        try {
          first = JSON.parse(text) as unknown;
        } catch {
          relay.ended('invalid protocol admission frame');
          return;
        }
        const metadata = poClientMetadataFrom({ preface: first });
        if (metadata.status === 'invalid' || metadata.status === 'unsupported') {
          relay.ended('invalid protocol metadata');
          return;
        }
        admitted = true;
        admissionTimer?.();
        try {
          if (!input.accept(relay.link, metadata.status === 'ok' ? metadata.metadata : undefined)) {
            relay.ended('protocol unavailable');
            return;
          }
        } catch {
          options.onNotice('remote protocol could not connect');
          relay.ended('protocol unavailable');
          return;
        }
        if (metadata.status === 'ok') return;
      }
      // Touch idle last-seen only on valid authenticated application traffic, never transport ping/pong.
      if (input.touch && text !== '["p"]' && text !== '["P"]' && !input.touch()) {
        relay.ended('device expired');
        return;
      }
      relay.deliver(text);
    };
    admissionTimer = timer(() => relay.ended('protocol admission timed out'), PROTOCOL_ADMISSION_TIMEOUT_MS);
    wire.onEnd((reason) => relay.ended(reason));
    stopMessages = wire.onMessage(onMessage);
  };
  const cloudflared: TunnelLauncher =
    options.launchTunnel ??
    createTunnelLauncher({
      timer,
      runEffect,
      path,
      ...(options.tunnelFs === undefined ? {} : { fs: options.tunnelFs }),
      ...(options.tunnelSyncFs === undefined ? {} : { syncFs: options.tunnelSyncFs }),
      ...(options.hostProcess === undefined ? {} : { hostProcess: options.hostProcess }),
      ...(options.hostNetwork === undefined ? {} : { hostNetwork: options.hostNetwork }),
      ...(options.tunnelFetch === undefined ? {} : { fetch: options.tunnelFetch }),
      ...(options.tunnelSpawnProcess === undefined ? {} : { spawnProcess: options.tunnelSpawnProcess }),
      ...(options.tunnelRunCommand === undefined ? {} : { runCommand: options.tunnelRunCommand }),
      stateDir: store.directory,
      homeDirectory: options.homeDirectory,
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      ...(options.namedTunnelMonitor?.probe === undefined ? {} : { probe: options.namedTunnelMonitor.probe }),
      ...(options.namedTunnelMonitor === undefined ? {} : { namedTunnelMonitor: options.namedTunnelMonitor }),
      onNotice: (message) => options.onNotice(message),
      onExit: (message) => {
        options.onNotice(`remote access: ${message}`);
        void remote.instance('tunnel').disable();
      },
    });
  /** Cached so `state()` stays synchronous; refreshed on startup, on a cockpit check, and after `not_installed`. */
  let availability: TunnelAvailability | undefined;
  const refreshAvailability = async (): Promise<void> => {
    const [cloudflaredPath, tailcatPath] = await Promise.all([
      resolveTunnelBinary(path, 'cloudflared', {}, options.environment, options.tunnelFs),
      resolveTunnelBinary(path, 'tailcat', {}, options.environment, options.tunnelFs),
    ]);
    const next = { cloudflared: cloudflaredPath !== undefined, tailcat: tailcatPath !== undefined };
    const changed = next.cloudflared !== availability?.cloudflared || next.tailcat !== availability?.tailcat;
    availability = next;
    if (changed && !closing) options.onStateChanged?.();
  };
  void refreshAvailability().catch((error: unknown) =>
    options.onNotice(`remote access: could not check tunnel binaries: ${String(error)}`),
  );
  const createAccess = (transport: RemoteTransport): RemoteAccess =>
    createRemoteAccess({
      hostCrypto: options.hostCrypto,
      webSecurityCrypto: options.webSecurityCrypto ?? options.federationPlatform?.crypto,
      bootId: options.bootId,
      timer,
      runEffect,
      store,
      liveActivityReaches: options.liveActivityReaches,
      broadcastLocal: () => options.onStateChanged?.(),
      broadcastAll: () => {
        options.onStateChanged?.();
        publishIntent();
      },
      onDeviceDropped: options.onDeviceDropped,
      ...(transport === 'tunnel'
        ? { forgetTailcatAddress: () => forgetTailcatKey(path, store.directory, options.tunnelFs) }
        : {}),
      transport:
        transport === 'relay' || privateRelay !== undefined ? 'relay' : lanTls !== undefined ? 'lan' : 'tunnel',
      availability: () => availability,
      launchTunnel:
        transport === 'tunnel' && lanTls === undefined && privateRelay === undefined
          ? async (input): Promise<TunnelStartResult> => {
              const origin = serveOriginFor(input.config);
              if (origin === undefined) {
                const outcome = await cloudflared(input);
                if (!outcome.ok && outcome.failure === 'not_installed') await refreshAvailability();
                return outcome;
              }
              // ponytail: Serve is operator-managed. Po only checks it end to end and never runs `tailscale serve`.
              input.acceptOrigin?.(origin);
              const signal = AbortSignal.any([
                AbortSignal.timeout(SERVE_SELF_TEST_TIMEOUT_MS),
                ...(input.signal === undefined ? [] : [input.signal]),
              ]);
              let failure: string | undefined;
              try {
                failure = remoteOriginFailure(await probeRemoteOrigin(origin, options.probeServe, signal));
              } catch (error) {
                failure = `${origin} did not answer: ${error instanceof Error ? error.message : String(error)}.`;
              }
              if (failure === undefined) return { ok: true, publicOrigin: origin, stop: async () => undefined };
              const message = publicOrigin
                ? failure + ' Check HTTPS and preserve Host and Origin when proxying to 127.0.0.1:7543.'
                : `${failure} Run \`tailscale serve --bg --https=443 http://127.0.0.1:${String(servePort)}\` on this computer.`;
              options.onNotice(`remote access: ${message}`);
              return { ok: false, failure: 'self_test_failed', message };
            }
          : async (): Promise<TunnelStartResult> => ({
              ok: false,
              failure: 'spawn_failed',
              message: 'Private network and relay remote access never start a tunnel.',
            }),
      bindListener: async (mode, tunnel) => {
        await authority.openAuthority?.();
        const wantsRelay = transport === 'relay' || mode === 'relay';
        const selected = wantsRelay && relaySetup ? validatePrivateRelay(relaySetup.carrier()) : privateRelay;
        if (wantsRelay && !selected) throw new Error('Po Cloud relay setup is unavailable.');
        if (selected !== undefined) {
          const handle = await selected.open();
          activeRelay = selected;
          return {
            port: 0,
            close: async (reason) => {
              if (activeRelay === selected) {
                activeRelay = undefined;
                exchanges.revoke('host_stopped');
              }
              await handle.close(reason);
            },
            relay: {
              origin: selected.origin,
              pairingRoute: selected.pairingRoute,
              capability: selected.capability,
            },
          };
        }
        const lan = lanTls === undefined ? undefined : prepareLanTls(options.hostCrypto, lanTls);
        const serving = lan === undefined && tunnel !== undefined && serveOriginFor(tunnel) !== undefined;
        // Tailcat serves only what a native app needs, the same short list as the private network.
        if (publicOrigin && tunnel?.kind === 'tailcat')
          throw new Error('PO_REMOTE_PUBLIC_ORIGIN cannot be combined with Tailcat.');
        const nativeOnly = lan !== undefined || tunnel?.kind === 'tailcat';
        const createServer = options.createRemoteServer;
        if (!createServer) {
          throw new Error('Remote listener requires options.createRemoteServer.');
        }
        const webSockets = options.createWebSocketServer?.({
          noServer: true,
          maxPayload: MAX_REQUEST_BYTES,
        });
        // Check the raw authority before constructing URLs or consulting any device session.
        const proxyMismatch = ({ headers }: RemoteIncomingMessage): boolean =>
          publicOrigin !== undefined &&
          (!remote.tunnelPolicy()?.hosts.has(headers.host?.toLowerCase() ?? '') ||
            (headers.origin !== undefined && headers.origin.toLowerCase() !== publicOrigin));
        const onRequest = (incoming: RemoteIncomingMessage, outgoing: RemoteServerResponse): void => {
          if (proxyMismatch(incoming)) {
            outgoing.writeHead(403).end('Check the configured HTTPS proxy Host and Origin.');
            return;
          }
          const abort = new AbortController();
          void (async () => {
            const disconnected = (): void => abort.abort();
            incoming.once('aborted', disconnected);
            outgoing.once('close', disconnected);
            try {
              const url = new URL(incoming.url ?? '/', `http://${incoming.headers.host ?? 'localhost'}`);
              const headers = new Headers();
              for (const [name, value] of Object.entries(incoming.headers))
                if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
              // Serve does not authenticate Cloudflare's client-IP header. Use the socket peer for throttling.
              if (publicOrigin) {
                for (const name of Object.keys(incoming.headers)) if (proxyHeader(name)) headers.delete(name);
              }
              if (serving) headers.delete('cf-connecting-ip');
              const body =
                incoming.method === 'GET' || incoming.method === 'HEAD' ? undefined : await readBody(incoming);
              const request = new Request(url, {
                method: incoming.method,
                headers,
                signal: abort.signal,
                ...(body === undefined ? {} : { body }),
              });
              await writeResponse(
                outgoing,
                await app.fetch(request, {
                  listener: 'tunnel',
                  incoming,
                  ...(nativeOnly ? { lan: true as const } : {}),
                  ...(tunnel?.kind === 'tailcat' ? { tailcat: true as const } : {}),
                  ...(serving ? { serve: true as const } : {}),
                }),
                abort.signal,
                (message) => options.onNotice(message),
                runEffect,
              );
            } finally {
              incoming.off('aborted', disconnected);
              outgoing.off('close', disconnected);
            }
          })().catch((error: unknown) => {
            if (!outgoing.headersSent && abort.signal.aborted && disconnectError(error)) return;
            options.onNotice(`tunnel request failed: ${String(error)}`);
            if (!canWrite(outgoing, abort.signal)) return;
            if (!outgoing.headersSent) {
              outgoing.writeHead(500, { 'content-type': 'application/json' });
              outgoing.end(JSON.stringify({ error: 'The tunnel request failed.' }));
            } else outgoing.destroy();
          });
        };
        const server: RemoteHttpServer = createServer(onRequest, lan?.tls);
        server.on('upgrade', (incoming, socket, head) => {
          if (proxyMismatch(incoming)) {
            socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
          }
          const cookies = new Map(
            (incoming.headers.cookie ?? '').split(';').map((part) => {
              const at = part.indexOf('=');
              return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
            }),
          );
          const device = remote.authorize(cookies.get(`__Host-${DEVICE_COOKIE}`));
          if (device && remote.trustKind(device) === 'pairing-enrollment') {
            socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
          }
          // The private-network listener upgrades the protocol socket and nothing else, decided before any other rule.
          if ((nativeOnly || publicOrigin) && incoming.url?.split('?')[0] !== LAN_SOCKET_PATH) {
            // `end` flushes the refusal through the TLS layer before closing; a bare destroy can drop it.
            socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          const url = new URL(incoming.url ?? '/', `http://${incoming.headers.host ?? 'localhost'}`);
          if (!serving && /^\/api\/networks\/[^/]+\/relay$/.test(url.pathname)) {
            if (!webSockets) {
              options.onNotice('WebSocket upgrade refused: createWebSocketServer is not configured.');
              socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
              return;
            }
            webSockets.handleUpgrade(incoming, socket, head, (client) => {
              const peer: import('@agimon-ai/po-core/packageApi').PoApiSocket = {
                get isOpen() {
                  return client.readyState === client.OPEN;
                },
                send: (data) => sendProtocolFrame(client, data),
                close: () => client.close(),
                onMessage: (listener) => {
                  client.on('message', (data) => {
                    const bytes = frameBytes(data);
                    listener(decoder.decode(bytes));
                  });
                },
                onClose: (listener) => {
                  client.on('close', (code, reason) => listener(code, decoder.decode(reason)));
                },
              };
              client.on('error', () => client.close());
              if (!defaultFederation) {
                client.close();
                return;
              }
              void defaultFederation.acceptNetworkRelay(peer, url).catch((error: unknown) => {
                options.onNotice(`network relay failed: ${String(error)}`);
                client.close();
              });
            });
            return;
          }
          const verdict = originVerdict({
            listener: 'tunnel',
            method: incoming.method ?? 'GET',
            isUpgrade: true,
            origin: incoming.headers.origin,
            host: incoming.headers.host,
            local: localOriginPolicy(0),
            tunnel: remote.tunnelPolicy(),
          });
          // Hot module reload: a paired device's dev-site socket goes to the registered target.
          if (isDevProxyPath(url.pathname) && verdict === 'allow' && device !== undefined) {
            const parsed = parseProxyPath(url.pathname);
            const target = parsed.kind === 'match' && ownerDevice(device) ? devProxy.find(parsed.name) : undefined;
            if (parsed.kind !== 'match' || target === undefined) {
              socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
              socket.destroy();
              return;
            }
            if (!webSockets || !options.createWebSocket) {
              options.onNotice(
                !webSockets
                  ? 'WebSocket upgrade refused: createWebSocketServer is not configured.'
                  : 'WebSocket upgrade refused: createWebSocket is not configured.',
              );
              socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
              return;
            }
            const createWebSocket = options.createWebSocket;
            webSockets.handleUpgrade(incoming, socket, head, (client) => {
              const untrack = remote.trackSocket(device, (code, reason) => client.close(code, reason));
              client.once('close', untrack);
              relayDevProxySocket(client, {
                timer,
                runEffect,
                ...(loopbackProbe === undefined ? {} : { loopbackProbe }),
                createWebSocket,
                port: target.port,
                upstreamPath: `${parsed.upstreamPath}${url.search}`,
                protocols: incoming.headers['sec-websocket-protocol'],
                onNotice: (message) => options.onNotice(message),
              });
            });
            return;
          }
          const channel = device === undefined ? undefined : remote.channelFor(device, 'protocol');
          // A team host admits no device it cannot name as a teammate.
          const access = device === undefined ? undefined : callerAccess(device);
          if (!parsePoSocketPath(url.pathname) || verdict !== 'allow' || !device || !channel || access === 'refused') {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
          if (!webSockets) {
            options.onNotice('WebSocket upgrade refused: createWebSocketServer is not configured.');
            socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
            return;
          }
          webSockets.handleUpgrade(incoming, socket, head, (client) => {
            serveProtocol({
              pathname: url.pathname,
              device,
              channel,
              access,
              wire: {
                send: (data) => sendProtocolFrame(client, data),
                close: (code, reason) => client.close(code, reason),
                onMessage(listener) {
                  const forward = (raw: RemoteWebSocketData): void => listener(frameBytes(raw));
                  client.on('message', forward);
                  return () => client.removeListener('message', forward);
                },
                onEnd(listener) {
                  client.once('close', () => listener('client closed'));
                  client.once('error', () => listener('client error'));
                },
              },
            });
          });
        });
        server.headersTimeout = TUNNEL_HEADERS_TIMEOUT_MS;
        server.requestTimeout = TUNNEL_REQUEST_TIMEOUT_MS;
        server.maxConnections = TUNNEL_CONNECTION_LIMIT;
        server.maxRequestsPerSocket = TUNNEL_REQUESTS_PER_SOCKET;
        const listenHost = lan?.address ?? '127.0.0.1';
        const listenPort = lan?.port ?? (serving ? servePort : 0);
        await runEffect(
          Effect.callback<void, Error>((resume) => {
            let active = true;
            const onError = (error: Error): void => {
              if (!active) return;
              active = false;
              resume(Effect.fail(error));
            };
            server.once('error', onError);
            server.listen(listenPort, listenHost, () => {
              if (!active) return;
              active = false;
              resume(Effect.void);
            });
            return Effect.sync(() => {
              active = false;
            });
          }),
        );
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('The tunnel listener has no TCP address.');
        return {
          port: address.port,
          ...(lan === undefined
            ? {}
            : {
                lan: {
                  origin: lanOrigin(lan.address, address.port),
                  certificateSha256: lan.certificateSha256,
                },
              }),
          // Tailcat dials this loopback port; the app signs the reserved placeholder origin, never the secret address.
          ...(lan === undefined && tunnel?.kind === 'tailcat' ? { tailcat: { origin: TAILCAT_ORIGIN } } : {}),
          close: async () => {
            if (webSockets) {
              for (const client of webSockets.clients) client.terminate();
              webSockets.close();
            }
            server.closeAllConnections();
            await runEffect(
              Effect.callback<void, Error>((resume) => {
                server.close((error) => (error ? resume(Effect.fail(error)) : resume(Effect.void)));
              }),
            );
          },
        };
      },
      bundleTrust: () => options.bundleTrust(),
      attestHost: (fields) => options.attestHost?.(fields),
      onNotice: (message) => options.onNotice(message),
    });
  // Two independent instances over one durable trust store, only when the relay is set up from the cockpit.
  // A legacy env-configured LAN or relay listener keeps the single instance it always had.
  const dual = relaySetup !== undefined && privateRelay === undefined && lanTls === undefined;
  remote = createRemoteAccessRouter({
    asyncContext: options.asyncContext,
    tunnel: createAccess('tunnel'),
    ...(dual ? { relay: createAccess('relay') } : {}),
  });
  /**
   * Host-only control of one transport: state, on/off, pairing codes and approval. Each call runs against that
   * transport's own instance, so one transport's codes, requests and sessions never appear on the other. A public
   * request cannot reach these: the listener and the CSRF header are both checked before anything runs.
   */
  const approvalOwner = (ref: string) => {
    const matches = [...new Set([remote.instance('tunnel'), remote.instance('relay')])].filter(
      (access) => access.resolveApproval(ref) !== undefined,
    );
    return matches.length === 1 ? matches[0] : undefined;
  };
  app.get('/api/remote/pairing/requests/:ref', (context) => {
    if (context.env.listener !== 'local' || context.req.header('x-po-csrf') !== '1')
      return context.json({ error: 'Host only.' }, 403);
    context.header('cache-control', 'no-store');
    const ref = context.req.param('ref');
    const access = approvalOwner(ref);
    if (!access) return context.json({ error: 'No such pairing request.' }, 404);
    const request = access.state(undefined, true).pending.find((entry) => entry.approvalRef === ref);
    return request ? context.json({ request }) : context.json({ error: 'No longer pending.' }, 409);
  });
  const registerTransportControl = (transport: RemoteTransport, extra?: (base: string) => void): void => {
    const base = `/api/remote/${transport}`;
    const resolve = (ref: string) => {
      const owner = approvalOwner(ref);
      if (
        !owner ||
        owner !== remote.current() ||
        (owner.state().transport === 'lan' ? 'tunnel' : owner.state().transport) !== transport
      )
        return undefined;
      return owner.resolveApproval(ref);
    };
    const enableMode = transport === 'relay' ? ('relay' as const) : undefined;
    app.use(`${base}/*`, async (context, next) => {
      if (context.env.listener !== 'local' || context.req.header('x-po-csrf') !== '1')
        return context.json({ error: 'This action is only available on the host.' }, 403);
      context.header('cache-control', 'no-store');
      return remote.within(transport, next);
    });
    if (transport === 'tunnel')
      app.get(`${base}/state`, async (context) =>
        context.json({ intent: await options.persistedIntent?.(transport), state: remote.state(undefined, true) }),
      );
    app.post(`${base}/enable`, async (context) => {
      if (transport === 'relay') relayRestoreFailed = false;
      const outcome = await remote.enable(undefined, enableMode);
      return outcome.ok
        ? context.json({ state: remote.state(undefined, true) })
        : context.json({ error: outcome.error }, 502);
    });
    app.post(`${base}/disable`, async (context) => {
      if (transport === 'relay') await options.accountRelayStop?.();
      await remote.disable();
      if (transport === 'relay') {
        relayRestoreFailed = false;
        options.onRelayIntentChanged?.(false);
      }
      return context.json({ state: remote.state(undefined, true) });
    });
    app.post(`${base}/codes`, (context) => {
      const minted = remote.mintPairing();
      if (minted === undefined)
        return context.json(
          {
            error: 'Remote access or signed bundle publication is unavailable.',
          },
          409,
        );
      return context.json(minted, 201);
    });
    app.post(`${base}/pairing/:id/approve`, (context) => {
      const id = resolve(context.req.param('id'));
      const outcome = id === undefined ? 'unknown' : remote.approve(id);
      if (outcome === 'approved') return context.json({ state: remote.state(undefined, true) });
      if (outcome === 'unknown') return context.json({ error: 'No such pairing request.' }, 404);
      return context.json({ error: `That request is ${outcome}.` }, 409);
    });
    app.post(`${base}/pairing/:id/deny`, (context) => {
      const id = resolve(context.req.param('id'));
      const outcome = id === undefined ? 'unknown' : remote.deny(id);
      if (outcome === 'denied') return context.json({ state: remote.state(undefined, true) });
      if (outcome === 'unknown') return context.json({ error: 'No such pairing request.' }, 404);
      return context.json({ error: 'That request is already settled.' }, 409);
    });
    app.delete(`${base}/devices/:id`, async (context) => {
      if (!(await remote.revokeDevice(context.req.param('id')))) return context.json({ error: 'No such device.' }, 404);
      return context.json({ state: remote.state(undefined, true) });
    });
    extra?.(base);
  };
  registerTransportControl('tunnel', (tunnelControl) => {
    // The tailnet name to prefill, read from the local Tailscale client. Null when it is missing or logged out.
    app.get(`${tunnelControl}/tailscale`, async (context) =>
      context.json({ hostname: (await (options.detectTailscale ?? detectTailscaleHostname)()) ?? null }),
    );
  });
  if (relaySetup) {
    registerTransportControl('relay', (relayControl) => {
      const grant = options.accountRelayGrant?.bind(options);
      if (grant) app.on(['GET', 'POST'], relayControl + '/grant', (context) => grant(context.req.raw));
      app.get(`${relayControl}/state`, async (context) =>
        context.json({
          intent: await options.persistedIntent?.('relay'),
          ...relaySetup.state(),
          ...(relayRestoreFailed ? { restoreFailed: true } : {}),
          active: activeRelay?.origin,
          independent: dual,
          state: remote.state(undefined, true),
        }),
      );
      app.post(`${relayControl}/start`, async (context) => {
        const state = remote.state();
        if (state.status === 'on' || state.status === 'starting')
          return context.json({ error: 'Turn off the current connection first.' }, 409);
        if (!context.req.raw.body) return context.json({ error: 'Enter a Po Cloud HTTPS address.' }, 400);
        const data = await readWebBody(context.req.raw.body, 4096, (message) => options.onNotice(message));
        if (data === 'too-large') return context.json({ error: 'Link request is too large.' }, 413);
        try {
          const input = JSON.parse(new TextDecoder().decode(data)) as {
            name?: unknown;
            origin?: unknown;
          } | null;
          return context.json(await relaySetup.start(input?.origin, input?.name));
        } catch (error) {
          return context.json(
            {
              error: error instanceof Error ? error.message : 'The link could not start.',
            },
            400,
          );
        }
      });
      app.post(`${relayControl}/unlink`, async (context) => {
        if (!dual || !relaySetup.unlink) return context.json({ error: 'Unlink unavailable.' }, 409);
        await options.accountRelayStop?.();
        await remote.disable();
        await relaySetup.unlink();
        options.onRelayIntentChanged?.(false);
        relayRestoreFailed = false;
        return context.json({ linked: false });
      });
      app.post(`${relayControl}/finish`, async (context) => {
        try {
          if (['starting', 'on'].includes(remote.state().status))
            return context.json({ error: 'Turn off the current connection first.' }, 409);
          const status = await relaySetup.finish();
          if (status === 'linked') {
            relayRestoreFailed = false;
            options.onRelayIntentChanged?.(false);
          }
          return context.json({ status });
        } catch (error) {
          return context.json(
            {
              error: error instanceof Error ? error.message : 'The link could not finish.',
            },
            409,
          );
        }
      });
    });
  }
  registerRemoteRoutes(app as unknown as Hono, {
    cloudLaunch: defaultFederation ? store.cloudLaunch : undefined,
    timer,
    pairingAccount: options.pairingAccount,
    accountPairing: () => {
      const team = federation?.team?.();
      const origin = remote.publicOrigin();
      return (
        origin !== undefined &&
        options.publicAuth?.issuer()?.replace(/\/$/u, '') === origin &&
        team !== undefined &&
        (team === 'loading' || team.org !== '')
      );
    },
    federationHost:
      federation?.federationHost &&
      (() => {
        const host = federation.federationHost?.();
        const tunnel = remote.settings().tunnel;
        // Off by default: the tailnet name joins the roster only when the owner opted this host in.
        return host && tunnel.kind === 'tailscale' && tunnel.publish
          ? { ...host, endpoints: [`https://${tunnel.hostname}`] }
          : host;
      }),
    enrollAccount: federation?.enrollAccount,
    claimAccount: federation?.claimAccount,
    unlinkAccount: federation?.unlinkAccount,
    bindAccountDevice: federation?.bindAccountDevice,
    remote,
    onLiveActivityEnrolled: options.onLiveActivityEnrolled,
    disableAll: () => remote.disableAll(),
    current: () => remote.current(),
    refreshAvailability,
    listenerOf: (context) => (context.env as ListenerBindings).listener,
  });
  registerDevProxyRoutes(app as unknown as Hono, {
    store: devProxy,
    ...(loopbackProbe === undefined ? {} : { loopbackProbe }),
    ...(options.devProxyTransport === undefined ? {} : { devProxyTransport: options.devProxyTransport }),
    timer,
    runEffect,
    listenerOf: (context) => (context.env as ListenerBindings).listener,
    // Read per call: the tunnel port exists only while remote access is on, and a target checked
    // against a stale list could end up aimed at the cockpit itself.
    reservedPorts: () => [
      remote.tunnelPort(),
      serveOriginFor(remote.settings().tunnel) === undefined ? undefined : servePort,
      frontendOrigin === undefined ? undefined : Number(new URL(frontendOrigin).port),
      ...(options.reservedPorts?.() ?? []),
    ],
    onNotice: (message) => options.onNotice(message),
  });
  const browserEnrollment = createBrowserEnrollment(Date.now);
  app.post('/api/remote/browser-enrollment', async (context) => {
    const refused = () => context.json({ error: 'Local enrollment refused.' }, 403);
    if (
      context.env.listener !== 'local' ||
      !frontendOrigin ||
      context.req.header('origin') !== frontendOrigin ||
      !options.registrationToken ||
      context.req.header('x-po-web-registration') !== options.registrationToken ||
      context.req.header('content-type') !== 'application/json' ||
      !defaultFederation ||
      federation !== defaultFederation
    )
      return refused();
    try {
      const input = await context.req.json();
      const state = store.hubTrust?.read();
      const host = defaultFederation.federationHost();
      if (
        !state ||
        !host ||
        state.ownerNetworkId ||
        (state.owner && (state.owner.issuer !== input.issuer || state.owner.subject !== input.subject))
      )
        return refused();
      const result = await browserEnrollment(input, host, defaultFederation);
      return result ? context.json(result) : refused();
    } catch {
      return refused();
    }
  });
  app.post('/api/remote/frontend', async (context) => {
    if (context.env.listener !== 'local')
      return context.json({ error: 'This action is only available on the host.' }, 403);
    if (context.req.header('x-po-web-registration') !== options.registrationToken)
      return context.json({ error: 'The web presentation server was not authenticated.' }, 403);
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ error: 'A loopback web origin is required.' }, 400);
    }
    const origin = typeof body === 'object' && body !== null && 'origin' in body ? body.origin : undefined;
    if (typeof origin !== 'string') return context.json({ error: 'A loopback web origin is required.' }, 400);
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return context.json({ error: 'The web origin is invalid.' }, 400);
    }
    if (
      parsed.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      !parsed.port
    )
      return context.json({ error: 'The web origin must be a loopback HTTP listener.' }, 400);
    frontendOrigin = parsed.origin;
    return context.json({ ok: true });
  });
  /**
   * Everything a sealed request meets between its opened envelope and its answer: header filtering, step-up,
   * caller stamps, team and federation gates, host-only routes, then the handler. The sealed JSON gateway and the
   * relay's streamed form both call this, so a guard added here reaches both and neither can skip one.
   */
  const dispatchSealed = async (input: {
    context: Context;
    device: string;
    inner: SealedHttpRequest;
    /** The decoded sealed body. Empty when `stream` carries the real one. */
    body: Uint8Array<ArrayBuffer>;
    /** The relay's live request body, read once by the handler that serves the route. */
    stream?: ReadableStream<Uint8Array>;
    /** Only the relay carrier passes this: its request is aborted with the device, and the device is re-checked. */
    relay?: { signal: AbortSignal; authorized(): boolean };
    /** Disconnect signal from the outer buffered HTTP request (applied to read methods). */
    signal?: AbortSignal;
  }): Promise<{ response: Response; target: URL; refused?: true }> => {
    const { context, device, inner, body, stream, relay, signal } = input;
    const target = new URL(inner.target, INTERNAL_ORIGIN);
    if (!remote.isDeviceAuthorized(device))
      return { target, response: context.json({ error: 'Session expired.' }, 401), refused: true };
    if (remote.trustKind(device) === 'pairing-enrollment') {
      const method = inner.method;
      if (method === 'GET' && target.pathname === REMOTE_API_ROUTE) {
        const self = remote.state(device).devices.find((record) => record.self)!;
        return {
          target,
          response: context.json({
            state: {
              devices: [
                { id: device, self: true, trustKind: 'pairing-enrollment', createdAt: Date.parse(self.createdAt) },
              ],
            },
          }),
        };
      }
      if (method !== 'POST' || target.pathname !== '/api/remote/trusted-devices')
        return { target, response: context.json({ error: 'Only enrollment is available.' }, 403) };
    }
    const headers = new Headers();
    for (const [name, value] of inner.headers) {
      const normalized = name.toLowerCase();
      if (publicOrigin && context.env.serve && proxyHeader(normalized)) continue;
      if (FORBIDDEN_HEADERS.has(normalized) || normalized.startsWith('sec-')) continue;
      headers.append(name, value);
    }
    const hasFederation =
      headers.has('x-po-identity-token') ||
      headers.has('x-po-federation-envelope') ||
      headers.has('x-po-federation-grant');
    // A stream is read once, by the handler that serves it. A federation proof or a computer-to-computer route reads
    // the body twice to verify it, so those keep the buffered sealed JSON form.
    if (stream && (hasFederation || target.pathname.startsWith('/api/network/'))) {
      return {
        response: context.json({ error: 'This request cannot be streamed.' }, 400),
        target,
        refused: true,
      };
    }
    const action = stepUpActionFor(inner.method, target.pathname);
    const stepUpKind = remote.trustKind(device) === 'device-key' ? 'device-key' : 'passkey';
    const peerLinkDenied =
      action === 'peer.link' && isQuickTunnelHost(remote.publicOrigin()) && remote.trustKind(device) !== 'device-key';
    const stepUpNeeded = action !== undefined && (action === 'peer.link' || remote.stepUpRequired(action, device));
    let stepUpDenied = false;
    if (action && stepUpNeeded) {
      const assertion = headers.get(STEP_UP_HEADER);
      let credential: unknown;
      try {
        credential = assertion ? JSON.parse(decoder.decode(Result.getOrThrow(Base64Url.decode(assertion)))) : undefined;
      } catch {
        credential = undefined;
      }
      const ceremony = credential as { ceremonyId?: unknown; response?: unknown; signature?: unknown } | undefined;
      if (stepUpKind === 'device-key') {
        // A device-key session proves the gesture with its biometric key, never a passkey.
        stepUpDenied = !remote.finishDeviceStepUp(device, action, ceremony?.ceremonyId, ceremony?.signature);
      } else if (
        typeof ceremony?.ceremonyId !== 'string' ||
        !(await remote.passkeys().finishStepUp(ceremony.ceremonyId, `device:${device}`, action, ceremony.response))
      )
        stepUpDenied = true;
    }
    headers.delete(STEP_UP_HEADER);
    const sealedStepUp = stepUpNeeded && !stepUpDenied ? 'verified' : 'not-required';
    // Caller stamps are assigned after the sealed request is opened. They never
    // originate from browser-controlled sealed headers.
    headers.set(PO_API_CALLER_LOCALITY_HEADER, 'remote');
    headers.set(PO_API_CALLER_DEVICE_ID_HEADER, device);
    headers.set(PO_API_CALLER_STEP_UP_HEADER, sealedStepUp);
    let federationCaller: PoFederationCaller | undefined;
    // On a team host every request is someone's: the owner's or a teammate's. Anyone else stops here.
    const deviceAccess = callerAccess(device);
    const narrowNetwork = remote.accountOf(device) !== undefined && target.pathname.startsWith('/api/network/');
    // Work between hosts is the owner's, unless the request proves itself and the destination check decides.
    const networkResponse =
      !narrowNetwork && target.pathname.startsWith('/api/network/') && (ownerDevice(device) || hasFederation)
        ? await defaultFederation?.requestNetwork(
            new Request(target, {
              method: inner.method,
              headers,
              ...(inner.method === 'GET' || inner.method === 'HEAD' ? {} : { body }),
            }),
            // A teammate hands over their own settings grant as the device they paired.
            deviceAccess,
          )
        : undefined;
    if (hasFederation && !networkResponse && !narrowNetwork) {
      try {
        federationCaller = await federation?.verify(
          new Request(target, {
            method: inner.method,
            headers,
            ...(inner.method === 'GET' || inner.method === 'HEAD' ? {} : { body }),
          }),
        );
      } catch {
        federationCaller = undefined;
      }
      if (federationCaller) headers.set(PO_API_CALLER_FEDERATION_HEADER, JSON.stringify(federationCaller));
      headers.delete('x-po-identity-token');
      headers.delete('x-po-federation-envelope');
      headers.delete('x-po-federation-grant');
    }
    const access = federationCaller ? callerAccess(device, federationCaller) : deviceAccess;
    const remoteRoute = target.pathname === '/api/remote' || target.pathname.startsWith('/api/remote/');
    if (access !== undefined && access !== 'refused') {
      headers.set(PO_API_CALLER_ACCESS_HEADER, access.access);
      headers.set(PO_API_CALLER_FEDERATION_HEADER, JSON.stringify(access.caller));
    }
    let response: Response;
    if (narrowNetwork) {
      response = context.json(
        {
          error: 'This pairing authorizes this computer only, not account-device network grants.',
        },
        403,
      );
    } else if (networkResponse) {
      response = networkResponse;
    } else if (
      hasFederation &&
      target.pathname.includes('/plugins/') &&
      options.federationPlatform &&
      !(await options.federationPlatform.resolve(new Request(target, { method: inner.method })))
    ) {
      response = context.json({ status: 'unavailable', reason: 'package-not-mounted' }, 503);
    } else if (hasFederation && !federationCaller) {
      response = context.json({ error: 'The destination request proof was refused.' }, 401);
    } else if (access === 'refused' && !(remoteRoute && ownDeviceRemoteRoute(inner.method, target.pathname))) {
      options.audit?.({
        device,
        action: inner.method,
        resource: target.pathname,
        outcome: 'denied',
      });
      response = context.json({ error: 'Sign in to this team on this device first.' }, 401);
    } else if (
      access !== undefined &&
      access !== 'refused' &&
      access.access !== 'owner' &&
      inner.method === 'POST' &&
      target.pathname === `${REMOTE_API_ROUTE}/federation/claim`
    ) {
      // A teammate's app offers to claim every host it pairs. This one is taken, and the device is already theirs here.
      response = context.json({ claimed: false, teammate: true });
    } else if (
      remoteRoute &&
      access !== undefined &&
      access !== 'refused' &&
      access.access !== 'owner' &&
      !ownDeviceRemoteRoute(inner.method, target.pathname)
    ) {
      response = context.json({ error: 'Only the owner of this computer can do that.' }, 403);
    } else if (peerLinkDenied) {
      response = context.json({ error: 'Linking hosts over a quick tunnel needs the Po app.' }, 403);
    } else if (stepUpDenied) {
      const gesture = stepUpKind === 'device-key' ? 'biometric confirmation' : 'passkey gesture';
      response = context.json(
        {
          error: `This action needs a fresh ${gesture}.`,
          action,
          kind: stepUpKind,
        },
        401,
      );
    } else if (isSessionMcpHostRoute(target.pathname) && !isSessionMcpPhoneRoute(inner.method, target.pathname)) {
      response = context.json({ error: 'Session MCP management is only available on the host.' }, 403);
    } else if (relay && !relay.authorized()) {
      // Revoked or expired while this request was being checked: the relay's own refusal, not an application answer.
      return {
        response: context.json({ error: 'A sealed paired device is required.' }, 401),
        target,
        refused: true,
      };
    } else {
      const streamed = stream !== undefined && inner.method !== 'GET' && inner.method !== 'HEAD' ? stream : undefined;
      const forwardSignal = relay?.signal ?? (inner.method === 'GET' || inner.method === 'HEAD' ? signal : undefined);
      const internal = new Request(target, {
        method: inner.method,
        headers,
        ...(forwardSignal === undefined ? {} : { signal: forwardSignal }),
        ...(streamed !== undefined
          ? { body: streamed, duplex: 'half' as const }
          : inner.method === 'GET' || inner.method === 'HEAD'
            ? {}
            : { body }),
      });
      if (target.pathname === '/api/remote' || target.pathname.startsWith('/api/remote/')) {
        headers.set('cookie', context.req.header('cookie') ?? '');
        headers.set('host', context.req.header('host') ?? '');
        headers.set('origin', context.req.header('origin') ?? '');
        response = await app.fetch(new Request(internal, { headers }), {
          listener: 'tunnel',
          sealedDeviceId: device,
          sealedStepUp,
        });
      } else response = await options.forward(internal);
    }
    return { response, target };
  };
  /**
   * The relay's streamed form of the sealed gateway. The outer end-to-end channel already encrypts both directions,
   * so nothing is sealed, buffered or base64-coded here: the inner response is returned as it is, status, range and
   * HEAD included, and the request body reaches the handler as a stream. The request's metadata is the sealed
   * gateway's own proof: it must open on this device's HTTP channel, so a cookie alone is not enough and a replayed
   * envelope is refused. Step-up and every guard are `dispatchSealed`'s, unchanged.
   */
  const streamRelayRequest = async (
    context: Context,
    device: string,
    channel: NonNullable<ReturnType<RemoteAccess['channelFor']>>,
  ): Promise<Response> => {
    const stream = context.req.raw.body ?? undefined;
    const refuse = (error: string): Response => context.json({ error }, 400);
    const raw = context.req.header(RELAY_REQUEST_HEADER) ?? '';
    if (utf8.encode(raw).length > MAX_RELAY_REQUEST_HEADER_BYTES)
      return refuse('The relay request header is too large.');
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw) as unknown;
    } catch {
      return refuse('The relay request header was malformed.');
    }
    const opened = channel.open(envelope);
    if (!opened.ok) return refuse(`The sealed relay request was refused: ${opened.failure}.`);
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder().decode(opened.plaintext)) as unknown;
    } catch {
      return refuse('The sealed relay request was malformed.');
    }
    const inner = sealedRequest(decoded, remote.trustKind(device) === 'pairing-enrollment');
    if (!inner || inner.body !== undefined) return refuse('The sealed relay request was invalid.');
    // Revoking the device ends a response still being streamed to it.
    const abort = new AbortController();
    const own = remote.current();
    let tracked: (() => void) | undefined = own.trackSocket(device, () => abort.abort());
    const release = (): void => {
      tracked?.();
      tracked = undefined;
    };
    try {
      const { response, refused } = await dispatchSealed({
        context,
        device,
        inner,
        body: new Uint8Array(0),
        ...(stream === undefined ? {} : { stream }),
        relay: {
          signal: AbortSignal.any([context.req.raw.signal, abort.signal]),
          // The very channel that opened the request: one re-keyed or dropped meanwhile no longer vouches for it.
          authorized: () =>
            own.authorize(getCookie(context, DEVICE_COOKIE, 'host')) === device &&
            own.channelFor(device, 'http') === channel,
        },
      });
      if (refused) {
        release();
        return response;
      }
      return releasedWith(response, release, { [RELAY_RESPONSE_HEADER]: '1' });
    } catch (error) {
      release();
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  };
  const preSealEnabled = options.environment?.PO_DISABLE_PRESEAL_CACHE !== '1';
  const MAX_PRESEAL_BASE64_BYTES = 16 * 1024 * 1024;
  const MAX_PRESEAL_ENTRY_BYTES = 2 * 1024 * 1024;
  const preSealBase64Cache = new Map<string, { base64: string; rawBytes: number }>();
  let preSealBase64Bytes = 0;
  const encodePreSealBody = (
    method: string,
    targetPath: string,
    response: Response,
    responseBody: Uint8Array,
  ): string => {
    const cacheControl = response.headers.get('cache-control') ?? '';
    const eligible =
      preSealEnabled &&
      method === 'GET' &&
      response.status === 200 &&
      cacheControl.includes('immutable') &&
      targetPath !== '/bundle-manifest.json' &&
      responseBody.byteLength <= MAX_PRESEAL_ENTRY_BYTES;
    if (!eligible) return Base64.encode(responseBody);
    const key = `${targetPath}:${String(responseBody.byteLength)}:${response.headers.get('content-type') ?? ''}`;
    const hit = preSealBase64Cache.get(key);
    if (hit !== undefined) {
      preSealBase64Cache.delete(key);
      preSealBase64Cache.set(key, hit);
      return hit.base64;
    }
    const base64 = Base64.encode(responseBody);
    while (preSealBase64Bytes + base64.length > MAX_PRESEAL_BASE64_BYTES && preSealBase64Cache.size > 0) {
      const oldestKey = preSealBase64Cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = preSealBase64Cache.get(oldestKey);
      preSealBase64Cache.delete(oldestKey);
      if (oldest !== undefined) preSealBase64Bytes -= oldest.base64.length;
    }
    preSealBase64Cache.set(key, { base64, rawBytes: responseBody.byteLength });
    preSealBase64Bytes += base64.length;
    return base64;
  };
  app.post(REMOTE_HTTP_ROUTE, async (context) => {
    const device = remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'));
    const channel = device === undefined ? undefined : remote.channelFor(device, 'http');
    // Only `fetchPrivateRelay` sets this binding. A tunnel or private-network client that sends the header is read
    // as the ordinary sealed request it is.
    const relayStream = context.env.privateRelay === true && context.req.header(RELAY_REQUEST_HEADER) !== undefined;
    if (!device || !channel) return context.json({ error: 'A sealed paired device is required.' }, 401);
    if (relayStream) return streamRelayRequest(context, device, channel);
    let envelope: unknown;
    try {
      envelope = await context.req.json();
    } catch {
      return context.json({ error: 'The sealed request envelope was malformed.' }, 400);
    }
    const startedAt = performance.now();
    const heapBefore = options.runtimeMetrics?.memoryUsage?.().heapUsed;
    const opened = channel.open(envelope);
    if (!opened.ok) return context.json({ error: `The sealed request was refused: ${opened.failure}.` }, 400);
    const openMs = performance.now() - startedAt;
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder().decode(opened.plaintext)) as unknown;
    } catch {
      return context.json({ error: 'The sealed HTTP request was malformed.' }, 400);
    }
    const inner = sealedRequest(decoded, remote.trustKind(device) === 'pairing-enrollment');
    const body = decodedBody(inner?.body);
    if (!inner || !body) return context.json({ error: 'The sealed HTTP request was invalid.' }, 400);
    const disconnectSignal = context.req.raw.signal;
    if (disconnectSignal.aborted) return context.json({ error: 'The sealed request was aborted.' }, 408);
    const { response, target } = await dispatchSealed({
      context,
      device,
      inner,
      body,
      signal: disconnectSignal,
    });
    if (disconnectSignal.aborted) {
      void response.body?.cancel().catch((error: unknown) => {
        options.onNotice(
          `Aborted sealed response body cancel failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      return context.json({ error: 'The sealed request was aborted.' }, 408);
    }
    const forwardMs = performance.now() - startedAt - openMs;
    const responseBody = new Uint8Array(await response.arrayBuffer());
    const sealStartedAt = performance.now();
    const plaintext = new TextEncoder().encode(
      JSON.stringify({
        v: SEALED_HTTP_VERSION,
        status: response.status,
        headers: [...response.headers.entries()],
        body: encodePreSealBody(inner.method, target.pathname, response, responseBody),
      }),
    );
    const sealed = channel.seal(plaintext);
    const sealMs = performance.now() - sealStartedAt;
    const durationMs = performance.now() - startedAt;
    if (
      options.telemetry &&
      (response.status >= HTTP_ERROR_MIN ||
        durationMs >= COMPLETION_SPAN_MIN_DURATION_MS ||
        responseBody.byteLength >= COMPLETION_SPAN_MIN_BYTES ||
        body.byteLength >= COMPLETION_SPAN_MIN_BYTES)
    ) {
      // The plugin name or route family only: a raw path can carry file names and ids. String keys end
      // in a part telemetry allows (`_name`, `_kind`) and avoid parts it drops (`content`, `path`), and
      // values keep to word characters and dots, or the exporter drops or rewrites them.
      const segments = target.pathname.split('/');
      observe(
        options.telemetry.recordEvent('po_server.sealed_http', {
          route_name: segments[2] === 'plugins' ? `plugins.${segments[3] ?? ''}` : (segments[2] ?? ''),
          'http.operation': inner.method,
          status_code: response.status,
          request_bytes: body.byteLength,
          response_bytes: responseBody.byteLength,
          sealed_plaintext_bytes: plaintext.byteLength,
          response_kind: contentClass(response.headers.get('content-type')),
          open_ms: Math.round(openMs),
          forward_ms: Math.round(forwardMs),
          seal_ms: Math.round(sealMs),
          duration_ms: Math.round(durationMs),
          ...(heapBefore !== undefined && options.runtimeMetrics?.memoryUsage !== undefined
            ? { heap_delta_bytes: options.runtimeMetrics.memoryUsage().heapUsed - heapBefore }
            : {}),
        }),
        (message) => options.onNotice(message),
      );
    }
    return sealed.ok
      ? context.json(sealed.envelope)
      : context.json({ error: `The sealed response failed: ${sealed.failure}.` }, 503);
  });
  /**
   * The relay's live protocol: the stream the WebSocket upgrade cannot be. Answered only for the relay carrier, only
   * for `LAN_SOCKET_PATH`'s protocol, and only for a paired device that opened its protocol channel. The host answers
   * `200` once that is proven; the first frame must still open on the channel and pass the metadata guard, which is
   * `serveProtocol`'s, shared with the socket. Nothing here is a generic proxy.
   */
  app.post(PRIVATE_RELAY_PROTOCOL_ROUTE, async (context) => {
    if (context.env.privateRelay !== true) return context.json({ error: 'Not found.' }, 404);
    const device = remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'));
    const channel = device === undefined ? undefined : remote.channelFor(device, 'protocol');
    if (!device || !channel)
      return context.json({ error: 'A paired device with a protocol channel is required.' }, 401);
    const selected = context.req.header(RELAY_PROTOCOL_HEADER);
    if (selected !== LAN_SOCKET_PATH || !parsePoSocketPath(selected))
      return context.json({ error: 'That protocol is not served over the relay.' }, 400);
    // A team host admits no device it cannot name as a teammate.
    const access = callerAccess(device);
    if (access === 'refused') return context.json({ error: 'Sign in to this team on this device first.' }, 403);
    const body = context.req.raw.body;
    if (body === null) return context.json({ error: 'The protocol stream needs a request body.' }, 400);
    // The first frame is the admission frame, so it is held to the admission size from its length alone.
    const { wire, response } = framedWire({
      body,
      signal: context.req.raw.signal,
      limit: (index) => (index === 0 ? MAX_PROTOCOL_FIRST_FRAME_BYTES : MAX_REQUEST_BYTES),
      onNotice: (message) => options.onNotice(message),
    });
    serveProtocol({ pathname: selected, device, channel, access, wire });
    return new Response(response, {
      status: 200,
      headers: {
        [RELAY_PROTOCOL_HEADER]: '1',
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
      },
    });
  });
  app.on(['POST', 'DELETE'], '*', async (context) => {
    if (
      !isPublicSessionMcpRoute(context.req.method, context.req.path) &&
      !(context.req.method === 'POST' && SESSION_PEER_ROUTES.includes(context.req.path)) &&
      !(context.req.method === 'POST' && VOICE_PEER_ROUTES.includes(context.req.path))
    )
      return context.notFound();
    return options.forward(context.req.raw);
  });
  app.on(['GET', 'HEAD'], '*', async (context) => {
    // The tunnel handles this before pairing. Never serve it on the local listener.
    if (context.req.path === PUBLIC_OAUTH_CALLBACK_PATH) return context.notFound();
    if (inFileShareNamespace(context.req.raw, context.req.path)) {
      const token = publicFileShareToken(context.req.raw, context.req.path);
      return context.env.listener === 'tunnel' && token !== undefined
        ? fileShares.serve(token, context.req.method)
        : context.json({ error: 'Not found.' }, 404);
    }
    if (isPublicSessionMcpRoute(context.req.method, context.req.path)) return options.forward(context.req.raw);
    if (context.req.path.startsWith('/api/')) return context.json({ error: 'Not found.' }, 404);
    // One domain is one hub: the local cockpit's /hosts proxy to other hubs never answers over the tunnel.
    if (isHostProxyPath(context.req.path)) return context.json({ error: 'Not found.' }, 404);
    if (context.req.path === '/' && remote.authorize(getCookie(context, DEVICE_COOKIE, 'host')) === undefined)
      return context.redirect('/pair');
    if (context.req.path === '/bundle-manifest.json' || context.req.path.startsWith('/bundle-assets/')) {
      const from = new URL(context.req.url);
      return await options.forward(
        new Request(new URL(`${from.pathname}${from.search}`, INTERNAL_ORIGIN), {
          method: context.req.method,
        }),
      );
    }
    if (!frontendOrigin) return context.json({ error: 'The web presentation server is unavailable.' }, 503);
    if (!options.frontendFetch) return context.json({ error: 'The web presentation server is unavailable.' }, 503);
    const from = new URL(context.req.url);
    const target = new URL(`${from.pathname}${from.search}`, frontendOrigin);
    const result = await options.frontendFetch(target, {
      method: context.req.method,
      redirect: 'manual',
    });
    const headers = new Headers(result.headers);
    headers.delete('set-cookie');
    return new Response(result.body, { status: result.status, headers });
  });

  const serveRelayRequest = async (request: Request): Promise<Response> => {
    const refuse = (status: number, error: string): Response => Response.json({ error }, { status });
    // The policy exists only while remote access is on, so a closed relay answers nothing.
    const relay = activeRelay;
    if (relay === undefined || remote.tunnelPolicy() === undefined)
      return refuse(503, 'The private relay is not open.');
    const url = new URL(request.url);
    if (url.origin !== relay.origin || url.username || url.password || url.hash) return refuse(404, 'Not found.');
    // Who the caller is comes from the paired device's cookie and sealed channel, not from forwarded stamps.
    const headers = new Headers({ host: new URL(relay.origin).host });
    for (const name of RELAY_FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    // The streamed sealed form: the exact sealed route, and only with the inner request's header. Its body goes
    // through as a stream and the handlers that read it keep their own limits. Everything else is buffered and capped.
    const protocolDoor = request.method === 'POST' && url.pathname === PRIVATE_RELAY_PROTOCOL_ROUTE;
    const streaming =
      protocolDoor ||
      (request.method === 'POST' && url.pathname === REMOTE_HTTP_ROUTE && request.headers.has(RELAY_REQUEST_HEADER));
    if (protocolDoor) {
      const selected = request.headers.get(RELAY_PROTOCOL_HEADER);
      if (selected !== null) headers.set(RELAY_PROTOCOL_HEADER, selected);
    } else if (streaming) headers.set(RELAY_REQUEST_HEADER, request.headers.get(RELAY_REQUEST_HEADER)!);
    const stream = streaming ? (request.body ?? undefined) : undefined;
    let body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | undefined = stream;
    if (!streaming && request.body !== null) {
      const read = await readWebBody(request.body, MAX_REQUEST_BYTES, (message) => options.onNotice(message));
      if (read === 'too-large') return refuse(413, 'The relay request body is too large.');
      body = read;
    }
    let response: Response;
    try {
      response = await app.fetch(
        new Request(url, {
          method: request.method,
          headers,
          signal: request.signal,
          ...(body === undefined || request.method === 'GET' || request.method === 'HEAD'
            ? {}
            : { body, ...(streaming ? { duplex: 'half' as const } : {}) }),
        }),
        { listener: 'tunnel', privateRelay: true, rawPath: url.pathname },
      );
    } catch (error) {
      options.onNotice(`relay request failed: ${String(error)}`);
      response = refuse(500, 'The relay request failed.');
    }
    // A streamed body no handler took (none locked it) is cancelled, so the carrier stops sending it. This also
    // covers every refusal made before a handler ran, the middleware's included.
    if (stream !== undefined && !stream.locked) {
      void stream.cancel().catch((error: unknown) => {
        options.onNotice(`relay stream cancel failed: ${String(error)}`);
      });
    }
    return response;
  };

  // Only these survive; every stamp is assigned here, so nothing the stream sent can name a caller.
  const cloudCallerHeaders = (origin: string, caller: CloudRelayCaller, request?: Request): Headers => {
    const headers = new Headers({ host: new URL(origin).host, origin });
    for (const name of CLOUD_FORWARDED_HEADERS) {
      const value = request?.headers.get(name);
      if (value !== null && value !== undefined) headers.set(name, value);
    }
    headers.set(PO_API_CALLER_LOCALITY_HEADER, 'remote');
    headers.set(PO_API_CALLER_DEVICE_ID_HEADER, caller.deviceAdmissionId);
    headers.set(PO_API_CALLER_STEP_UP_HEADER, 'unavailable');
    headers.set(PO_API_CALLER_ACCESS_HEADER, 'member');
    headers.set('x-po-api-caller-account-relay', JSON.stringify(caller));
    return headers;
  };

  /**
   * A Cloud stream's protocol: the host socket a paired device uses, or one exact session's chat. The broker-tagged
   * sealed exchange is the transport's authentication, so no paired device or channel stands behind it.
   */
  const serveCloudChat = async (
    request: Request,
    caller: CloudRelayCaller,
    exchange: CloudExchange,
  ): Promise<Response> => {
    const refuse = (status: number, error: string): Response => Response.json({ error }, { status });
    const selected = request.headers.get(RELAY_PROTOCOL_HEADER);
    const host = selected === LAN_SOCKET_PATH;
    if (
      selected === null ||
      (!host && (!CLOUD_CHAT_SOCKET.test(selected) || parsePoSocketPath(selected)?.scope !== 'session'))
    )
      return refuse(400, 'That protocol is not served to a Cloud account.');
    const route = accountRelayHttpRoute('GET', host ? '/api/workspaces' : selected.slice(0, -3));
    const authorized = () =>
      !exchange.signal.aborted &&
      activeRelay !== undefined &&
      cloudRelayAllowed(options.accountRelayScope?.(caller), route);
    if (!authorized()) return refuse(404, 'Not found.');
    if (options.acceptCloudChat === undefined) return refuse(503, 'Cloud chat is not available on this computer.');
    if (request.body === null) return refuse(400, 'The protocol stream needs a request body.');
    // Viewing a conversation never starts a stopped session. Revival requires an explicit send-authorized POST.
    const { wire, response } = framedWire({
      body: request.body,
      signal: exchange.signal,
      limit: (index) => (index === 0 ? MAX_PROTOCOL_FIRST_FRAME_BYTES : MAX_REQUEST_BYTES),
      onNotice: (message) => options.onNotice(message),
    });
    serveProtocolWire({
      wire,
      track: (close) => exchange.track(close),
      authorized,
      seal: (text) => (authorized() ? text : undefined),
      open: (bytes) => decoder.decode(bytes),
      accept: (link, metadata) => options.acceptCloudChat!(selected, link, caller, metadata),
    });
    return new Response(response, {
      status: 200,
      headers: {
        [RELAY_PROTOCOL_HEADER]: '1',
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
      },
    });
  };
  const serveCloudRelayRequest = async (
    request: Request,
    caller: CloudRelayCaller,
    requestId?: string,
  ): Promise<Response> => {
    const refuse = (status: number, error: string): Response => Response.json({ error }, { status });
    const relay = activeRelay;
    if (relay === undefined || remote.tunnelPolicy() === undefined)
      return refuse(503, 'The private relay is not open.');
    const url = new URL(request.url);
    if (url.origin !== relay.origin || url.username || url.password || url.hash) return refuse(404, 'Not found.');
    const scope = caller?.protocolVersion === 1 ? options.accountRelayScope?.(caller) : undefined;
    if (scope?.view !== true) return refuse(403, 'Access unavailable.');
    if (request.method === 'POST' && url.pathname === PRIVATE_RELAY_PROTOCOL_ROUTE)
      return exchanges.run(request, caller, requestId, (exchange) => serveCloudChat(request, caller, exchange));
    const route = accountRelayHttpRoute(request.method, url.pathname);
    const action = stepUpActionFor(request.method, url.pathname);
    if (!route || (action !== undefined && action !== 'session.create'))
      return refuse(403, 'A Cloud account cannot do that on this computer.');
    if (!cloudRelayAllowed(scope, route)) return refuse(404, 'Not found.');
    if (url.pathname === '/api/relay/permissions') {
      const { view, send, start, reviewApprovals } = scope;
      return Response.json({ view, send, start, reviewApprovals }, { headers: { 'cache-control': 'no-store' } });
    }
    return exchanges.run(request, caller, requestId, async ({ signal }) => {
      const body = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
      const read = body
        ? await readWebBody(body, MAX_REQUEST_BYTES, (message) => options.onNotice(message))
        : undefined;
      if (read === 'too-large') return refuse(413, 'The relay request body is too large.');
      signal.throwIfAborted();
      if (!cloudRelayAllowed(options.accountRelayScope?.(caller), route)) return refuse(404, 'Not found.');
      return options.forward(
        new Request(url, {
          method: request.method,
          headers: cloudCallerHeaders(relay.origin, caller, request),
          signal,
          ...(read?.byteLength ? { body: read } : {}),
        }),
      );
    });
  };

  return {
    remote,
    federationClient: defaultFederation?.client,
    calendarHostPair: defaultFederation?.calendarHostPair,
    team: () => federation?.team?.(),
    callerAccess: (deviceId) => callerAccess(deviceId),
    fileShares,
    oauthRedirects,
    requestNetwork: (request) => defaultFederation?.requestNetwork(request) ?? Promise.resolve(undefined),
    networkComposition: () => defaultFederation?.networkComposition() ?? Promise.resolve({}),
    workspaceProviders: (workspaceId) => defaultFederation?.workspaceProviders(workspaceId) ?? Promise.resolve({}),
    acceptNetworkRelay: async (socket, url) => {
      if (!defaultFederation) {
        socket.close();
        return;
      }
      await defaultFederation.acceptNetworkRelay(socket, url);
    },
    executionRequest: (request) =>
      defaultFederation?.executionRequest(request) ?? Promise.reject(new Error('Execution unavailable')),
    networkPeer: () => defaultFederation?.networkPeer() ?? Promise.resolve(undefined),
    hostRequests: () => defaultFederation?.hostRequests() ?? Promise.resolve(undefined),
    accountVaultIdentity: () => {
      const state = store.hubTrust?.read();
      return state?.owner && state.ownerNetworkId
        ? JSON.stringify([state.owner.issuer, state.owner.subject, state.ownerNetworkId, state.enrollmentGeneration])
        : undefined;
    },
    accountCall: (operation, input, grant) =>
      defaultFederation?.accountCall(operation, input, grant) ?? Promise.resolve(undefined),
    startNetwork: () => defaultFederation?.startNetwork() ?? Promise.resolve(),
    fetchLocal: async (request) => app.fetch(request, { listener: 'local' }),
    fetchPrivateRelay: (request) => remote.within('relay', () => serveRelayRequest(request)),
    revokeCloudRelay: exchanges.revoke,
    fetchCloudRelay: (request, caller, requestId) =>
      remote.within('relay', () => serveCloudRelayRequest(request, caller, requestId)),
    tunnelIntent,
    restoreTunnel: async (intent) => {
      const parsed = await store.settingsForRestore();
      const tunnel = parsed?.settings.tunnel;
      if (
        closing ||
        envServeOrigin !== undefined ||
        lanTls !== undefined ||
        privateRelay !== undefined ||
        typeof intent?.hostname !== 'string' ||
        tunnel === undefined ||
        !('hostname' in tunnel) ||
        tunnel.hostname !== intent.hostname ||
        parsed?.warnings.length !== 0 ||
        remote.settings().tunnel.kind === 'quick' ||
        (intent.closesAt !== undefined && (!Number.isFinite(intent.closesAt) || intent.closesAt <= Date.now()))
      )
        return {
          ok: false,
          error: 'The stable tunnel intent is no longer valid for automatic restore.',
        };
      // Use the validated current file, not the store's potentially stale normalized snapshot.
      await remote.updateSettings(parsed.settings);
      return remote.enable(intent.closesAt);
    },
    restoreRelay: async () => {
      if (closing || !dual || relaySetup?.state().linked !== true)
        return { ok: false, error: 'This computer is no longer linked to Po Cloud.' };
      let restored = false;
      try {
        const result = await remote.within('relay', () => remote.enable(undefined, 'relay'));
        restored = result.ok;
        return result;
      } finally {
        relayRestoreFailed = !restored;
        if (!closing) options.onStateChanged?.();
      }
    },
    close: async () => {
      // A runtime shutdown is not a user disable. The owner decides whether to retain intent.
      closing = true;
      oauthRedirects.close();
      await remote.close();
      await tailcatPeers.close();
      await defaultFederation?.close();
    },
  };
}

/** Scoped Effect lifecycle wrapper for host-owned ManagedRuntime acquisition. */
export function acquireRemoteRuntime(
  options: Omit<RemoteRuntimeOptions, 'path' | 'hostCrypto' | 'asyncContext' | 'runtimeMetrics'>,
): Effect.Effect<RemoteRuntime, never, Scope.Scope | Path.Path | HostCrypto | AsyncContext> {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const hostCrypto = yield* HostCrypto;
      const asyncContext = yield* AsyncContext;
      const runtimeMetrics = Option.getOrUndefined(yield* Effect.serviceOption(RuntimeMetrics));
      const hostProcess = options.hostProcess ?? Option.getOrUndefined(yield* Effect.serviceOption(HostProcess));
      const hostNetwork = options.hostNetwork ?? Option.getOrUndefined(yield* Effect.serviceOption(HostNetwork));
      const webSecurityCrypto =
        options.webSecurityCrypto ??
        options.federationPlatform?.crypto ??
        Option.getOrUndefined(yield* Effect.serviceOption(WebSecurityCrypto));
      const timer = yield* acquireRemoteTimer;
      const runEffect = options.runFederationEffect ?? (yield* acquireRemoteRunEffect);
      return buildRemoteRuntime(
        { ...options, path, hostCrypto, asyncContext, runtimeMetrics, hostProcess, hostNetwork, webSecurityCrypto },
        timer,
        runEffect,
      );
    }),
    (runtime) => Effect.promise(() => runtime.close()),
  );
}

export { createSessionRemoteRuntime } from './session';
