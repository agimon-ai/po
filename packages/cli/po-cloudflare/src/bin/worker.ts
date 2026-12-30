// Po Worker entry: authenticates each request, then hands the WebSocket to the session's Durable Object.
// SAML's tsyringe container requires the metadata polyfill before its module initializes.
import 'reflect-metadata';
import { createHash, timingSafeEqual } from 'node:crypto';

import { parsePoSocketPath } from '@agimon-ai/po-core/packageApi';

import { cloudRoute } from '../composition/cloudRouting';
import { edgeEvent } from '../composition/eventTelemetry';
import { PoSessionObject, type PoWorkerEnv } from '../composition/poSessionObject';
import { bearerOwnerApi, forwardSessionSocket, ownerRequest, publicSessionMcpRequest } from '../composition/selfHost';
export { PoSessionObject };
export { PoWorkspaceObject } from '../composition/poWorkspaceObject';
export { PoNetworkObject } from '../composition/poNetworkObject';
export { PoIdentityObject } from '../composition/poIdentityObject';
// Hosted routes: the hosted Worker calls this before its own routing.
export { privateRelayRequest } from '../composition/privateRelay';
export { PoOwnerObject } from '../composition/poOwnerObject';
// Computer reaches the session object from its container through `ctx.exports.WorkspaceProxy` (PO_CLOUD_COMPUTER).
export { WorkspaceProxy } from '@cloudflare/computer';

const BEARER = 'Bearer ';
const ACCOUNT_SETTINGS_PATH = '/api/account/settings';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Header-only bearer check. A query-string token is refused even when correct, so it never lands in logs. */
function authorize(request: Request, url: URL, token: string | undefined): Response | undefined {
  if (!token) return new Response('server token is not configured', { status: 503 });
  const header = request.headers.get('authorization') ?? '';
  const presented = header.startsWith(BEARER) ? header.slice(BEARER.length) : '';
  if (url.searchParams.has('token') || !timingSafeEqual(digest(presented), digest(token)))
    return new Response('unauthorized', { status: 401 });
  return undefined;
}

async function fetchWorker(request: Request, env: PoWorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  // Deploy smoke check: touches no Durable Object and reveals no configuration.
  if (url.pathname === '/healthz' && request.method === 'GET') return new Response('ok');
  const sessionMcp = await publicSessionMcpRequest(request, env, url);
  if (sessionMcp) return sessionMcp;
  // The issuer owns the roster, host visibility and per-member global settings (D8, D9).
  const issuerNetworkRoute =
    /^\/api\/networks\/(?:own-hub-link|[a-zA-Z0-9_-]+\/(?:hosts(?:\/visible|\/[^/]+\/visibility)?|changes))$/.test(
      url.pathname,
    ) ||
    url.pathname === ACCOUNT_SETTINGS_PATH ||
    (/^\/api\/networks\/[a-zA-Z0-9_-]+\/roster$/.test(url.pathname) && request.headers.has('x-po-roster-proof'));
  // The issuer object serves its browser pages and protocol API before either workspace auth mode.
  if (url.pathname.startsWith('/api/auth/') || (env.PO_CLOUD_MODE === 'signed-in' && issuerNetworkRoute)) {
    if (!env.PO_IDENTITY_ISSUER) return new Response('Identity home is not configured', { status: 503 });
    return env.PO_IDENTITY.get(env.PO_IDENTITY.idFromName(env.PO_IDENTITY_ISSUER)).fetch(request);
  }
  // Bearer self-host is single-owner with no global tier, whatever an owner cookie or token says.
  if (url.pathname === ACCOUNT_SETTINGS_PATH) return new Response('not found', { status: 404 });
  // Explicit signed-in mode, never infer it from the presence of an identity issuer:
  // existing bearer Workers may also serve identity endpoints.
  if (env.PO_CLOUD_MODE === 'signed-in') {
    if (url.searchParams.has('token')) return new Response('forbidden', { status: 403 });
    const route = cloudRoute(request);
    if (!route) return new Response('forbidden', { status: 403 });
    return env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(route.org)).fetch(request);
  }
  // Self-host: a browser without a bearer header signs in once with the attach token, then holds the owner cookie.
  if (env.PO_ATTACH_TOKEN && !request.headers.has('authorization') && !url.searchParams.has('token'))
    return ownerRequest(request, env, url, env.PO_ATTACH_TOKEN);
  const refused = authorize(request, url, env.PO_ATTACH_TOKEN);
  if (refused) return refused;
  // The Node server's socket route: /api/workspaces/<ws>/sessions/<id>/ws. Any session id, as before.
  const mount = parsePoSocketPath(url.pathname);
  if (mount?.scope === 'session') return forwardSessionSocket(request, env, mount.workspaceId, mount.sessionId);
  return (await bearerOwnerApi(request, env, url)) ?? new Response('not found', { status: 404 });
}

export const worker: ExportedHandler<PoWorkerEnv> = {
  fetch(request, env, ctx) {
    return edgeEvent(env, ctx, 'worker', 'fetch', () => fetchWorker(request, env));
  },
};

export default worker;
