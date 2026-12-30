import { DEV_PROXY_PREFIX } from '../../constants/remoteContract';
import { loopbackFor, type LoopbackAddress, type LoopbackProbe, type LoopbackRunEffect } from '../loopbackAddress';
import type { RemoteTimer } from '../remoteJobs';

/**
 * One HTTP request forwarded to a local dev server, the way nginx would.
 *
 * Three rewrites are not optional, and each one is a bug report waiting to
 * happen if it is skipped:
 *
 * - `Host` becomes the upstream's own address. Vite's `server.allowedHosts`
 *   and Next's dev-origin check refuse a request whose Host they do not
 *   recognize, so forwarding the cockpit's public hostname makes the dev
 *   server answer with a block page rather than the app.
 * - A root-relative `Location` gains the prefix, or the first redirect walks
 *   the browser out of the proxy and into the cockpit.
 * - `Set-Cookie` with `Path=/` is narrowed to the prefix, or the dev app's
 *   session cookie is sent on every cockpit request for the rest of the day.
 *
 * The cockpit's own cookies are removed on the way out. nginx would forward
 * them, but `__Host-po_device` is a bearer credential for the cockpit and
 * the dev server has no use for it. Handing it to an unaudited dev dependency,
 * or into its request log, is a leak with no upside.
 */

/** Headers that describe one hop and must not be copied onto the next. */
const HOP_BY_HOP: readonly string[] = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade'];
/** Set from the target rather than copied, so the browser's value never reaches the upstream. */
const REPLACED = new Set(['host']);
/** Cookies belonging to the cockpit rather than to the proxied application. */
const COCKPIT_COOKIE_MARKER = 'po';
const BAD_GATEWAY = 502;
const NO_BODY_STATUSES = new Set([204, 304]);

export interface ForwardInput {
  /** The registered target's name, which is also its path segment. */
  name: string;
  port: number;
  /** Path and query exactly as the browser sent them, prefix included. */
  upstreamPath: string;
  method: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  /** The scheme the browser used, which is https whenever a tunnel is in front. */
  forwardedProto: string;
  /** The Host the browser addressed, for an app that builds absolute URLs. */
  forwardedHost: string | undefined;
  signal?: AbortSignal;
  loopbackProbe?: LoopbackProbe;
  timer?: RemoteTimer;
  runEffect?: LoopbackRunEffect;
  /** Host-provided HTTP loopback transport preserving streaming bodies, custom Host, and cancellation. */
  transport?: DevProxyTransport;
}

export interface DevProxyRequest {
  readonly host: LoopbackAddress;
  readonly port: number;
  readonly path: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly signal?: AbortSignal;
}

export interface DevProxyResponse {
  readonly status?: number;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: ReadableStream<Uint8Array> | null;
}

export type DevProxyTransport = (request: DevProxyRequest) => Promise<DevProxyResponse>;

/** An IPv6 literal needs brackets before it can be a Host header value. */
function hostHeader(host: LoopbackAddress, port: number): string {
  return host.includes(':') ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
}

/** Drops the cockpit's cookies and keeps the application's own. */
function filterCookies(raw: string): string | undefined {
  const kept = raw
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair !== '' && !pair.slice(0, pair.indexOf('=')).toLowerCase().includes(COCKPIT_COOKIE_MARKER));
  return kept.length === 0 ? undefined : kept.join('; ');
}

function outgoingHeaders(input: ForwardInput, host: LoopbackAddress): Record<string, string> {
  const out: Record<string, string> = {};
  input.headers.forEach((value, key) => {
    const normalized = key.toLowerCase();
    if (HOP_BY_HOP.includes(normalized) || REPLACED.has(normalized)) return;
    if (normalized === 'cookie') {
      const kept = filterCookies(value);
      if (kept !== undefined) out.cookie = kept;
      return;
    }
    out[key] = value;
  });
  out.host = hostHeader(host, input.port);
  out['x-forwarded-proto'] = input.forwardedProto;
  if (input.forwardedHost !== undefined) out['x-forwarded-host'] = input.forwardedHost;
  // Read by frameworks that can self-configure their base path. Vite and Next
  // ignore it and need their own `base`/`basePath`, which is documented.
  out['x-forwarded-prefix'] = `${DEV_PROXY_PREFIX}${input.name}`;
  return out;
}

/** Prefixes a root-relative redirect so it stays inside the proxied target. */
function rewriteLocation(value: string, name: string): string {
  const mount = `${DEV_PROXY_PREFIX}${name}`;
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith(`${mount}/`)) return value;
  return `${mount}${value}`;
}

/**
 * Narrows a cookie's Path to the proxied mount.
 *
 * A dev app setting `Path=/` means it on its own origin, where it is the only
 * tenant. Here it is not, so the attribute is rewritten rather than honoured.
 * A cookie with no Path at all already defaults to the request's directory,
 * which is inside the mount, so it is left alone.
 */
function rewriteSetCookie(value: string, name: string): string {
  const mount = `${DEV_PROXY_PREFIX}${name}/`;
  return value.replaceAll(/;\s*path=([^;]*)/giu, (_match, current: string) => {
    const trimmed = current.trim();
    if (trimmed.startsWith(mount)) return `; Path=${trimmed}`;
    const suffix = trimmed === '/' || trimmed === '' ? '' : trimmed.replace(/^\//u, '');
    return `; Path=${mount}${suffix}`;
  });
}

function responseHeaders(rawHeaders: DevProxyResponse['headers'], name: string): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    const normalized = key.toLowerCase();
    if (value === undefined || HOP_BY_HOP.includes(normalized)) continue;
    if (normalized === 'set-cookie') {
      // The only header that legitimately repeats, so it is appended rather
      // than set; joining several cookies into one value discards all but one.
      for (const cookie of typeof value === 'string' ? [value] : value) {
        headers.append('set-cookie', rewriteSetCookie(cookie, name));
      }
      continue;
    }
    const single = typeof value === 'string' ? value : value.join(', ');
    headers.set(key, normalized === 'location' ? rewriteLocation(single, name) : single);
  }
  return headers;
}

/**
 * Forwards one request and returns the upstream's answer.
 *
 * Both bodies stream. A dev server sends multi-megabyte source maps and
 * receives file uploads, and buffering either would hold the whole thing in
 * memory for no benefit.
 */
export async function forwardToDevServer(input: ForwardInput): Promise<Response> {
  if (input.transport === undefined) {
    throw new Error('Dev proxy forwarding requires an injected devProxyTransport capability.');
  }
  const host = await loopbackFor(input.port, input.loopbackProbe, input.timer, input.runEffect);
  const incoming = await input.transport({
    host,
    port: input.port,
    path: input.upstreamPath,
    method: input.method,
    headers: outgoingHeaders(input, host),
    body: input.body,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  const status = incoming.status ?? BAD_GATEWAY;
  // 204 and 304 carry no body, and constructing one with a stream throws.
  let body: ReadableStream<Uint8Array> | null;
  if (NO_BODY_STATUSES.has(status)) {
    await incoming.body?.cancel();
    body = null;
  } else {
    body = incoming.body;
  }
  return new Response(body, { status, headers: responseHeaders(incoming.headers, input.name) });
}

export { forwardSessionPreview } from './session';
