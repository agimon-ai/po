/**
 * Who may do what, on which listener.
 *
 * The cockpit runs one Hono app behind two sockets: a loopback listener that is
 * open to whoever already has an account on the machine, and a tunnel listener
 * that faces the public internet. Every decision here answers one question
 * about one request, with no I/O, so the whole trust boundary is readable in a
 * single sitting and testable without a server.
 */

import { accountRelayAllows, type AccountRelayScope, type accountRelayHttpRoute } from '@agimon-ai/po-core/protocol';

import {
  PAIRING_ACCOUNT_ROUTE,
  PAIRING_CLAIM_ROUTE,
  PAIRING_PAGE_ROUTE,
  PAIRING_STATUS_ROUTE,
  WEB_DEV_SERVER_PORT,
} from '../../constants/remoteContract';
import {
  DEVICE_AUTH_AUTHENTICATE_ROUTE,
  DEVICE_AUTH_CHALLENGE_ROUTE,
  PASSKEY_AUTH_BEGIN_ROUTE,
  PASSKEY_AUTH_FINISH_ROUTE,
  PASSKEY_REGISTER_BEGIN_ROUTE,
  PASSKEY_REGISTER_FINISH_ROUTE,
  REMOTE_CHANNEL_ROUTE,
  REMOTE_HTTP_ROUTE,
} from '../../constants/remoteContract';

const METHOD_GET = 'GET';
const METHOD_HEAD = 'HEAD';
const METHOD_POST = 'POST';
/** Cloudflare's edge speaks to us on 443, so the Host it forwards may or may not carry the port. */
const HTTPS_DEFAULT_PORT = '443';

export type GuardListener = 'local' | 'tunnel';

export type OriginVerdict = 'allow' | 'bad-origin' | 'bad-host' | 'not-ready';

export interface OriginPolicy {
  origins: ReadonlySet<string>;
  hosts: ReadonlySet<string>;
}

export interface OriginVerdictInput {
  listener: GuardListener;
  method: string;
  isUpgrade: boolean;
  origin: string | undefined;
  host: string | undefined;
  local: OriginPolicy;
  /** Undefined until the tunnel reports its hostname; until then nothing on that listener is served. */
  tunnel: OriginPolicy | undefined;
}

/**
 * Which socket a request arrived on.
 *
 * Phrased as allow-only-if-provably-local on purpose. A missing env, an
 * unreadable port, or a socket torn down mid-request all resolve to 'tunnel'
 * and therefore require a credential. The mirror-image phrasing
 * (`port === tunnelPort`) fails open on every one of those.
 */
export function listenerOf(socketLocalPort: number | undefined, loopbackPort: number | undefined): GuardListener {
  if (loopbackPort === undefined || socketLocalPort === undefined) return 'tunnel';
  return socketLocalPort === loopbackPort ? 'local' : 'tunnel';
}

/**
 * The exact package-owned pairing and PWA bootstrap routes the tunnel listener
 * answers directly. They are matched by string equality, never prefixes or
 * wildcards. A contract test pins the list so additions require review.
 *
 * Passkey sign-in and native device sign-in are public because each creates a
 * session by proving a credential: a passkey, or a registered device identity key.
 * Passkey registration is also direct so the self-contained pairing page can run
 * it, but its handlers require the paired device cookie issued only after host
 * approval. Native device registration is not listed: it is sealed only.
 */
export const PUBLIC_PAIRING_ROUTES: readonly {
  method: string;
  path: string;
}[] = [
  { method: METHOD_GET, path: '/' },
  { method: METHOD_GET, path: PAIRING_PAGE_ROUTE },
  { method: METHOD_GET, path: '/manifest.webmanifest' },
  { method: METHOD_GET, path: '/sw.js' },
  { method: METHOD_GET, path: '/pwa/pwa.js' },
  { method: METHOD_GET, path: '/pwa/icon-192.png' },
  { method: METHOD_GET, path: '/pwa/icon-512.png' },
  { method: METHOD_POST, path: PAIRING_CLAIM_ROUTE },
  { method: METHOD_POST, path: PAIRING_ACCOUNT_ROUTE },
  { method: METHOD_GET, path: PAIRING_STATUS_ROUTE },
  { method: METHOD_POST, path: PASSKEY_AUTH_BEGIN_ROUTE },
  { method: METHOD_POST, path: PASSKEY_AUTH_FINISH_ROUTE },
  { method: METHOD_POST, path: PASSKEY_REGISTER_BEGIN_ROUTE },
  { method: METHOD_POST, path: PASSKEY_REGISTER_FINISH_ROUTE },
  { method: METHOD_POST, path: DEVICE_AUTH_CHALLENGE_ROUTE },
  { method: METHOD_POST, path: DEVICE_AUTH_AUTHENTICATE_ROUTE },
];

/**
 * Whether the tunnel listener may answer this request directly.
 *
 * Session requirements for direct routes are enforced by their exact handlers.
 * `path` must be the value the router matched on, which for Hono is
 * `c.req.path`. That value is percent-decoded, so `/%70air` reaches the `/pair`
 * handler; comparing against a separately parsed pathname would let the guard
 * and the router disagree about the same request, which is how an allowlist
 * turns into a bypass.
 */
export function isPublicPairingRoute(method: string, path: string): boolean {
  const wanted = method.toUpperCase();
  return PUBLIC_PAIRING_ROUTES.some((route) => route.method === wanted && route.path === path);
}

/**
 * The only paths the private-network listener answers over plain HTTP: what the Native app's unsealed
 * calls use to pair, sign in with its device key and open the two sealed doors. It is a separate, shorter
 * list than the public tunnel's on purpose: no pairing page, PWA files, passkeys, account sign-in,
 * public shares, dev proxy or computer-to-computer routes. Matched by string equality on the router's path.
 */
export const LAN_NATIVE_ROUTES: readonly { method: string; path: string }[] = [
  { method: METHOD_POST, path: PAIRING_CLAIM_ROUTE },
  { method: METHOD_GET, path: PAIRING_STATUS_ROUTE },
  { method: METHOD_POST, path: DEVICE_AUTH_CHALLENGE_ROUTE },
  { method: METHOD_POST, path: DEVICE_AUTH_AUTHENTICATE_ROUTE },
  { method: METHOD_POST, path: REMOTE_CHANNEL_ROUTE },
  { method: METHOD_POST, path: REMOTE_HTTP_ROUTE },
];

/** The one socket path the private-network listener upgrades. */
export const LAN_SOCKET_PATH = '/api/ws';

/**
 * The relay's live protocol door: one exact POST whose request and response bodies are length-prefixed frames, in
 * place of the WebSocket upgrade the relay cannot carry. Only the private relay answers it. The private network and
 * the tunnel never do, and neither is a generic proxy: it serves `LAN_SOCKET_PATH`'s protocol and nothing else.
 */
export const PRIVATE_RELAY_PROTOCOL_ROUTE = '/api/remote/protocol';

/** The private relay's own route list: the private network's, plus its protocol door. Matched by string equality. */
export const PRIVATE_RELAY_ROUTES: readonly { method: string; path: string }[] = [
  ...LAN_NATIVE_ROUTES,
  { method: METHOD_POST, path: PRIVATE_RELAY_PROTOCOL_ROUTE },
];

export function isPrivateRelayRoute(method: string, path: string): boolean {
  const wanted = method.toUpperCase();
  return PRIVATE_RELAY_ROUTES.some((route) => route.method === wanted && route.path === path);
}

/** The host filters aggregate results and checks current object ACLs after ingress. */
export function cloudRelayAllowed(
  scope: AccountRelayScope | undefined,
  route: ReturnType<typeof accountRelayHttpRoute>,
): boolean {
  if (!route || scope?.view !== true) return false;
  const { workspaceId, sessionId, action } = route;
  if (!workspaceId) return action === 'view';
  if (action === 'view' && !sessionId) return scope.workspaces.some((item) => item.workspaceId === workspaceId);
  return accountRelayAllows(scope, action, workspaceId, sessionId);
}

export function isLanNativeRoute(method: string, path: string): boolean {
  const wanted = method.toUpperCase();
  return LAN_NATIVE_ROUTES.some((route) => route.method === wanted && route.path === path);
}

/**
 * Reads the operator's extra-origin allowlist.
 *
 * The escape hatch for a dev setup this package cannot guess: a second dev
 * server port, a reverse proxy, a `.local` hostname. Comma separated, blanks
 * dropped, so an empty or unset variable adds nothing.
 */
export function allowedOriginsFromEnv(raw: string | undefined): readonly string[] {
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/** Normalizes to scheme://host[:port], lowercased. Undefined for anything unparseable, `null` included. */
function normalizeOrigin(raw: string): string | undefined {
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    // An Origin header that is not a URL is either the opaque `null` or a
    // forgery; neither is on any allowlist, so refusing it is the answer.
    return undefined;
  }
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * What the loopback listener accepts.
 *
 * The port is the one the socket actually bound, not a constant, because the
 * hub takes `--port` and the e2e fixture reserves a random free one. The vite
 * dev server is allowed unconditionally so the documented two-terminal plugin
 * loop keeps working; anything that can bind that port already runs as this
 * user, so the marginal risk is close to nothing.
 */
export function localOriginPolicy(port: number, extraOrigins: readonly string[] = []): OriginPolicy {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  // The dev server's own port belongs here too: vite proxies /api to the hub
  // without `changeOrigin`, so the browser's Host and Origin arrive unchanged
  // and both name 7534 rather than the hub's port.
  for (const listenPort of [port, WEB_DEV_SERVER_PORT]) {
    for (const name of ['127.0.0.1', 'localhost', '[::1]']) {
      const host = `${name}:${String(listenPort)}`;
      hosts.add(host);
      origins.add(`http://${host}`);
    }
  }
  for (const extra of extraOrigins) {
    const normalized = normalizeOrigin(extra);
    if (normalized !== undefined) origins.add(normalized);
  }
  return { origins, hosts };
}

/** Accept only a canonical HTTPS authority, never credentials, a path or a query. */
export function proxyPublicOrigin(raw: string): string {
  const origin = normalizeOrigin(raw);
  if (
    !origin?.startsWith('https://') ||
    ![origin, origin + '/'].includes(raw.toLowerCase()) ||
    new URL(origin).port === '0'
  )
    throw new Error('PO_REMOTE_PUBLIC_ORIGIN must be a canonical HTTPS origin.');
  return origin;
}

/** Only bootstrap and sealed transport, never local control or raw federation. */
export function isProxyRoute(method: string, path: string): boolean {
  return isPublicPairingRoute(method, path) || isLanNativeRoute(method, path);
}

/** What the tunnel listener accepts: its own origin and nothing else. */
export function tunnelOriginPolicy(publicOrigin: string, extraHosts: readonly string[] = []): OriginPolicy {
  const normalized = normalizeOrigin(publicOrigin);
  if (normalized === undefined) throw new Error(`The tunnel origin "${publicOrigin}" is not a URL.`);
  const { host, port } = new URL(normalized);
  const hosts = new Set([host]);
  if (!port) hosts.add(`${host}:${HTTPS_DEFAULT_PORT}`);
  for (const extra of extraHosts) hosts.add(normalizeHost(extra));
  return { origins: new Set([normalized]), hosts };
}

/** A request with a side effect: anything that is not a plain read, plus every socket upgrade. */
function isMutating(method: string, isUpgrade: boolean): boolean {
  if (isUpgrade) return true;
  const wanted = method.toUpperCase();
  return wanted !== METHOD_GET && wanted !== METHOD_HEAD;
}

/**
 * Whether the request's Origin and Host are ones this listener answers to.
 *
 * The loopback listener is lenient about a missing Origin and strict about one
 * that is present. That asymmetry is deliberate: a browser always sends Origin
 * on a socket handshake and on a cross-origin mutation, which is the attack
 * this closes, while curl, the health probe, and the test harness send none and
 * would break for no security gain. It buys nothing against a local program,
 * which can send whatever it likes, and is not meant to.
 *
 * The tunnel listener requires Origin on anything with a side effect and
 * tolerates its absence only on a plain read, because a top-level navigation
 * (following the scanned link) legitimately sends none.
 *
 * Host is checked on both. On the loopback listener that is the DNS-rebinding
 * defence for a well-known port, and it is the only check a socket upgrade gets
 * at all, since the upgrade path never reaches the node-server host parsing.
 */
export function originVerdict(input: OriginVerdictInput): OriginVerdict {
  const policy = input.listener === 'local' ? input.local : input.tunnel;
  // Before the tunnel names itself there is no legitimate traffic to serve and
  // no origin to compare against, so the listener answers nothing at all.
  if (policy === undefined) return 'not-ready';

  if (input.host === undefined || !policy.hosts.has(normalizeHost(input.host))) return 'bad-host';

  if (input.origin === undefined) {
    if (input.listener === 'local') return 'allow';
    return isMutating(input.method, input.isUpgrade) ? 'bad-origin' : 'allow';
  }

  const origin = normalizeOrigin(input.origin);
  if (origin === undefined || !policy.origins.has(origin)) return 'bad-origin';
  return 'allow';
}
