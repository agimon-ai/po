import {
  normalizeClientDeviceName,
  poClientMetadataFrom,
  PO_CLIENT_METADATA_HEADER,
} from '@agimon-ai/po-core/clientMetadata';
import { isPublicSessionMcpRoute, isSessionScopedOAuthRoute } from '@agimon-ai/po-core/sessionMcpContract';
import { pairingPageHeaders, pairingPageHtml } from '@agimon-ai/po-remote/pairingPage';
import {
  DEV_PROXY_PREFIX,
  createSessionRemoteRuntime,
  type SessionRemoteHost,
} from '@agimon-ai/po-remote/remoteContract';
import { builtinTheme, DEFAULT_THEME, themeCssText } from '@agimon-ai/po-theme';
import { BUNDLE_MANIFEST_ROUTE, isSignedBundleManifest, type SignedBundleManifest } from '@agimon-ai/po-web-security';
// Bearer-mode self-host: owner sign-in with the attach token, the owner cookie, the web UI's REST and session
// sockets, and the po-web shell behind that cookie. No Po identity is involved.
import { createHash, timingSafeEqual } from 'virtual:po-worker-crypto';

import { OWNER_LOCKOUT_MS, OWNER_SESSION_TTL_MS, type OwnerSessionRow } from './poOwnerObject';
import { SESSION_ID_HEADER, SESSION_STARTER_HEADER, type PoWorkerEnv } from './poSessionObject';
import { sessionAttentionFields } from './sessionAttention';

export const OWNER_COOKIE = '__Host-po_owner';
/** Mutating cookie requests carry `x-po-csrf: 1`, which a cross-site form cannot set. */
export const CSRF_HEADER = 'x-po-csrf';
export const OWNER_SESSION_ROUTE = '/api/owner/session';
/**
 * The sign-in page. Under `/api/` because po-web's service worker answers every other navigation from the
 * pinned bundle once a browser has paired, which would hide this page from a signed-out owner.
 */
export const SIGN_IN_ROUTE = '/api/owner/sign-in';
export const PAIR_ROUTE = '/pair';
const RAW_BUNDLE_ASSET = /^\/bundle-assets\/(\d+)(\/.+)$/;
/** po-web reads this to talk to the Worker instead of a local hub. It ignores the marker on loopback hosts. */
export const SELF_HOST_META = '<meta name="po-self-host" content="1">';
/** The presentation prefix po-web's cloud hub and session sockets use (`CLOUD_PROXY_PREFIX`). */
const CLOUD_PROXY_PREFIX = '/hosts/cloud';
const MIN_OWNER_TOKEN_LENGTH = 32;
const MAX_SIGN_IN_BODY = 4096;
const OWNER_API = /^\/api\/workspaces(?:\/([^/]+)\/sessions(?:\/([^/]+)(\/(?:ws|submit|receipts\/[^/]+))?)?)?$/;
const WORKSPACE_API = /^\/api\/workspaces\/([^/]+)(?:\/(history|removed))?$/;
const RESTART_API = /^\/api\/workspaces\/[^/]+\/sessions\/[^/]+\/restart$/;
const GENERAL_SESSION_API = '/api/sessions';
const COORDINATOR_HOME_API = '/api/coordinators/home';
/** po-core's machine API mount (providers page, model list) and the profile plugin's launch list. */
const PROVIDER_API = '/api/plugins/po';
const LAUNCH_PROFILES_API = /^\/api\/workspaces\/[^/]+\/plugins\/profile\/launch-profiles$/;
const HOST_PACKAGE_API =
  /^\/api\/(?:settings(?:\/.*)?|plugins\/(?:mcp|log|vault|plugin-settings|plan-modes|team-settings|artifacts|space|browse|calendar|scaffolds)(?:\/.*)?|plugins\/marketplace\/(?:catalog|installs(?:\/[^/]+)?))$/;
const SESSION_HTTP_API =
  /^\/api\/workspaces\/([a-zA-Z0-9_-]{1,128})\/sessions\/([a-zA-Z0-9_-]{1,128})\/(?:plugins\/[a-z][a-z0-9-]*(?:\/.*)?|file|mcp(?:\/.*)?)$/;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;

const digest = (value: string) => createHash('sha256').update(value).digest();
const tokenMatches = (presented: string, token: string) => timingSafeEqual(digest(presented), digest(token));
const plain = (status: number, text: string, headers?: HeadersInit) => new Response(text, { status, headers });
/** The `{ error }` body po-web's hub client shows to the person. */
const apiError = (status: number, error: string) => Response.json({ error }, { status });

function ownerStub(env: PoWorkerEnv) {
  return env.PO_OWNER.get(env.PO_OWNER.idFromName('owner'));
}

/** Only the exact `__Host-` name counts, so a cookie set by a subdomain or another path never admits. */
export function ownerCookie(request: Request): string {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name === OWNER_COOKIE) return value.join('=');
  }
  return '';
}

/**
 * Host must be the Worker's public host. Origin must be its origin, except a GET may omit it. Mutating
 * requests also need the CSRF header. Same rule as po-web's host-management check (httpServer.ts).
 */
function originRefusal(request: Request, env: PoWorkerEnv, url: URL): Response | undefined {
  const expected = new URL(env.PO_SELF_HOST_ORIGIN ?? url.origin);
  const mutating = request.method !== 'GET' && request.method !== 'HEAD';
  const origin = request.headers.get('origin');
  if (
    url.host !== expected.host ||
    (request.headers.get('host') ?? url.host) !== expected.host ||
    (origin !== expected.origin && !(origin === null && !mutating)) ||
    (mutating && request.headers.get(CSRF_HEADER) !== '1')
  )
    return plain(403, 'forbidden');
  return undefined;
}

const setCookie = (value: string, maxAgeSeconds: number) =>
  `${OWNER_COOKIE}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;

/** POST signs in with the attach token, DELETE signs out, GET tells the shell whether it is signed in. */
export async function ownerSessionRoute(request: Request, env: PoWorkerEnv, url: URL, token: string) {
  const refused = originRefusal(request, env, url);
  if (refused) return refused;
  const owner = ownerStub(env);
  if (request.method === 'GET') return Response.json({ signedIn: await owner.verify(ownerCookie(request)) });
  if (request.method === 'DELETE') {
    await owner.signOut(ownerCookie(request));
    return new Response(null, { status: 204, headers: { 'set-cookie': setCookie('', 0) } });
  }
  if (request.method !== 'POST') return plain(405, 'method not allowed');
  if (token.length < MIN_OWNER_TOKEN_LENGTH)
    return plain(503, `owner sign-in needs a PO_ATTACH_TOKEN of at least ${MIN_OWNER_TOKEN_LENGTH} characters`);
  const text = await request.text();
  let presented = '';
  try {
    const body: unknown = text.length <= MAX_SIGN_IN_BODY ? JSON.parse(text) : undefined;
    if (body && typeof body === 'object' && 'token' in body && typeof body.token === 'string') presented = body.token;
  } catch {
    return plain(400, 'expected { "token": "..." }');
  }
  const result = await owner.signIn(tokenMatches(presented, token));
  if (result.status === 'locked')
    return plain(429, 'too many failed sign-ins, try again later', {
      'retry-after': String(OWNER_LOCKOUT_MS / 1000),
    });
  if (result.status === 'refused') return plain(401, 'unauthorized');
  return new Response(null, {
    status: 204,
    headers: { 'set-cookie': setCookie(result.cookie, OWNER_SESSION_TTL_MS / 1000) },
  });
}

/** Po Bloom by day and Po Nord by night, matching /pair and the identity pages. */
const SIGN_IN_THEME = `${themeCssText(DEFAULT_THEME)}@media (prefers-color-scheme: dark){${themeCssText(builtinTheme('po-nord-dark') ?? DEFAULT_THEME)}}`;

/** The one page a signed-out browser may load. Inline and nonce-locked, so it needs no gated asset. */
export function signInPage(): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Sign in to Po</title><style nonce="${nonce}">
${SIGN_IN_THEME}
body{margin:0;min-height:100dvh;display:grid;place-items:center;font:16px/1.5 'IBM Plex Sans',ui-sans-serif,system-ui,sans-serif;background:var(--po-bg);color:var(--po-text)}
form{display:flex;flex-direction:column;gap:.75rem;width:min(24rem,100% - 2.5rem);box-sizing:border-box;padding:2rem;background:var(--po-panel);border:1px solid var(--po-border-soft);border-radius:1rem}
h1{margin:0;font-size:1.25rem;font-weight:600;color:var(--po-hi)}input,button{font:inherit;min-height:44px;padding:.6rem .8rem;border-radius:.5rem;border:1px solid var(--po-border)}
input{background:var(--po-bg);color:var(--po-hi)}button{background:var(--po-selected);border-color:var(--po-selected);color:var(--po-on-selected);font-weight:600;cursor:pointer}
p{margin:0;color:var(--po-dim)}#error{color:var(--po-red)}:focus-visible{outline:2px solid var(--po-green);outline-offset:2px}
</style></head><body><form id="sign-in"><h1>Sign in to Po</h1><p>Enter this Worker's attach token.</p>
<input id="token" type="password" autocomplete="current-password" required aria-label="Attach token">
<button type="submit">Sign in</button><p id="error" role="alert"></p></form>
<script nonce="${nonce}">document.getElementById('sign-in').addEventListener('submit',async(event)=>{event.preventDefault();
const error=document.getElementById('error');error.textContent='';const response=await fetch('${OWNER_SESSION_ROUTE}',{method:'POST',
headers:{'content-type':'application/json','${CSRF_HEADER}':'1'},body:JSON.stringify({token:document.getElementById('token').value})});
if(response.ok){location.replace(location.hash?'${PAIR_ROUTE}'+location.hash:'/');return;}error.textContent=response.status===429?'Too many failed sign-ins. Try again later.':'That token was not accepted.';});</script>
</body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      'x-content-type-options': 'nosniff',
    },
  });
}

function sessionSummary(session: OwnerSessionRow, workspaceId: string) {
  return {
    id: session.id,
    name: session.name,
    workspaceId,
    cwd: '/workspace',
    createdAt: session.created,
    updatedAt: session.created,
    phase: 'idle',
    phaseSince: session.created,
    // Always reachable on demand, like a hub-attached process; clients enable the composer only when attached.
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: false,
    ...sessionAttentionFields(session),
  };
}

async function optionalName(request: Request): Promise<{ name?: string; preset?: string } | undefined> {
  const text = await request.text();
  if (!text) return {};
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    if ('name' in body && typeof body.name !== 'string') return undefined;
    const input = 'name' in body && typeof body.name === 'string' ? { name: body.name } : {};
    if (!('selection' in body) || body.selection == null) return input;
    const { selection } = body;
    if (typeof selection !== 'object' || Array.isArray(selection)) return undefined;
    if (!('preset' in selection)) return input;
    return typeof selection.preset === 'string' ? { ...input, preset: selection.preset } : undefined;
  } catch {
    return undefined;
  }
}

/** Forwards a session socket to its object, named as the bearer socket route names it. */
export function forwardSessionSocket(request: Request, env: PoWorkerEnv, workspaceId: string, sessionId: string) {
  const forwarded = new Request(request);
  forwarded.headers.set(SESSION_ID_HEADER, sessionId);
  // One owner signs in here, so no session names a starter.
  for (const header of ['authorization', 'cookie', 'x-po-cloud-org', 'x-po-cloud-workspace', SESSION_STARTER_HEADER])
    forwarded.headers.delete(header);
  forwarded.headers.set('x-po-cloud-workspace', workspaceId);
  return env.PO_SESSIONS.get(env.PO_SESSIONS.idFromName(`${workspaceId}/${sessionId}`)).fetch(forwarded);
}

const workspaceView = (entry: { id: string; name: string }) => ({ ...entry, root: '/workspace', sessions: [] });

/** The "+" menu's plain session. A Worker session has no folder of its own, so it joins the first workspace. */
async function generalSession(request: Request, owner: ReturnType<typeof ownerStub>): Promise<Response> {
  if (request.method !== 'POST') return apiError(405, 'method not allowed');
  const input = await optionalName(request);
  if (!input) return apiError(400, 'sessions accept an optional name');
  const [first] = await owner.listWorkspaces();
  const created = first && (await owner.createSession(first.id, input.name, input.preset));
  if (!created) return apiError(429, 'This Worker has reached its session limit.');
  return Response.json(
    { sessionId: created.id, workspace: workspaceView(first), session: sessionSummary(created, first.id) },
    { status: 201 },
  );
}

/** One workspace: GET reads it, DELETE removes it with its sessions. History and removed lists are empty. */
async function oneWorkspace(
  request: Request,
  owner: ReturnType<typeof ownerStub>,
  workspaceId: string,
  list: string | undefined,
): Promise<Response> {
  if (!ID.test(workspaceId)) return apiError(404, 'not found');
  if (list) {
    if (request.method !== 'GET') return apiError(405, 'method not allowed');
    return (await owner.hasWorkspace(workspaceId)) ? Response.json({ sessions: [] }) : apiError(404, 'not found');
  }
  if (request.method === 'DELETE')
    return (await owner.deleteWorkspace(workspaceId))
      ? new Response(null, { status: 204 })
      : apiError(404, 'not found');
  if (request.method !== 'GET') return apiError(405, 'Workspaces on this Worker cannot be changed yet.');
  const row = (await owner.listWorkspaces()).find((entry) => entry.id === workspaceId);
  return row ? Response.json({ workspace: workspaceView(row) }) : apiError(404, 'not found');
}

/** Workspace and session REST in the shape po-web's cloud hub reads, plus listed session sockets. */
async function ownerApi(request: Request, env: PoWorkerEnv, path: string): Promise<Response | undefined> {
  const owner = ownerStub(env);
  const clientMetadata = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
  if (clientMetadata.status === 'ok') await owner.observeClientDevice(clientMetadata.metadata);
  if (path === '/api/client-devices' && request.method === 'GET')
    return Response.json({ devices: await owner.listClientDevices() });
  const deviceMatch = /^\/api\/client-devices\/([^/]+)$/.exec(path);
  if (deviceMatch && request.method === 'PATCH') {
    if (request.headers.get(CSRF_HEADER) !== '1') return apiError(403, 'forbidden');
    const body = (await request.json()) as { deviceName?: unknown } | null;
    if (!normalizeClientDeviceName(body?.deviceName)) return apiError(400, 'Invalid client device name.');
    const device = await owner.renameClientDevice(decodeURIComponent(deviceMatch[1]!), body?.deviceName);
    return device ? Response.json({ device }) : apiError(404, 'Device not found.');
  }
  const sessionApi = SESSION_HTTP_API.exec(path);
  if (sessionApi) {
    const workspaceId = sessionApi[1]!;
    const sessionId = sessionApi[2]!;
    if (!(await owner.getSession(workspaceId, sessionId))) return apiError(404, 'Session not found.');
    const target = new URL(request.url);
    target.pathname = path;
    return forwardSessionSocket(new Request(target, request), env, workspaceId, sessionId);
  }
  if (path === GENERAL_SESSION_API) return generalSession(request, owner);
  if (RESTART_API.test(path))
    return apiError(501, 'Sessions on this Worker cannot be restarted. Reload the page to reconnect.');
  if (
    path === COORDINATOR_HOME_API ||
    path === '/api/coordinators' ||
    /^\/api\/workspaces\/[^/]+\/sessions\/[^/]+\/role$/.test(path)
  )
    return apiError(501, 'Coordinators are unavailable on this Worker.');
  const one = WORKSPACE_API.exec(path);
  if (one) return oneWorkspace(request, owner, decodeURIComponent(one[1]), one[2]);
  const match = OWNER_API.exec(path);
  if (!match) return undefined;
  const workspaceId = match[1] === undefined ? undefined : decodeURIComponent(match[1]);
  const sessionId = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
  if ((workspaceId !== undefined && !ID.test(workspaceId)) || (sessionId !== undefined && !ID.test(sessionId)))
    return apiError(404, 'not found');
  if (workspaceId === undefined) {
    if (request.method === 'GET')
      return Response.json({ workspaces: (await owner.listWorkspaces()).map(workspaceView) });
    if (request.method !== 'POST') return apiError(405, 'method not allowed');
    const input = await optionalName(request);
    if (!input) return apiError(400, 'workspaces accept an optional name');
    const created = await owner.createWorkspace(input.name);
    return created
      ? Response.json({ workspace: workspaceView(created) }, { status: 201 })
      : apiError(429, 'This Worker has reached its workspace limit.');
  }
  if (sessionId === undefined) {
    if (!(await owner.hasWorkspace(workspaceId))) return apiError(404, 'not found');
    if (request.method === 'GET')
      return Response.json({
        sessions: (await owner.listSessions(workspaceId)).map((row) => sessionSummary(row, workspaceId)),
      });
    if (request.method !== 'POST') return apiError(405, 'method not allowed');
    const input = await optionalName(request);
    if (!input) return apiError(400, 'sessions accept an optional name');
    const created = await owner.createSession(workspaceId, input.name, input.preset);
    return created
      ? Response.json({ sessionId: created.id }, { status: 201 })
      : apiError(429, 'This Worker has reached its session limit.');
  }
  if (match[3]) {
    if (
      match[3] !== '/ws' &&
      (request.headers.has('upgrade') || request.method !== (match[3] === '/submit' ? 'POST' : 'GET'))
    )
      return apiError(404, 'not found');
    if (!(await owner.getSession(workspaceId, sessionId))) return apiError(404, 'not found');
    return forwardSessionSocket(request, env, workspaceId, sessionId);
  }
  if (request.method === 'DELETE')
    return (await owner.deleteSession(workspaceId, sessionId))
      ? new Response(null, { status: 204 })
      : apiError(404, 'not found');
  if (request.method !== 'GET') return apiError(405, 'method not allowed');
  const row = await owner.getSession(workspaceId, sessionId);
  return row ? Response.json(sessionSummary(row, workspaceId)) : apiError(404, 'not found');
}

/** REST for a bearer caller. Its socket route stays the Worker's original one. */
export async function bearerOwnerApi(request: Request, env: PoWorkerEnv, url: URL): Promise<Response | undefined> {
  return (await ownerApi(request, env, url.pathname)) ?? pluginRoute(request, env, url, url.pathname);
}

/** Only the existing MCP protocol authenticates these public paths. Host management stays behind owner admission. */
export async function publicSessionMcpRequest(
  request: Request,
  env: PoWorkerEnv,
  url: URL,
): Promise<Response | undefined> {
  if (
    !env.PO_ATTACH_TOKEN ||
    env.PO_CLOUD_MODE === 'signed-in' ||
    !(isPublicSessionMcpRoute(request.method, url.pathname) || isSessionScopedOAuthRoute(request.method, url.pathname))
  )
    return undefined;
  if (url.searchParams.has('token')) return plain(403, 'forbidden');
  const match =
    /\/api\/workspaces\/([a-zA-Z0-9_-]{1,128})\/sessions\/([a-zA-Z0-9_-]{1,128})\/mcp(?:-app)?(?:\/|$)/.exec(
      url.pathname,
    );
  if (!match) return undefined;
  const workspaceId = match[1]!;
  const sessionId = match[2]!;
  if (!(await ownerStub(env).getSession(workspaceId, sessionId))) return apiError(404, 'Session not found.');
  const forwarded = new Request(request);
  for (const header of Array.from(forwarded.headers.keys())) {
    if (header === 'cookie' || header === 'host' || (header.startsWith('x-po-') && header !== 'x-po-mcp-csrf'))
      forwarded.headers.delete(header);
  }
  forwarded.headers.set(SESSION_ID_HEADER, sessionId);
  forwarded.headers.set('x-po-cloud-workspace', workspaceId);
  forwarded.headers.set('x-po-public-session-mcp', '1');
  return env.PO_SESSIONS.get(env.PO_SESSIONS.idFromName(`${workspaceId}/${sessionId}`)).fetch(forwarded);
}

/**
 * The manifest `scripts/copyShell.mjs` signed at build time, or undefined for an unsigned build. Shape-checked
 * only: the Worker holds no key, and the browser verifies the signature against the key it pinned at /pair.
 */
async function signedManifest(env: PoWorkerEnv, url: URL): Promise<SignedBundleManifest | undefined> {
  if (!env.ASSETS) return undefined;
  const response = await env.ASSETS.fetch(new Request(new URL(BUNDLE_MANIFEST_ROUTE, url)));
  if (!response.ok) return undefined;
  // A missing file comes back as the single-page fallback, which is not JSON.
  const value: unknown = await response.json().catch(() => undefined);
  return isSignedBundleManifest(value) ? value : undefined;
}

/** Where an asset sits in ASSETS. Its default html_handling redirects `/x/index.html` and `/x.html`. */
function assetLocation(path: string): string {
  if (path.endsWith('/index.html')) return path.slice(0, -'index.html'.length);
  return path.endsWith('.html') ? path.slice(0, -'.html'.length) : path;
}

/**
 * The signed bundle: its manifest, its raw bytes by revision for the service worker to verify, the service
 * worker itself, and the /pair trust bootstrap. Each answers 404 for an unsigned build. Undefined for other paths.
 */
async function bundleRoute(request: Request, env: PoWorkerEnv, url: URL): Promise<Response | undefined> {
  const raw = RAW_BUNDLE_ASSET.exec(url.pathname);
  const path = url.pathname;
  if (path !== BUNDLE_MANIFEST_ROUTE && path !== '/sw.js' && path !== PAIR_ROUTE && !raw) return undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return plain(405, 'method not allowed', { allow: 'GET, HEAD' });
  const signed = await signedManifest(env, url);
  if (!signed || !env.ASSETS) return plain(404, 'this deploy serves an unsigned web app');
  if (path === BUNDLE_MANIFEST_ROUTE)
    return Response.json(signed, { headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  if (path === PAIR_ROUTE) {
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    return new Response(pairingPageHtml({ nonce, fragmentTrust: true }), { headers: pairingPageHeaders(nonce) });
  }
  if (path === '/sw.js') {
    const worker = await env.ASSETS.fetch(new Request(new URL('/pwa/sw.js', url)));
    if (!worker.ok || !worker.headers.get('content-type')?.includes('javascript')) return plain(404, 'not found');
    const headers = new Headers(worker.headers);
    headers.set('cache-control', 'no-store');
    headers.set('service-worker-allowed', '/');
    return new Response(worker.body, { status: 200, headers });
  }
  const asset =
    raw && Number(raw[1]) === signed.manifest.revision
      ? signed.manifest.assets.find((entry) => entry.path === raw[2])
      : undefined;
  if (!asset) return plain(404, 'not found');
  const bytes = await env.ASSETS.fetch(new Request(new URL(assetLocation(asset.path), url)));
  if (bytes.status !== 200) return plain(404, 'not found');
  return new Response(request.method === 'HEAD' ? null : bytes.body, {
    headers: {
      'content-type': asset.contentType,
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
}

/**
 * Self-host has no hub: the plugin routes and compositions answer as a hub with no plugins would, so a shell or
 * service worker that asks gets a well-formed empty answer rather than a page. po-web's self-host runtime loads
 * the web plugins from the static composition the build writes under `/plugins/` instead. The providers page
 * gets the routes a local hub serves, from the Worker's credential owner on PoOwnerObject.
 */
async function pluginRoute(request: Request, env: PoWorkerEnv, url: URL, path: string): Promise<Response | undefined> {
  if (path === '/api/compositions' && request.method === 'GET') return Response.json({ workspaces: [] });
  if (path.startsWith('/api/web-plugins/'))
    return Response.json({ error: 'Plugin generation not found.' }, { status: 404 });
  if (LAUNCH_PROFILES_API.test(path) && request.method === 'GET')
    return Response.json({ profiles: [], readiness: 'ready' });
  if (HOST_PACKAGE_API.test(path)) {
    const forwarded = new Request(new URL(path + url.search, url), request);
    for (const header of Array.from(forwarded.headers.keys())) {
      if (
        header === 'authorization' ||
        header === 'cookie' ||
        header === 'host' ||
        (header.startsWith('x-po-') && header !== 'x-po-mcp-csrf')
      )
        forwarded.headers.delete(header);
    }
    return ownerStub(env).fetch(forwarded);
  }
  if (path.startsWith(`${PROVIDER_API}/`)) {
    const forwarded = new Request(new URL(path.slice(PROVIDER_API.length) + url.search, url), request);
    forwarded.headers.delete('cookie');
    return ownerStub(env).fetch(forwarded);
  }
  return undefined;
}

/** Marks the shell for po-web. Every other asset passes through untouched. */
async function shellAsset(request: Request, env: PoWorkerEnv, url: URL): Promise<Response> {
  if (!env.ASSETS) return plain(404, 'not found');
  const target = url.pathname === '/manifest.webmanifest' ? new URL('/pwa/manifest.webmanifest', url) : url;
  const response = await env.ASSETS.fetch(new Request(target, request));
  if (url.pathname.startsWith('/pwa/') || !response.headers.get('content-type')?.startsWith('text/html'))
    return response;
  // copyShell bakes the marker into index.html so the signed copy carries it; keep exactly one either way.
  const marked = new HTMLRewriter()
    .on(`meta[name="po-self-host"]`, { element: (meta) => void meta.remove() })
    .on('head', { element: (head) => void head.append(SELF_HOST_META, { html: true }) })
    .transform(response);
  const headers = new Headers(marked.headers);
  headers.set('cache-control', 'no-store');
  headers.set('x-frame-options', 'DENY');
  return new Response(marked.body, { status: marked.status, headers });
}

/** A browser request in bearer mode: sign-in page, owner session route, or the cookie-gated UI. */
export async function ownerRequest(
  request: Request,
  env: PoWorkerEnv,
  url: URL,
  token: string,
  preview?: SessionRemoteHost,
): Promise<Response> {
  if (url.pathname === OWNER_SESSION_ROUTE) return ownerSessionRoute(request, env, url, token);
  if (url.pathname === SIGN_IN_ROUTE && request.method === 'GET') return signInPage();
  const cookie = ownerCookie(request);
  if (!cookie || !(await ownerStub(env).verify(cookie))) {
    const navigation = request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');
    return navigation
      ? new Response(null, { status: 302, headers: { location: SIGN_IN_ROUTE, 'cache-control': 'no-store' } })
      : plain(401, 'unauthorized');
  }
  const refused = originRefusal(request, env, url);
  if (refused) return refused;
  if (url.pathname.startsWith(DEV_PROXY_PREFIX)) {
    if (!preview) return plain(501, 'preview unavailable');
    return createSessionRemoteRuntime(preview)(request, { kind: 'owner' }, () => ownerStub(env).verify(cookie));
  }
  const path = url.pathname.startsWith(`${CLOUD_PROXY_PREFIX}/api/`)
    ? url.pathname.slice(CLOUD_PROXY_PREFIX.length)
    : url.pathname;
  const api = (await ownerApi(request, env, path)) ?? (await pluginRoute(request, env, url, path));
  if (api) return api;
  if (path.startsWith('/api/') || path.startsWith(`${CLOUD_PROXY_PREFIX}/`)) return plain(404, 'not found');
  return (await bundleRoute(request, env, url)) ?? shellAsset(request, env, url);
}
