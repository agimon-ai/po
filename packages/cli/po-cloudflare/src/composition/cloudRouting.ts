import { remoteChatRoute } from '@agimon-ai/po-session/access';
import type { FederationVerifyInput } from '@agimon-ai/po-web-security/deviceProof';
import { ownZone } from '@agimon-ai/po-web-security/outboundHost';

import type { PoWorkerEnv } from './poSessionObject';

export interface CloudRoute {
  org: string;
  workspaceId: string;
  sessionId?: string;
  operation: string;
  /** Set when the caller presents a Po identity session cookie instead of a token and device envelope. */
  auth?: 'session';
}

const ORG_ID = /^[a-zA-Z0-9_-]{1,128}$/;

/** The only routes a session cookie may reach. Calendar, consents, config, relay and network stay device-signed. */
const SESSION_OPERATIONS = new Set([
  'GET:client-devices',
  'PATCH:client-devices',
  'GET:workspaces',
  'POST:workspaces',
  'GET:sessions',
  'POST:sessions',
  'POST:coordinators',
  'POST:coordinator-home',
  'POST:session-role',
  'GET:session',
  'GET:receipt',
  'POST:submit',
  'DELETE:session',
  'POST:provider-key',
  'DELETE:provider-key',
  'GET:mcp-servers',
  'GET:providers',
  'POST:providers',
  'DELETE:providers',
  'PUT:providers',
  'POST:mcp-servers',
  'DELETE:mcp-servers',
  'GET:vault',
  'PUT:vault',
  'DELETE:vault',
  'POST:vault',
  'GET:calendar',
  'POST:calendar',
  'PATCH:calendar',
  'DELETE:calendar',
  'GET:space',
  'HEAD:space',
  'PUT:space',
  'POST:space',
  'PATCH:space',
  'DELETE:space',
  'GET:scaffolds',
  'PUT:scaffolds',
  'DELETE:scaffolds',
]);

/** Untrusted routing hints only. PoNetworkObject verifies the token and envelope before any dispatch. */
export function cloudRoute(request: Request): CloudRoute | undefined {
  const url = new URL(request.url);
  const path = url.pathname;
  const launch = /^[/]api[/]workspaces[/]([a-zA-Z0-9_-]{1,128})[/]local-launch$/.exec(path);
  if (launch) {
    const org = request.headers.get('x-po-org');
    if (
      !org ||
      !ORG_ID.test(org) ||
      request.method !== 'POST' ||
      url.search ||
      !request.headers.has('cookie') ||
      request.headers.get('x-po-csrf') !== '1' ||
      request.headers.has('authorization') ||
      request.headers.has('x-po-envelope')
    )
      return;
    return { org, workspaceId: launch[1]!, operation: 'POST:local-launch', auth: 'session' };
  }
  const directory = /^[/]api[/]network[/]workspaces[/]([a-zA-Z0-9_:@.-]+)[/]directory[/]discover$/.exec(path);
  const execution =
    /^\/api\/network\/workspaces\/([a-zA-Z0-9_:@.-]+)\/execution\/(probe|admit|read|observe|control)$/.exec(path);
  if (execution || directory) {
    if (url.search || request.method !== 'POST' || !request.headers.has('x-po-identity-token')) return undefined;
    try {
      const org = tokenOrg(request, true);
      if (typeof org !== 'string' || !ORG_ID.test(org)) return undefined;
      return execution
        ? { org, workspaceId: execution[1]!, operation: 'execution.' + execution[2] }
        : { org, workspaceId: directory![1]!, operation: 'directory.discover' };
    } catch {
      return undefined;
    }
  }
  const chat = remoteChatRoute(request.method, url);
  const access =
    !url.search &&
    ['GET', 'PUT'].includes(request.method) &&
    path.startsWith('/api/workspaces/') &&
    path.endsWith('/access')
      ? remoteChatRoute('GET', new URL(path.slice(0, -7) + '/chat/join', url.origin))
      : undefined;
  const shared = chat ?? access;
  if (shared) {
    try {
      const org = tokenOrg(request, Boolean(chat));
      if (typeof org !== 'string' || !ORG_ID.test(org)) return undefined;
      return {
        org,
        workspaceId: shared.workspaceId,
        sessionId: shared.sessionId,
        operation: chat ? 'chat.' + chat.operation : request.method + ':session-access',
      };
    } catch {
      return undefined;
    }
  }
  const match = /^\/api\/workspaces(?:\/([^/]+)\/sessions(?:\/([^/]+)(?:\/(ws|role|submit|receipts\/[^/]+))?)?)?$/.exec(
    path,
  );
  const coordinators = path === '/api/coordinators' || path === '/api/coordinators/home';
  const workspace = /^\/api\/network\/workspaces\/([^/]+)\/(config|consents)(?:\/([^/]+)\/([^/]+))?$/.exec(path);
  const calendar =
    request.method === 'POST'
      ? /^\/api\/network\/workspaces\/([^/]+)\/calendar\/(list|get|create|update|action|history)$/.exec(path)
      : undefined;
  const clientDevices = /^\/api\/client-devices(?:\/[^/]+)?$/.test(path);
  const voters = path === '/api/network/voters';
  const compositions = path === '/api/compositions';
  const capabilities = path === '/api/network/capabilities';
  const key = /^\/api\/orgs\/([^/]+)\/provider-key$/.exec(path);
  // Settings → Providers, as on a local server; the org comes from the caller, like every org route.
  const providers =
    /^\/api\/plugins\/po\/(?:providers|models|logins|default-model|default-thinking|default-tier|pinned-models|model-tiers|model-health)(?:\/[^/]+){0,2}$/.test(
      path,
    );
  // Settings → Vault: the org vault's names, and owner or admin writes.
  const vault =
    path === '/api/plugins/vault/entries' ||
    path === '/api/plugins/vault/entries/move' ||
    (path === '/api/plugins/vault/entries/secret' && (request.method === 'GET' || request.method === 'POST'));
  // The Calendar page: the org's one Calendar across its workspaces.
  const calendarPage = /^\/api\/plugins\/calendar(?:\/[^?]*)?$/.test(path);
  // The Space page: each member's Personal folder and their org's Shared shelf.
  const spacePath = path.slice('/api/plugins/space'.length);
  const spacePage =
    /^\/api\/plugins\/space(?:\/|$)/.test(path) &&
    (request.method === 'GET' ||
      request.method === 'HEAD' ||
      (request.method === 'PUT' && spacePath === '/content') ||
      (request.method === 'POST' && /^\/(folders|rename|move|trash\/[^/]+\/restore)$/.test(spacePath)) ||
      (request.method === 'PATCH' && /^\/spaces\/[^/]+$/.test(spacePath)) ||
      (request.method === 'DELETE' && /^\/(content|spaces\/[^/]+|trash\/[^/]+)$/.test(spacePath)));
  // The Scaffolds page: every member changes their own template sets and their org's (the person's decision).
  const scaffoldsPage = /^\/api\/plugins\/scaffolds(?:\/[^?]*)?$/.test(path);
  // GET and POST name the collection; DELETE names one server.
  const mcpServers = /^\/api\/orgs\/([^/]+)\/mcp-servers(?:\/[^/]+)?$/.exec(path);
  const network = /^\/api\/networks\/([a-zA-Z0-9_-]{1,128})\/(roster|relay|network\/([a-z.]+))$/.exec(path);
  if (network)
    return {
      org: network[1]!,
      workspaceId: '',
      operation: `${request.method}:${network[3] ? `network/${network[3]}` : network[2]}`,
    };
  if (capabilities) {
    try {
      const proof = JSON.parse(request.headers.get('x-po-host-proof') ?? 'null') as {
        payload?: { networkId?: string };
      };
      if (typeof proof?.payload?.networkId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(proof.payload.networkId))
        return { org: proof.payload.networkId, workspaceId: '', operation: `${request.method}:capabilities` };
    } catch {
      return undefined;
    }
  }
  if (
    !match &&
    !coordinators &&
    !key &&
    !mcpServers &&
    !workspace &&
    !calendar &&
    !compositions &&
    !voters &&
    !providers &&
    !vault &&
    !calendarPage &&
    !spacePage &&
    !scaffoldsPage &&
    !clientDevices
  )
    return undefined;
  const delivery = match?.[3]?.startsWith('receipts/') ? 'receipt' : match?.[3] === 'submit' ? 'submit' : undefined;
  if (delivery && (request.headers.has('upgrade') || request.method !== (delivery === 'receipt' ? 'GET' : 'POST')))
    return;
  const operation = `${request.method}:${delivery ?? (coordinators ? (path.endsWith('/home') ? 'coordinator-home' : 'coordinators') : match?.[2] && path.endsWith('/role') ? 'session-role' : clientDevices ? 'client-devices' : calendar ? `calendar.workspace.${calendar[2]}` : voters ? 'voters' : compositions ? 'compositions' : workspace ? workspace[2] : key ? 'provider-key' : mcpServers ? 'mcp-servers' : providers ? 'providers' : vault ? 'vault' : calendarPage ? 'calendar' : spacePage ? 'space' : scaffoldsPage ? 'scaffolds' : match?.[2] ? 'session' : match?.[1] ? 'sessions' : 'workspaces')}`;
  // A cookie caller names its org in x-po-org; PoNetworkObject then checks membership for that org.
  const sessionOrg =
    request.headers.has('authorization') || request.headers.has('x-po-envelope')
      ? null
      : request.headers.get('x-po-org');
  try {
    const org = sessionOrg ?? tokenOrg(request);
    if (typeof org !== 'string' || !ORG_ID.test(org)) return undefined;
    if (key && decodeURIComponent(key[1]!) !== org) return undefined;
    if (mcpServers && decodeURIComponent(mcpServers[1]!) !== org) return undefined;
    if (sessionOrg !== null && !(request.headers.has('cookie') && SESSION_OPERATIONS.has(operation))) return undefined;
    return {
      org,
      workspaceId: calendar
        ? decodeURIComponent(calendar[1]!)
        : workspace
          ? decodeURIComponent(workspace[1]!)
          : match?.[1]
            ? decodeURIComponent(match[1])
            : '',
      ...(match?.[2] ? { sessionId: decodeURIComponent(match[2]) } : {}),
      operation,
      ...(sessionOrg !== null ? { auth: 'session' as const } : {}),
    };
  } catch {
    return undefined;
  }
}

function tokenOrg(request: Request, delegated = false): unknown {
  const token =
    delegated && request.headers.has('x-po-identity-token')
      ? request.headers.get('x-po-identity-token')!
      : (request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '');
  return (JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { org?: unknown }).org;
}

export function cloudProof(
  request: Request,
  route: CloudRoute,
): Omit<FederationVerifyInput, 'method' | 'canonicalTarget' | 'body'> {
  const hub =
    (route.operation === 'directory.discover' ||
      route.operation.startsWith('chat.') ||
      route.operation.startsWith('execution.')) &&
    request.headers.has('x-po-identity-token');
  return {
    token: hub
      ? request.headers.get('x-po-identity-token')!
      : (request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''),
    envelope: JSON.parse(
      request.headers.get(hub ? 'x-po-federation-envelope' : 'x-po-envelope') ?? 'null',
    ) as FederationVerifyInput['envelope'],
    ...(hub ? { grant: JSON.parse(request.headers.get('x-po-federation-grant') ?? 'null') } : {}),
    networkId: route.org,
    org: route.org,
    workspaceId: route.workspaceId,
    ...(route.sessionId ? { sessionId: route.sessionId } : {}),
    operation: route.operation,
  };
}

/** Hosts a URL MCP server may never name: the issuer host and its zone, so a session cannot call Po itself. */
export function mcpBlockedHosts(env: Pick<PoWorkerEnv, 'PO_IDENTITY_ISSUER'>): string[] {
  if (!env.PO_IDENTITY_ISSUER) return [];
  return [...new Set([new URL(env.PO_IDENTITY_ISSUER).hostname, ownZone(env.PO_IDENTITY_ISSUER)])];
}

export function identityStub(env: Pick<PoWorkerEnv, 'PO_IDENTITY' | 'PO_IDENTITY_ISSUER'>) {
  if (!env.PO_IDENTITY_ISSUER) throw new Error('Identity issuer is not configured');
  return env.PO_IDENTITY.get(env.PO_IDENTITY.idFromName(env.PO_IDENTITY_ISSUER));
}

/** Whether a person is a member of an org now. The identity object refuses a non-member; other failures still throw. */
export async function isOrgMember(
  env: Pick<PoWorkerEnv, 'PO_IDENTITY' | 'PO_IDENTITY_ISSUER'>,
  subject: string,
  org: string,
): Promise<boolean> {
  try {
    return Boolean(await identityStub(env).orgRole(subject, org));
  } catch (error) {
    if (error instanceof Error && error.message === 'Membership required') return false;
    throw error;
  }
}
