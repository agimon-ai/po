import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import { parsePoSocketPath } from '@agimon-ai/po-core/packageApi';
import {
  SESSION_MCP_AUTHORIZATION_SERVER_DISCOVERY,
  SESSION_MCP_AUTHORIZE_ROUTE,
  SESSION_MCP_CLIENTS_PATTERN,
  SESSION_MCP_CONFIG_PATTERN,
  SESSION_MCP_CONVERSATIONS_PATTERN,
  SESSION_MCP_PROTECTED_RESOURCE_PATTERN,
  SESSION_MCP_TOKEN_ROUTE,
} from '@agimon-ai/po-core/sessionMcpContract';
import { CloudEnrollmentUnavailable } from '@agimon-ai/po-identity/desktopAccount';
import {
  createRelayBudgetLedger,
  DEFAULT_DEV_PROXY_SOCKET_LIMITS,
  relayDevProxySocket,
  type DevProxySocketFactory,
  type DevProxySocketLimits,
} from '@agimon-ai/po-remote';
import { Effect, type Path, Result, Schema } from 'effect';
import { Base64Url, Hex } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import type { WebSocket, WebSocketServer } from 'ws';

import { BodyBusyError, BodyTooLargeError, ListenerFailure, ProxyFailure } from '../dataTypes/httpServerErrors';
import { createBrowserAccount, fetchHostInventories, type HostInventoryTarget } from '../services/browserAccount';
import { browserEnrollment } from '../services/browserEnrollment';
import { DEFAULT_HEADLESS_URL } from '../services/headlessLaunch';
import { contentTypeFor, resolveAssetPath } from '../services/staticAssets';
import type { WebServer, WebServerOptions } from '../types/bridge';
import type { BrowserAccount } from '../types/browserAccount';
import { CLOUD_PROXY_PREFIX } from '../types/cloud';
import type { HeadlessHealthSnapshot } from './headlessProcess';

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const INDEX_FILE = 'index.html';
const WEB_DIST_ENV = 'PO_WEB_DIST';
const WEB_PACKAGE_ROOT_ENV = 'PO_WEB_PACKAGE_ROOT';
const PWA_ASSET_PREFIX = '/pwa/';
const MAX_PROXY_BODY_BYTES = 8 * 1024 * 1024;
/** Close code a relayed socket gets when the supervised headless server restarts. */
const SERVICE_RESTART = 1012;
const REREGISTER_POLL_MS = 250;
const REREGISTER_MAX_DELAY_MS = 5_000;
const REGISTRATION_TIMEOUT_MS = 5_000;
const HOSTS_API = '/api/hosts';
const DEVICE_COOKIE = '__Host-po_device';
const HOST_KEY = /^[a-zA-Z0-9_-]{1,80}$/u;
const SESSION_MCP_CSRF_HEADER = 'x-po-mcp-csrf';
/** The host key whose upstream receives the Desktop-held Po Cloud credential. */
const CLOUD_HOST_KEY = 'cloud';
const CLOUD_CREDENTIAL_API = `${HOSTS_API}/${CLOUD_HOST_KEY}/credential`;
/** Per-launch secret Desktop attaches to every cloud request; without a configured key the cloud host is off. */
const CLOUD_KEY_HEADER = 'x-po-cloud-key';
const CLOUD_ORG_HEADER = 'x-po-org';
/** The app origin hosted and self-hosted gateways admit for Po's own apps; writes also carry their CSRF header. */
const CLOUD_APP_ORIGIN = 'po://';
const MAX_CLOUD_CREDENTIAL_LENGTH = 8 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface WebHttpSocket {
  readonly destroyed: boolean;
  readonly remoteAddress?: string;
  readonly encrypted?: boolean;
}

export interface WebUpgradeSocket {
  readonly destroyed: boolean;
  end(chunk?: string | Uint8Array): unknown;
  destroy(): unknown;
}

export interface WebIncomingRequest {
  readonly method?: string;
  url?: string;
  readonly headers: {
    readonly cookie?: string;
    readonly 'content-type'?: string;
    readonly host?: string;
    readonly [header: string]: string | string[] | undefined;
  };
  readonly socket: WebHttpSocket;
  iterator(options?: { destroyOnReturn?: boolean }): AsyncIterable<unknown>;
}

export interface WebServerResponse {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  readonly headersSent: boolean;
  setHeader(name: string, value: string | number | readonly string[]): unknown;
  writeHead(statusCode: number, headers?: Record<string, string | number | readonly string[]>): unknown;
  end(chunk?: string | Uint8Array): unknown;
  destroy(): unknown;
  once(event: 'close' | 'finish', listener: () => void): unknown;
  off(event: 'close' | 'finish', listener: () => void): unknown;
}

export interface WebHttpServer {
  listen(port: number, host: string, listeningListener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  on(
    event: 'upgrade',
    listener: (request: WebIncomingRequest, socket: WebUpgradeSocket, head: Uint8Array) => void,
  ): unknown;
  address(): { readonly port: number } | string | null;
  closeAllConnections(): void;
  close(callback: (error?: Error) => void): unknown;
}

export interface WebHttpService {
  createServer(handler: (request: WebIncomingRequest, response: WebServerResponse) => void): WebHttpServer;
  createWebSocketServer(): WebSocketServer;
  createWebSocket: DevProxySocketFactory;
  writeWebBody(body: ReadableStream<Uint8Array>, response: WebServerResponse, onError?: () => void): Promise<void>;
  handleUpgrade(
    server: WebSocketServer,
    request: WebIncomingRequest,
    socket: WebUpgradeSocket,
    head: Uint8Array,
    callback: (client: WebSocket) => void,
  ): void;
}

export interface WebStaticFilesService {
  access(filePath: string): Promise<void>;
  stat(filePath: string): Promise<{ isFile(): boolean }>;
  readFile(filePath: string): Promise<Uint8Array>;
}

export interface WebServerHost {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly path: Pick<Path.Path, 'join' | 'dirname' | 'resolve' | 'basename' | 'extname' | 'sep' | 'fromFileUrl'>;
  readonly urlPath: Pick<Path.Path, 'normalize'>;
  readonly crypto: Required<Pick<PoHostCryptoService, 'sha256Sync'>> & Pick<PoHostCryptoService, 'timingSafeEqual'>;
  readonly files: WebStaticFilesService;
  readonly http: WebHttpService;
}

async function packagedDirectory(name: 'web' | 'pwa', host: WebServerHost): Promise<string> {
  const configuredRoot = host.environment[WEB_PACKAGE_ROOT_ENV];
  if (configuredRoot !== undefined && configuredRoot !== '') return host.path.join(configuredRoot, 'dist', name);

  let directory = host.path.dirname(Effect.runSync(host.path.fromFileUrl(new URL(import.meta.url))));
  for (;;) {
    try {
      await host.files.access(host.path.join(directory, 'package.json'));
      return host.path.join(directory, 'dist', name);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
    const parent = host.path.dirname(directory);
    if (parent === directory) throw new Error('po-web could not locate its own package root.');
    directory = parent;
  }
}

function packagedAssetsDir(host: WebServerHost): Promise<string> {
  return packagedDirectory('web', host);
}

function packagedPwaDir(host: WebServerHost): Promise<string> {
  return packagedDirectory('pwa', host);
}

async function resolveAssetsDir(explicit: string | undefined, host: WebServerHost): Promise<string> {
  if (explicit !== undefined && explicit !== '') return host.path.resolve(explicit);
  const fromEnv = host.environment[WEB_DIST_ENV];
  return fromEnv === undefined || fromEnv === '' ? packagedAssetsDir(host) : host.path.resolve(fromEnv);
}

async function readAsset(filePath: string, files: WebStaticFilesService): Promise<Uint8Array | undefined> {
  try {
    const stat = await files.stat(filePath);
    return stat.isFile() ? await files.readFile(filePath) : undefined;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function isSessionMcpProxyPath(pathname: string): boolean {
  return (
    pathname === SESSION_MCP_AUTHORIZATION_SERVER_DISCOVERY ||
    pathname === SESSION_MCP_AUTHORIZE_ROUTE ||
    pathname === SESSION_MCP_TOKEN_ROUTE ||
    SESSION_MCP_PROTECTED_RESOURCE_PATTERN.test(pathname)
  );
}

// Read-only activity is not management, so it stays outside these origin and prefixed-host checks.
function isSessionMcpManagementPath(pathname: string): boolean {
  return (
    SESSION_MCP_CONFIG_PATTERN.test(pathname) ||
    SESSION_MCP_CLIENTS_PATTERN.test(pathname) ||
    SESSION_MCP_CONVERSATIONS_PATTERN.test(pathname)
  );
}

function requestUrl(request: WebIncomingRequest): URL {
  return new URL(request.url ?? '/', 'http://po-web.local');
}
function parseRequestUrl(request: WebIncomingRequest): URL | undefined {
  try {
    return requestUrl(request);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // Malformed request targets must not match a route. Do not log URLs containing credentials.
    return undefined;
  }
}
function isLocalPresentationRequest(
  request: WebIncomingRequest,
  origin: string | undefined,
  allowMissingOrigin: boolean,
): boolean {
  if (origin === undefined || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? ''))
    return false;
  const expected = new URL(origin);
  return (
    request.headers.host === expected.host &&
    (request.headers.origin === expected.origin || (allowMissingOrigin && request.headers.origin === undefined))
  );
}

function isClientDeviceMutation(request: WebIncomingRequest): boolean {
  return request.method === 'PATCH' && /^\/api\/client-devices\/[^/]+$/u.test(requestUrl(request).pathname);
}

const REMOTE_TRANSPORT_CONTROL = /^\/api\/(?:plugins\/)?remote\/(?:relay|tunnel)(?:\/|$)/u;
const ORG_LIBRARY_ROUTE = /^\/api\/(?:plugins\/)?marketplace\/org-library(?:\/|$)/u;
const LOCAL_CLOUD_ACCOUNT_ROUTE = /^\/api\/cloud\/account(?:\/(sign-in|cancel|sign-out|enrollment))?$/u;

function upstreamRequestUrl(request: WebIncomingRequest, headlessUrl: URL): URL {
  const incoming = requestUrl(request);
  const target = new URL(headlessUrl);
  target.pathname = incoming.pathname;
  target.search = incoming.search;
  target.hash = '';
  if (target.origin !== headlessUrl.origin)
    throw new Error('The headless request cannot change its configured origin.');
  return target;
}

function sha256Bytes(crypto: WebServerHost['crypto'], text: string): Uint8Array {
  return crypto.sha256Sync(UTF8_ENCODER.encode(text));
}

function hostCookieName(hostKey: string, origin: string, crypto: WebServerHost['crypto']): string {
  return `po_device_${hostKey}_${Hex.encode(sha256Bytes(crypto, origin)).slice(0, 16)}`;
}

function hostProxyHeaders(
  request: WebIncomingRequest,
  hostKey: string,
  origin: string,
  crypto: WebServerHost['crypto'],
): Record<string, string> {
  const headers = proxyHeaders(request, undefined);
  delete headers.cookie;
  delete headers['x-po-token'];
  delete headers.authorization;
  const cookieName = hostCookieName(hostKey, origin, crypto);
  const cookie = request.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`));
  if (cookie !== undefined) headers.cookie = `${DEVICE_COOKIE}=${cookie.slice(cookieName.length + 1)}`;
  // Every caller admitted the local presentation origin before using this destination-bound cookie.
  headers.origin = origin;
  return headers;
}

interface CloudCredential {
  cookie: string;
  org: string;
}

function readCloudCredential(value: unknown): CloudCredential {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid cloud credential.');
  const { cookie, org } = value as Record<string, unknown>;
  // Header values: printable ASCII only, so a credential can never split or inject a header.
  const valid = (field: unknown): field is string =>
    typeof field === 'string' &&
    field.length > 0 &&
    field.length <= MAX_CLOUD_CREDENTIAL_LENGTH &&
    /^[\x20-\x7e]+$/u.test(field);
  if (!valid(cookie) || !valid(org)) throw new Error('Invalid cloud credential.');
  return { cookie, org };
}

/** Whether the request carries this launch's cloud key; always false when the cloud proxy is disabled. */
function hasCloudKey(
  request: WebIncomingRequest,
  cloudKey: string | undefined,
  crypto: WebServerHost['crypto'],
): boolean {
  const supplied = request.headers[CLOUD_KEY_HEADER];
  if (cloudKey === undefined || cloudKey === '' || typeof supplied !== 'string') return false;
  const expected = sha256Bytes(crypto, cloudKey);
  return crypto.timingSafeEqual(sha256Bytes(crypto, supplied), expected);
}

/** Cloud upstream headers: the Desktop credential and org replace every caller credential, and Po's app origin the local one. */
function cloudProxyHeaders(request: WebIncomingRequest, credential: CloudCredential): Record<string, string> {
  const headers = proxyHeaders(request, undefined);
  delete headers['x-po-token'];
  delete headers.authorization;
  headers.origin = CLOUD_APP_ORIGIN;
  delete headers[CLOUD_KEY_HEADER];
  headers.cookie = credential.cookie;
  headers[CLOUD_ORG_HEADER] = credential.org;
  return headers;
}

const ACCOUNT_RELAY = /^\/hosts\/relay-[a-zA-Z0-9_-]{43}(\/api\/.*)$/u;

/** Pins are not credentials. Cloud verifies all of them against the cookie and live grant. */
function matchesRelayOrg(query: URLSearchParams, org: string): boolean {
  const encoded = query.get('poRelay');
  if (
    !encoded ||
    encoded.length > 2048 ||
    !/^[a-zA-Z0-9_-]+$/u.test(encoded) ||
    query.size !== 2 ||
    !query.get('poClient')
  )
    return false;
  // Malformed relay pins never authorize a request. Do not log credentials.
  const decoded = Base64Url.decodeString(encoded);
  if (Result.isFailure(decoded)) return false;
  const parsed = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(decoded.success);
  if (Result.isFailure(parsed)) return false;
  const pins = parsed.success;
  return Array.isArray(pins) && pins.length === 5 && pins[0] === 1 && pins[1] === org;
}

interface CockpitHost {
  hostKey: string;
  origin: string;
  label: string;
}

function readCockpitHost(value: unknown): CockpitHost {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid host.');
  const { hostKey, origin, label } = value as Record<string, unknown>;
  if (
    typeof hostKey !== 'string' ||
    !HOST_KEY.test(hostKey) ||
    typeof origin !== 'string' ||
    typeof label !== 'string' ||
    !label.trim() ||
    label.length > 200
  )
    throw new Error('Invalid host.');
  const url = new URL(origin);
  if (url.hostname.toLowerCase().replace(/\.$/u, '').endsWith('.trycloudflare.com'))
    throw new Error('Quick-tunnel hosts cannot be added here. Add this host in the Po app instead.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('A host address must be an HTTPS origin.');
  return { hostKey, origin: url.origin, label: label.trim() };
}

function createBodyReader(maxBytes: number, maxRequests: number) {
  let active = 0;
  let reserved = 0;
  return async function readBody(request: WebIncomingRequest, response: WebServerResponse): Promise<Uint8Array> {
    if (response.destroyed) throw new Error('Client disconnected.');
    const declared = Number(request.headers['content-length'] ?? 0);
    if (declared > MAX_PROXY_BODY_BYTES || declared > maxBytes)
      throw new BodyTooLargeError({ message: 'The request body is too large.' });
    const busy = () => new BodyBusyError({ message: 'Request body capacity exhausted.' });
    if (active >= maxRequests || reserved + declared > maxBytes) throw busy();
    active++;
    let held = declared;
    reserved += held;
    response.once('close', () => {
      active--;
      reserved -= held;
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (response.destroyed) throw new Error('Client disconnected.');
      const bytes =
        chunk instanceof Uint8Array
          ? chunk
          : typeof chunk === 'string'
            ? UTF8_ENCODER.encode(chunk)
            : new Uint8Array(chunk as ArrayBufferLike);
      size += bytes.byteLength;
      if (size > MAX_PROXY_BODY_BYTES || size > maxBytes)
        throw new BodyTooLargeError({ message: 'The request body is too large.' });
      if (size > held) {
        if (reserved + size - held > maxBytes) throw busy();
        reserved += size - held;
        held = size;
      }
      chunks.push(bytes);
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  };
}

function bodyFailure(error: unknown): number {
  return error instanceof BodyTooLargeError ? 413 : error instanceof BodyBusyError ? 503 : 400;
}

function writeJson(response: WebServerResponse, status: number, body: unknown): void {
  const message = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(UTF8_ENCODER.encode(message).byteLength),
  });
  response.end(message);
}

function responseHeaders(headers: Headers, isolated: boolean): Record<string, string> {
  const copied: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (
      HOP_BY_HOP_HEADERS.has(name) ||
      name === 'content-encoding' ||
      name === 'content-length' ||
      name === 'set-cookie' ||
      (isolated &&
        (name.startsWith('content-security-policy') ||
          name.startsWith('access-control-') ||
          name === 'x-content-type-options' ||
          name === 'service-worker-allowed' ||
          // A remote host must never clear the cockpit's cookies, storage or service worker.
          name === 'clear-site-data' ||
          name === 'refresh'))
    )
      continue;
    copied[name] = value;
  }
  return copied;
}

function proxyHeaders(request: WebIncomingRequest, token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      value === undefined ||
      HOP_BY_HOP_HEADERS.has(name) ||
      name === 'host' ||
      name === 'content-length' ||
      name === 'x-po-web-registration' ||
      name.startsWith('x-po-api-caller-')
    )
      continue;
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  if (headers.cookie !== undefined) {
    headers.cookie = headers.cookie
      .split(';')
      .filter((part) => !part.trim().startsWith('po_device_'))
      .join(';');
  }
  if (token !== undefined && token !== '') headers['x-po-token'] = token;
  return headers;
}

async function proxyHttp(
  request: WebIncomingRequest,
  response: WebServerResponse,
  headlessUrl: URL,
  token: string | undefined,
  notice: (message: string) => void,
  readBody: ReturnType<typeof createBodyReader>,
  headerTimeoutMs: number,
  webHost: WebServerHost,
  hostKey?: string,
  cloudCredential?: CloudCredential,
): Promise<void> {
  // Registered hosts are not trusted to run code under the cockpit origin. The local
  // headless host serves the cockpit's own verified bundle assets, so it stays unsandboxed.
  // Apply before fetching so failures and refused redirects are isolated too.
  if (hostKey !== undefined) {
    response.setHeader('content-security-policy', "sandbox; default-src 'none'");
    response.setHeader('x-content-type-options', 'nosniff');
  }
  const target = upstreamRequestUrl(request, headlessUrl);
  const disconnected = (): boolean => response.destroyed || request.socket.destroyed;
  if (disconnected()) return;
  const clientGone = new AbortController();
  let upstreamFailed = false;
  const deadline = new AbortController();
  response.once('close', () => {
    if (!response.writableEnded && !upstreamFailed) clientGone.abort();
  });
  const outcome = await Effect.runPromise(
    Effect.result(
      Effect.tryPromise({
        try: async (signal) => {
          const body =
            request.method === 'GET' || request.method === 'HEAD' ? undefined : await readBody(request, response);
          const upstreamHeaders =
            hostKey === undefined
              ? proxyHeaders(request, token)
              : cloudCredential !== undefined
                ? cloudProxyHeaders(request, cloudCredential)
                : hostProxyHeaders(request, hostKey, headlessUrl.origin, webHost.crypto);
          // The presentation guard already checked this Origin. It names this listener, not the headless listener.
          if (hostKey === undefined && isClientDeviceMutation(request)) delete upstreamHeaders.origin;
          const timer = setTimeout(() => deadline.abort(), headerTimeoutMs);
          let upstream: Response;
          try {
            upstream = await fetch(target, {
              method: request.method,
              headers: upstreamHeaders,
              redirect: 'manual',
              signal: AbortSignal.any([signal, clientGone.signal, deadline.signal]),
              ...(body === undefined ? {} : { body: body as unknown as BodyInit, duplex: 'half' as const }),
            });
          } finally {
            clearTimeout(timer);
          }
          const mediaType = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
          if (
            hostKey !== undefined &&
            mediaType !== undefined &&
            ([
              'text/html',
              'application/javascript',
              'text/javascript',
              'application/ecmascript',
              'text/ecmascript',
              'image/svg+xml',
              'text/xml',
              'application/xml',
            ].includes(mediaType) ||
              mediaType.endsWith('+xml'))
          ) {
            await upstream.body?.cancel();
            writeJson(response, 415, { error: 'Active upstream content is not supported by the cockpit proxy.' });
            return;
          }
          const headers: Record<string, string | string[]> = responseHeaders(upstream.headers, hostKey !== undefined);
          const cookies = upstream.headers.getSetCookie();
          // The cloud session lives in Desktop's credential store, never in the cockpit's cookie jar.
          if (cookies.length > 0 && cloudCredential === undefined)
            headers['set-cookie'] =
              hostKey === undefined
                ? cookies
                : cookies.flatMap((cookie) => {
                    const [pair, ...attributes] = cookie.split(';');
                    if (!pair.startsWith(`${DEVICE_COOKIE}=`)) return [];
                    return [
                      `${hostCookieName(hostKey, headlessUrl.origin, webHost.crypto)}=${pair.slice(DEVICE_COOKIE.length + 1)}; Path=/; HttpOnly; SameSite=Strict${'encrypted' in request.socket && request.socket.encrypted ? '; Secure' : ''}${attributes
                        .filter((attribute) => /^\s*(?:expires|max-age)=/iu.test(attribute))
                        .map((attribute) => `;${attribute}`)
                        .join('')}`,
                    ];
                  });
          if (hostKey !== undefined && upstream.headers.has('location')) {
            const location = new URL(upstream.headers.get('location')!, target);
            if (location.origin !== headlessUrl.origin) {
              await upstream.body?.cancel();
              writeJson(response, 502, { error: 'The host redirect cannot change its configured origin.' });
              return;
            }
            headers.location = `/hosts/${hostKey}${location.pathname}${location.search}${location.hash}`;
          }
          response.writeHead(upstream.status, headers);
          if (request.method === 'HEAD' || upstream.body === null) response.end();
          else {
            // On upstream failure pipeline destroys the response itself, not the browser.
            await webHost.http.writeWebBody(upstream.body, response, () => {
              upstreamFailed = !disconnected() && !clientGone.signal.aborted;
            });
          }
        },
        catch: (original) => new ProxyFailure({ original }),
      }),
    ),
  );
  if (outcome._tag === 'Failure') {
    const error = outcome.failure.original;
    if (!upstreamFailed && (clientGone.signal.aborted || disconnected())) return;
    // Only reachable before the upstream call, so the headers are always still ours.
    if (deadline.signal.aborted) {
      writeJson(response, 504, { error: 'Upstream response headers timed out.' });
      return;
    }
    if (error instanceof BodyTooLargeError || error instanceof BodyBusyError) {
      writeJson(response, bodyFailure(error), { error: error.message });
      return;
    }
    const reason =
      error instanceof Error
        ? `${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ''}`
        : String(error);
    notice(`headless request failed (${reason})`);
    if (disconnected()) return;
    if (!response.headersSent) writeJson(response, 502, { error: 'The headless server is unavailable.' });
    else response.destroy();
  }
}

async function writeStatic(
  request: WebIncomingRequest,
  response: WebServerResponse,
  assetsDir: string,
  pwaDir: string,
  webHost: WebServerHost,
): Promise<void> {
  const url = requestUrl(request);
  const fromPwa =
    url.pathname.startsWith(PWA_ASSET_PREFIX) || url.pathname === '/sw.js' || url.pathname === '/manifest.webmanifest';
  const relativePath = url.pathname.startsWith(PWA_ASSET_PREFIX)
    ? url.pathname.slice(PWA_ASSET_PREFIX.length)
    : url.pathname;
  const root = fromPwa ? pwaDir : assetsDir;
  let file = resolveAssetPath(root, relativePath === '' ? '/' : `/${relativePath}`, webHost.path, webHost.urlPath);
  let body = file === undefined ? undefined : await readAsset(file, webHost.files);

  if (body === undefined && !fromPwa && request.headers.accept?.includes('text/html') === true) {
    file = resolveAssetPath(assetsDir, `/${INDEX_FILE}`, webHost.path, webHost.urlPath);
    body = file === undefined ? undefined : await readAsset(file, webHost.files);
  }
  if (file === undefined || body === undefined) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Not found.');
    return;
  }

  response.writeHead(200, {
    'cache-control':
      fromPwa || webHost.path.basename(file) === INDEX_FILE ? 'no-store' : 'public, max-age=31536000, immutable',
    'content-length': String(body.byteLength),
    'content-type': contentTypeFor(file, webHost.path),
    'x-content-type-options': 'nosniff',
    ...(url.pathname === '/sw.js' ? { 'service-worker-allowed': '/' } : {}),
  });
  if (request.method === 'HEAD') response.end();
  else response.end(body);
}

function wsHeaders(request: WebIncomingRequest, token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token !== undefined && token !== '') headers['x-po-token'] = token;
  // Relay the native proof unchanged. Only the Desktop-owned headless host can authenticate it.
  const desktop = request.headers['x-po-desktop'];
  if (typeof desktop === 'string') headers['x-po-desktop'] = desktop;
  return headers;
}

/**
 * Serves browser assets and forwards the browser protocol to the client-neutral
 * headless process. Session state, APIs, channels, and authorization stay there.
 */
export type LocalAccountMode = 'standalone-broker' | 'desktop-broker' | 'external-or-remote';

export async function serveWeb(
  options: WebServerOptions & {
    onHeadlessReady?: (callback: () => void) => () => void;
    /** Optional supervised worker health snapshot provider for explicit Degraded reporting. */
    getHeadlessHealth?: () => HeadlessHealthSnapshot;
    /** Optional WebSocket relay pre-open, handshake, and backpressure ceilings. */
    wsRelay?: Partial<DevProxySocketLimits>;
    httpLimits?: { maxBodyBytesTotal?: number; maxBodyRequests?: number; headerTimeoutMs?: number };
    /** Per-launch secret required on every Po Cloud request; absent disables the cloud host. */
    cloudKey?: string;
    /** Disabled until the account relay security gate passes. */
    accountRelay?: boolean;
    /** Mutually exclusive local account broker mode. Defaults to external-or-remote when unspecified. */
    localAccountMode?: LocalAccountMode;
    /** Mode 1 local cloud account owner (only mounted in standalone-broker mode). */
    localCloudAccount?: BrowserAccount;
    /** True when another live broker already holds broker.lock for this home (Mode 1 read-only non-owner). */
    localCloudNonOwner?: boolean;
    /** Live Mode 2 Desktop IPC authorization predicate; returning false revokes Mode 2 authority. */
    isDesktopAuthorized?: () => boolean;
    /** Host capabilities (path, crypto, static files, HTTP server, streaming). */
    webHost: WebServerHost;
  },
): Promise<WebServer> {
  const { webHost } = options;
  const host = options.host ?? '127.0.0.1';
  const notice = (message: string): void => {
    options.onNotice?.(
      message
        .replace(/([?&]poClient=)[^&#\s"']*/gu, '$1[redacted]')
        .replace(/(x-po-client-metadata["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]+/giu, '$1[redacted]'),
    );
  };
  const [assetsDir, pwaDir] = await Promise.all([
    resolveAssetsDir(options.assetsDir, webHost),
    packagedPwaDir(webHost),
  ]);
  const headlessUrl = new URL(options.headlessUrl ?? DEFAULT_HEADLESS_URL);
  const hosts = new Map<string, CockpitHost>();
  const hostSockets = new Map<string, Set<WebSocket>>();
  const relayBudget = createRelayBudgetLedger(
    options.wsRelay?.maxAggregateBufferedBytes ?? DEFAULT_DEV_PROXY_SOCKET_LIMITS.maxAggregateBufferedBytes,
  );
  const browserAccounts = new Map<string, BrowserAccount>();
  let cloudCredential: CloudCredential | undefined;
  const closeHostSockets = (key: string): void => {
    for (const socket of hostSockets.get(key) ?? []) socket.terminate();
    hostSockets.delete(key);
  };
  const {
    maxBodyBytesTotal = 64 * 1024 * 1024,
    maxBodyRequests = 32,
    headerTimeoutMs = 30000,
  } = options.httpLimits ?? {};
  if (
    ![maxBodyBytesTotal, maxBodyRequests, headerTimeoutMs].every((n) => Number.isSafeInteger(n) && n > 0) ||
    headerTimeoutMs > 2147483647
  )
    throw new RangeError('Invalid HTTP limits');
  const readBody = createBodyReader(maxBodyBytesTotal, maxBodyRequests);
  // Local wake requests wait for the recovery queue. Keep tiny bodies off the upload budget.
  const readWake = options.httpLimits ? readBody : createBodyReader(128 * 1024, 128);
  let presentationOrigin: string | undefined;
  const server = webHost.http.createServer((request, response) => {
    if (closing) {
      response.destroy();
      return;
    }
    const url = parseRequestUrl(request);
    if (!url) {
      writeJson(response, 400, { error: 'Invalid request URL.' });
      return;
    }
    const localAccountMatch = LOCAL_CLOUD_ACCOUNT_ROUTE.exec(url.pathname);
    if (localAccountMatch) {
      response.setHeader('cache-control', 'no-store');
      if (options.localAccountMode !== 'standalone-broker') {
        writeJson(response, 404, { error: 'Local cloud account is not available in this mode.' });
        return;
      }
      const action = localAccountMatch[1];
      const isGet = request.method === 'GET';
      const isPost = request.method === 'POST';
      if ((!action && !isGet) || (action && !isPost)) {
        writeJson(response, 405, { error: 'Method not allowed.' });
        return;
      }
      if (!isLocalPresentationRequest(request, presentationOrigin, isGet)) {
        writeJson(response, 403, { error: 'Local cloud account requires the local presentation origin.' });
        return;
      }
      if (isPost && request.headers['x-po-csrf'] !== '1') {
        writeJson(response, 403, { error: 'Local cloud account mutation requires x-po-csrf header.' });
        return;
      }
      if (options.localCloudNonOwner || !options.localCloudAccount) {
        if (isGet) {
          writeJson(response, 200, {
            account: { signedIn: false, verified: true, offline: false },
            nonOwner: true,
          });
        } else {
          writeJson(response, 409, { error: 'Another local Po server owns the Cloud account for this home.' });
        }
        return;
      }
      const localAccount = options.localCloudAccount;
      void (async () => {
        try {
          if (!action) {
            writeJson(response, 200, await localAccount.state());
            return;
          }
          if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
            writeJson(response, 400, { error: 'Use a JSON account request.' });
            return;
          }
          const body: unknown = JSON.parse(UTF8_DECODER.decode(await readBody(request, response)));
          if (action === 'enrollment') {
            try {
              const result = await browserEnrollment(localAccount, body, async (payload) => {
                if (!options.headlessToken || !presentationOrigin) throw new Error('Host not registered.');
                const upstream = await FetchHttpClient.Fetch.defaultValue()(
                  new URL('/api/remote/browser-enrollment', headlessUrl),
                  {
                    method: 'POST',
                    redirect: 'error',
                    signal: AbortSignal.timeout(20000),
                    headers: {
                      'content-type': 'application/json',
                      origin: new URL(presentationOrigin).origin,
                      'x-po-token': options.headlessToken,
                      'x-po-web-registration': options.headlessToken,
                    },
                    body: JSON.stringify(payload),
                  },
                );
                if (!upstream.ok) throw new Error('Host refused enrollment.');
                return upstream.json();
              });
              writeJson(response, 200, result);
            } catch (error) {
              if (error instanceof CloudEnrollmentUnavailable) {
                writeJson(response, 502, { error: 'Cloud enrollment unavailable.', upstreamStatus: error.status });
              } else {
                writeJson(response, 403, { error: 'Enrollment refused.' });
              }
            }
            return;
          }
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 0) {
            throw new Error('Unexpected account fields.');
          }
          if (action === 'sign-in') {
            writeJson(response, 202, await localAccount.begin());
          } else if (action === 'cancel') {
            await localAccount.cancel();
            writeJson(response, 200, await localAccount.state());
          } else {
            await localAccount.signOut();
            writeJson(response, 200, await localAccount.state());
          }
        } catch (error) {
          writeJson(response, bodyFailure(error), {
            error: error instanceof Error ? error.message : 'Account request failed.',
          });
        }
      })();
      return;
    }
    if (url.pathname === HOSTS_API || url.pathname.startsWith(`${HOSTS_API}/`)) {
      if (!isLocalPresentationRequest(request, presentationOrigin, request.method === 'GET')) {
        writeJson(response, 403, { error: 'Host management requires the local presentation origin.' });
        return;
      }
      const cloudRoute = url.pathname === CLOUD_CREDENTIAL_API || url.pathname === `${HOSTS_API}/${CLOUD_HOST_KEY}`;
      const desktopAuthorized = options.isDesktopAuthorized ? options.isDesktopAuthorized() : true;
      if (cloudRoute && (!desktopAuthorized || !hasCloudKey(request, options.cloudKey, webHost.crypto))) {
        writeJson(response, 403, { error: 'Po Cloud requires the desktop launch key.' });
        return;
      }
      const accountRoute =
        /^\/api\/hosts\/([A-Za-z0-9_-]{1,80})\/account(?:\/(sign-in|cancel|sign-out|pairing-proof|team))?$/u.exec(
          url.pathname,
        );
      void (async () => {
        try {
          if (accountRoute) {
            response.setHeader('cache-control', 'no-store');
            const [, key, action] = accountRoute;
            const entry = hosts.get(key);
            if (!entry || key === CLOUD_HOST_KEY) {
              writeJson(response, key === CLOUD_HOST_KEY ? 403 : 404, {
                error: 'No local browser account is available for this host.',
              });
              return;
            }
            if ((!action && request.method !== 'GET') || (action && request.method !== 'POST')) {
              writeJson(response, 405, { error: 'Method not allowed.' });
              return;
            }
            if (closing || response.destroyed) return;
            let account = browserAccounts.get(key);
            if (!account) {
              account = createBrowserAccount({ issuer: entry.origin });
              browserAccounts.set(key, account);
            }
            if (!action) {
              writeJson(response, 200, await account.state());
              return;
            }
            if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
              writeJson(response, 400, { error: 'Use a JSON account request.' });
              return;
            }
            const body: unknown = JSON.parse(UTF8_DECODER.decode(await readBody(request, response)));
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid account request.');
            if (action !== 'pairing-proof' && action !== 'team' && Object.keys(body).length !== 0)
              throw new Error('Unexpected account fields.');
            if (action === 'sign-in') writeJson(response, 202, await account.begin());
            else if (action === 'pairing-proof') writeJson(response, 200, await account.pairingProof(body));
            else if (action === 'team') writeJson(response, 200, await account.team(body));
            else {
              if (action === 'cancel') await account.cancel();
              else await account.signOut();
              writeJson(response, 200, await account.state());
            }
          } else if (url.pathname === CLOUD_CREDENTIAL_API) {
            if (request.method === 'PUT') {
              const next = readCloudCredential(JSON.parse(UTF8_DECODER.decode(await readBody(request, response))));
              if (
                options.accountRelay &&
                cloudCredential &&
                (next.org !== cloudCredential.org || next.cookie !== cloudCredential.cookie)
              )
                closeHostSockets(CLOUD_HOST_KEY);
              cloudCredential = next;
              writeJson(response, 200, { stored: true });
            } else if (request.method === 'DELETE') {
              const removed = cloudCredential !== undefined;
              cloudCredential = undefined;
              closeHostSockets(CLOUD_HOST_KEY);
              writeJson(response, 200, { removed });
            } else writeJson(response, 405, { error: 'Method not allowed.' });
          } else if (request.method === 'GET' && url.pathname === HOSTS_API) {
            const targets: HostInventoryTarget[] = [
              { origin: headlessUrl, headers: proxyHeaders(request, options.headlessToken) },
            ];
            const candidates = [...hosts.values()].map((entry) => {
              const headers =
                entry.hostKey === CLOUD_HOST_KEY
                  ? hasCloudKey(request, options.cloudKey, webHost.crypto) && cloudCredential !== undefined
                    ? cloudProxyHeaders(request, cloudCredential)
                    : undefined
                  : hostProxyHeaders(request, entry.hostKey, entry.origin, webHost.crypto);
              const index = headers ? targets.push({ origin: entry.origin, headers }) - 1 : undefined;
              return { entry, index };
            });
            const controller = new AbortController();
            const cancel = () => controller.abort();
            response.once('close', cancel);
            const snapshots = await fetchHostInventories(targets, { signal: controller.signal }).finally(() => {
              response.off('close', cancel);
            });
            if (response.destroyed) return;
            const localInventory = snapshots[0];
            const entries = candidates.map(({ entry, index }) => {
              const remote = index === undefined ? undefined : snapshots[index];
              const verified =
                localInventory?.networkId &&
                remote?.networkId === localInventory.networkId &&
                typeof remote.hostId === 'string' &&
                Object.hasOwn(localInventory.webPlugins ?? {}, remote.hostId)
                  ? remote.hostId
                  : undefined;
              // The canonical host id is exposed only when this host's verified map names it.
              return verified === undefined
                ? { ...entry, packages: [] }
                : { ...entry, hostId: verified, packages: localInventory?.webPlugins?.[verified] ?? [] };
            });
            response.setHeader('cache-control', 'no-store');
            writeJson(response, 200, { hosts: entries });
          } else if (request.method === 'POST' && url.pathname === HOSTS_API) {
            const entry = readCockpitHost(JSON.parse(UTF8_DECODER.decode(await readBody(request, response))));
            if (entry.hostKey === CLOUD_HOST_KEY && !hasCloudKey(request, options.cloudKey, webHost.crypto)) {
              writeJson(response, 403, { error: 'Po Cloud requires the desktop launch key.' });
              return;
            }
            if (hosts.has(entry.hostKey)) {
              writeJson(response, 409, { error: 'Host already exists. Remove it before replacing it.' });
              return;
            }
            hosts.set(entry.hostKey, entry);
            writeJson(response, 201, entry);
          } else if (request.method === 'DELETE' && url.pathname.startsWith(`${HOSTS_API}/`)) {
            const key = url.pathname.slice(HOSTS_API.length + 1);
            const removed = hosts.delete(key);
            // The credential follows the host entry, so a rebound cloud origin never receives the old session.
            if (key === CLOUD_HOST_KEY) cloudCredential = undefined;
            closeHostSockets(key);
            const account = browserAccounts.get(key);
            browserAccounts.delete(key);
            await account?.close();
            writeJson(response, removed ? 200 : 404, { removed });
          } else writeJson(response, 405, { error: 'Method not allowed.' });
        } catch (error) {
          writeJson(response, bodyFailure(error), {
            error: accountRoute
              ? 'The account request could not finish. Try again.'
              : error instanceof Error
                ? error.message
                : 'Invalid host.',
          });
        }
      })();
      return;
    }
    if (url.pathname.startsWith('/hosts/')) {
      const [, , key, ...parts] = url.pathname.split('/');
      if (key === CLOUD_HOST_KEY && !hasCloudKey(request, options.cloudKey, webHost.crypto)) {
        writeJson(response, 403, { error: 'Po Cloud requires the desktop launch key.' });
        return;
      }
      const entry = hosts.get(key);
      if (entry === undefined) {
        writeJson(response, 404, { error: 'Unknown host.' });
        return;
      }
      if (
        key !== CLOUD_HOST_KEY &&
        !isLocalPresentationRequest(request, presentationOrigin, request.method === 'GET' || request.method === 'HEAD')
      ) {
        writeJson(response, 403, { error: 'Host proxy requests require the local presentation origin.' });
        return;
      }
      const credential = key === CLOUD_HOST_KEY ? cloudCredential : undefined;
      if (key === CLOUD_HOST_KEY && credential === undefined) {
        writeJson(response, 401, { error: 'Po Cloud is not signed in.' });
        return;
      }
      request.url = `/${parts.join('/')}${url.search}`;
      if (
        credential &&
        (request.headers[CLOUD_ORG_HEADER] !== credential.org ||
          (parts[0] === 'api' && parts[1] === 'orgs' && parts[2] !== encodeURIComponent(credential.org)))
      ) {
        writeJson(response, 403, { error: 'Po Cloud organization mismatch.' });
        return;
      }
      // Retain the same management and registration restrictions as unprefixed routes.
      const pathname = parseRequestUrl(request)?.pathname;
      if (pathname === undefined) {
        writeJson(response, 400, { error: 'Invalid request URL.' });
        return;
      }
      if (
        isSessionMcpManagementPath(pathname) ||
        pathname === '/api/remote/frontend' ||
        pathname === '/api/plugins/remote/frontend' ||
        REMOTE_TRANSPORT_CONTROL.test(pathname)
      ) {
        writeJson(response, 403, { error: 'Host management route refused.' });
        return;
      }
      // Gateways serve the org API at the same /hosts/cloud path the cockpit uses, so the cloud path passes unchanged.
      const relay =
        credential &&
        (ACCOUNT_RELAY.test(pathname) ||
          pathname === '/api/auth/bootstrap' ||
          pathname === '/api/owner/relay-computers');
      if (
        relay &&
        (!options.accountRelay || !isLocalPresentationRequest(request, presentationOrigin, request.method === 'GET'))
      ) {
        writeJson(response, 403, { error: 'Account relay unavailable.' });
        return;
      }
      if (key === CLOUD_HOST_KEY && !relay) request.url = `${CLOUD_PROXY_PREFIX}${request.url}`;
      void proxyHttp(
        request,
        response,
        new URL(entry.origin),
        undefined,
        notice,
        readBody,
        headerTimeoutMs,
        webHost,
        key,
        credential,
      );
      return;
    }
    if (url.pathname === '/api/remote/frontend' || url.pathname === '/api/plugins/remote/frontend') {
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'Not found.' }));
      return;
    }
    if (REMOTE_TRANSPORT_CONTROL.test(url.pathname)) {
      if (!isLocalPresentationRequest(request, presentationOrigin, true) || request.headers['x-po-csrf'] !== '1') {
        writeJson(response, 403, { error: 'Remote access setup requires the local presentation origin.' });
        return;
      }
    }
    const clientDeviceMutation = isClientDeviceMutation(request);
    if (isSessionMcpManagementPath(url.pathname) || clientDeviceMutation) {
      const expected = presentationOrigin === undefined ? undefined : new URL(presentationOrigin);
      const suppliedOrigin = request.headers.origin;
      const hostMatches = expected !== undefined && request.headers.host?.toLowerCase() === expected.host.toLowerCase();
      const originMatches = suppliedOrigin === undefined || suppliedOrigin === expected?.origin;
      const mutating = request.method !== 'GET' && request.method !== 'HEAD';
      const csrfMatches =
        !mutating || request.headers[clientDeviceMutation ? 'x-po-csrf' : SESSION_MCP_CSRF_HEADER] === '1';
      if (!hostMatches || !originMatches || !csrfMatches) {
        writeJson(response, 403, {
          error: clientDeviceMutation ? 'Client device request refused.' : 'Session MCP management request refused.',
        });
        return;
      }
    }
    if (ORG_LIBRARY_ROUTE.test(url.pathname)) {
      const mode = options.localAccountMode;
      const desktopAuthorized = options.isDesktopAuthorized ? options.isDesktopAuthorized() : true;
      if (mode === 'external-or-remote' || (mode === 'desktop-broker' && !desktopAuthorized)) {
        writeJson(response, 403, { error: 'Organization plugin library requires a local broker.' });
        return;
      }
      if (mode === 'standalone-broker' || mode === 'desktop-broker') {
        const isGet = request.method === 'GET';
        const isPost = request.method === 'POST';
        if (!isLocalPresentationRequest(request, presentationOrigin, isGet)) {
          writeJson(response, 403, { error: 'Organization plugin library requires the local presentation origin.' });
          return;
        }
        if (isPost && request.headers['x-po-csrf'] !== '1') {
          writeJson(response, 403, { error: 'Organization plugin library mutation requires x-po-csrf header.' });
          return;
        }
      }
    }
    if (url.pathname === '/api/health' && request.method === 'GET') {
      const headlessHealth = options.getHeadlessHealth?.();
      if (headlessHealth?.state === 'Degraded') {
        writeJson(response, 503, { ok: false, role: 'web', state: 'Degraded', headless: headlessHealth });
        return;
      }
    }
    if (
      url.pathname.startsWith('/api/') ||
      isSessionMcpProxyPath(url.pathname) ||
      url.pathname === '/bundle-manifest.json' ||
      url.pathname.startsWith('/bundle-assets/')
    ) {
      const wake =
        request.method === 'POST' && /^\/api\/workspaces\/[^/]+\/sessions\/[^/]+\/revive$/u.test(url.pathname);
      const small = Number(request.headers['content-length']) <= 1024 && !request.headers['transfer-encoding'];
      void proxyHttp(
        request,
        response,
        headlessUrl,
        options.headlessToken,
        notice,
        wake && small ? readWake : readBody,
        wake ? (options.httpLimits?.headerTimeoutMs ?? 120_000) : headerTimeoutMs,
        webHost,
      );
      return;
    }
    // Browser device keys and the account broker must share the registered origin.
    // Canonicalize loopback document navigation only, never API requests or arbitrary Host values.
    const documentRequest =
      request.method === 'GET' &&
      request.headers.accept?.includes('text/html') &&
      request.headers['sec-fetch-dest'] === 'document';
    const originProbe = request.method === 'HEAD' && url.pathname === '/';
    if (options.localAccountMode === 'standalone-broker' && presentationOrigin && (documentRequest || originProbe)) {
      const target = new URL(presentationOrigin);
      const alias =
        target.hostname === '127.0.0.1' ? 'localhost' : target.hostname === 'localhost' ? '127.0.0.1' : undefined;
      if (alias && request.headers.host === `${alias}:${target.port}`) {
        // An installed service worker serves the verified shell without requesting the document.
        if (originProbe) {
          response.writeHead(204, { 'x-po-presentation-origin': target.origin, 'cache-control': 'no-store' });
          response.end();
          return;
        }
        target.pathname = url.pathname;
        target.search = url.search;
        response.writeHead(302, { location: target.href, 'cache-control': 'no-store' });
        response.end();
        return;
      }
    }
    void writeStatic(request, response, assetsDir, pwaDir, webHost).catch((error: unknown) => {
      notice(`static request failed: ${String(error)}`);
      response.destroy();
    });
  });
  const sockets = new Set<WebSocket>();
  let closing = false;
  const registrationLifetime = new AbortController();
  /** Announces this presentation origin so the headless server accepts it as a remote frontend. */
  const registerFrontend = async (): Promise<boolean> => {
    if (presentationOrigin === undefined || closing) return false;
    try {
      const registration = await FetchHttpClient.Fetch.defaultValue()(new URL('/api/remote/frontend', headlessUrl), {
        method: 'POST',
        signal: AbortSignal.any([registrationLifetime.signal, AbortSignal.timeout(REGISTRATION_TIMEOUT_MS)]),
        headers: {
          'content-type': 'application/json',
          ...(options.headlessToken ? { 'x-po-token': options.headlessToken } : {}),
          ...(options.headlessToken ? { 'x-po-web-registration': options.headlessToken } : {}),
        },
        body: JSON.stringify({ origin: presentationOrigin }),
      });
      if (!registration.ok) notice(`remote web registration failed (${String(registration.status)})`);
      await registration.body?.cancel();
      return registration.ok;
    } catch (error) {
      if (!closing)
        notice(`remote web registration failed (${error instanceof Error ? error.message : String(error)})`);
      return false;
    }
  };
  let registrationGeneration = 0;
  let wakeRegistration: (() => void) | undefined;
  let reregistering: Promise<void> | undefined;
  /**
   * A ready child or 1012 close means the headless server forgot this origin.
   * Retry registration until it succeeds for the latest requested generation,
   * keeping at most one registration request in flight at a time.
   */
  const scheduleRegistration = (): void => {
    if (closing) return;
    registrationGeneration += 1;
    wakeRegistration?.();
    reregistering ??= (async () => {
      let delay = REREGISTER_POLL_MS;
      while (!closing) {
        const targetGeneration = registrationGeneration;
        if (await registerFrontend()) {
          if (registrationGeneration === targetGeneration) return;
          delay = REREGISTER_POLL_MS;
          continue;
        }
        if (closing) return;
        if (registrationGeneration !== targetGeneration) {
          delay = REREGISTER_POLL_MS;
          continue;
        }
        await Effect.runPromise(
          Effect.callback<void>((resume) => {
            const done = () => {
              clearTimeout(timer);
              registrationLifetime.signal.removeEventListener('abort', done);
              if (wakeRegistration === done) wakeRegistration = undefined;
              resume(Effect.void);
            };
            wakeRegistration = done;
            const timer = setTimeout(done, delay);
            registrationLifetime.signal.addEventListener('abort', done, { once: true });
            return Effect.sync(() => {
              clearTimeout(timer);
              registrationLifetime.signal.removeEventListener('abort', done);
              if (wakeRegistration === done) wakeRegistration = undefined;
            });
          }),
        );
        delay =
          registrationGeneration !== targetGeneration
            ? REREGISTER_POLL_MS
            : Math.min(delay * 2, REREGISTER_MAX_DELAY_MS);
      }
    })().finally(() => {
      reregistering = undefined;
    });
  };
  const webSockets = webHost.http.createWebSocketServer();

  server.on('upgrade', (request, socket, head) => {
    if (closing) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const incoming = parseRequestUrl(request);
    if (!incoming) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    let target = headlessUrl;
    let hostKey: string | undefined;
    let credential: CloudCredential | undefined;
    let relaySocket: string | undefined;
    if (incoming.pathname.startsWith('/hosts/')) {
      const [, , key, ...parts] = incoming.pathname.split('/');
      if (key === CLOUD_HOST_KEY && !hasCloudKey(request, options.cloudKey, webHost.crypto)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      const entry = hosts.get(key);
      if (entry === undefined) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      if (key !== CLOUD_HOST_KEY && !isLocalPresentationRequest(request, presentationOrigin, false)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      if (key === CLOUD_HOST_KEY) {
        credential = cloudCredential;
        if (credential === undefined) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          return;
        }
        const org = request.headers[CLOUD_ORG_HEADER];
        relaySocket = ACCOUNT_RELAY.exec('/' + parts.join('/'))?.[1];
        if (
          relaySocket
            ? !options.accountRelay ||
              !isLocalPresentationRequest(request, presentationOrigin, false) ||
              !matchesRelayOrg(incoming.searchParams, credential.org) ||
              (org !== undefined && org !== credential.org)
            : parts[0] !== 'api' ||
              parts[1] !== 'orgs' ||
              parts[2] !== encodeURIComponent(credential.org) ||
              (org !== undefined && org !== credential.org)
        ) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
      }
      hostKey = key;
      target = new URL(entry.origin);
      request.url = `/${parts.join('/')}${incoming.search}`;
    }
    const socketPath = relaySocket ?? parseRequestUrl(request)?.pathname;
    if (socketPath === undefined) {
      socket.destroy();
      return;
    }
    // Validate the underlying Po socket without removing the upstream organization pin.
    if (!parsePoSocketPath(credential ? socketPath.replace(/^\/api\/orgs\/[^/]+\//u, '/api/') : socketPath)) {
      socket.destroy();
      return;
    }
    if (hostKey === CLOUD_HOST_KEY && !relaySocket) request.url = `${CLOUD_PROXY_PREFIX}${request.url}`;
    webHost.http.handleUpgrade(webSockets, request, socket, head, (client) => {
      sockets.add(client);
      if (hostKey !== undefined) {
        const owned = hostSockets.get(hostKey) ?? new Set<WebSocket>();
        owned.add(client);
        hostSockets.set(hostKey, owned);
      }
      const upstreamUrl = upstreamRequestUrl(request, target);
      upstreamUrl.protocol = upstreamUrl.protocol === 'https:' ? 'wss:' : 'ws:';
      const protocol = request.headers['sec-websocket-protocol'];
      relayDevProxySocket(client, {
        createWebSocket: webHost.http.createWebSocket,
        port: Number(upstreamUrl.port),
        upstreamPath: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        target: upstreamUrl.href,
        headers:
          hostKey === undefined
            ? wsHeaders(request, options.headlessToken)
            : credential !== undefined
              ? relaySocket
                ? { cookie: credential.cookie, origin: target.origin }
                : { cookie: credential.cookie, [CLOUD_ORG_HEADER]: credential.org }
              : {
                  cookie: hostProxyHeaders(request, hostKey, target.origin, webHost.crypto).cookie ?? '',
                  origin: target.origin,
                },
        protocols: typeof protocol === 'string' ? protocol : undefined,
        upstreamLostCode: SERVICE_RESTART,
        limits: options.wsRelay,
        budget: relayBudget,
        onNotice: notice,
        onClose: (code) => {
          sockets.delete(client);
          if (hostKey !== undefined) hostSockets.get(hostKey)?.delete(client);
          if (hostKey === undefined && code === SERVICE_RESTART) scheduleRegistration();
        },
      });
    });
  });

  const listening = await Effect.runPromise(
    Effect.result(
      Effect.callback<void, ListenerFailure>((resume) => {
        const onError = (original: Error) => resume(Effect.fail(new ListenerFailure({ original })));
        server.once('error', onError);
        try {
          server.listen(options.port, host, () => {
            server.off('error', onError);
            resume(Effect.void);
          });
        } catch (error) {
          server.off('error', onError);
          onError(error instanceof Error ? error : new Error(String(error)));
        }
      }),
    ),
  );
  if (listening._tag === 'Failure') {
    webSockets.close();
    throw listening.failure.original;
  }
  const address = server.address();
  if (address === null || typeof address === 'string') {
    await Effect.runPromise(
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
    );
    throw new Error('The web presentation server did not expose a TCP address.');
  }
  const url = `http://${host}:${String(address.port)}`;
  presentationOrigin = url;
  const removeReadyCallback = options.onHeadlessReady?.(scheduleRegistration);
  if (!(await registerFrontend())) scheduleRegistration();
  let closePromise: Promise<void> | undefined;
  return {
    url,
    port: address.port,
    close: () =>
      (closePromise ??= (async () => {
        closing = true;
        removeReadyCallback?.();
        registrationLifetime.abort();
        for (const socket of sockets) socket.terminate();
        sockets.clear();
        webSockets.close();
        // Keep the 503 upgrade response during registration cancellation, but never
        // let an uncooperative registration hold the listener indefinitely.
        const registration = reregistering;
        const drained =
          registration &&
          (await Effect.runPromise(
            Effect.result(
              Effect.tryPromise({ try: () => registration, catch: (original) => new ProxyFailure({ original }) }).pipe(
                Effect.timeout(500),
              ),
            ),
          ));
        const listener = Effect.runPromise(
          Effect.result(
            Effect.callback<void, ListenerFailure>((resume) => {
              server.close((original) =>
                resume(original ? Effect.fail(new ListenerFailure({ original })) : Effect.void),
              );
              // Stop accepting first, then disconnect long-lived requests so their upstream fetches abort.
              server.closeAllConnections();
            }),
          ),
        );
        const accounts = [...browserAccounts.values()];
        browserAccounts.clear();
        const [closed, results] = await Promise.all([
          listener,
          Promise.allSettled(accounts.map(async (account) => account.close())),
        ]);
        const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
        if (drained?._tag === 'Failure')
          failures.push(drained.failure._tag === 'ProxyFailure' ? drained.failure.original : drained.failure);
        if (closed._tag === 'Failure') failures.push(closed.failure.original);
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'Web presentation shutdown failed');
      })()),
  };
}
