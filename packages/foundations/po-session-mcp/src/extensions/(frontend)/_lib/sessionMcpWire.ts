import { sessionMcpPath as sessionMcpRoute } from '@agimon-ai/po-contract/sessionMcpRoutePaths';

import type { SessionMcpClient } from '../../../types/sessionMcp';

/*
 * The Session MCP routes as a transport-free module, so the native panel and setup action can call them
 * through the host's `request` without bundling the browser transport.
 */

export type SessionMcpResult<T> = T | { error: string };
export type SessionMcpSend = (input: string, init?: RequestInit) => Promise<Response>;

export const JSON_HEADERS = { 'Content-Type': 'application/json', 'X-Po-Mcp-Csrf': '1' };
const UNREACHABLE = 'The cockpit hub is unreachable.';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isClient(value: unknown): value is SessionMcpClient {
  return (
    isRecord(value) &&
    typeof value.clientId === 'string' &&
    typeof value.name === 'string' &&
    typeof value.redirectUri === 'string' &&
    (value.tokenEndpointAuthMethod === 'client_secret_post' ||
      value.tokenEndpointAuthMethod === 'api_key' ||
      value.tokenEndpointAuthMethod === 'url_token') &&
    typeof value.createdAt === 'number' &&
    (value.scope === undefined || value.scope === 'restricted' || value.scope === 'session') &&
    (value.routing === undefined || value.routing === 'conversation' || value.routing === 'single_session') &&
    isStringArray(value.tools) &&
    isStringArray(value.skills) &&
    typeof value.audience === 'string' &&
    isOptionalString(value.toolPrefix) &&
    isOptionalString(value.serverId) &&
    (value.bindingRevision === undefined || typeof value.bindingRevision === 'number')
  );
}

function clientMetadata(value: unknown): SessionMcpClient | undefined {
  if (!isClient(value)) return undefined;
  return {
    clientId: value.clientId,
    name: value.name,
    redirectUri: value.redirectUri,
    tokenEndpointAuthMethod: value.tokenEndpointAuthMethod,
    createdAt: value.createdAt,
    scope: value.scope === 'session' ? 'session' : 'restricted',
    routing: value.routing === 'single_session' ? 'single_session' : 'conversation',
    tools: value.tools,
    skills: value.skills,
    audience: value.audience,
    ...(value.toolPrefix === undefined ? {} : { toolPrefix: value.toolPrefix }),
    ...(value.serverId === undefined ? {} : { serverId: value.serverId }),
    ...(value.bindingRevision === undefined ? {} : { bindingRevision: value.bindingRevision }),
  };
}

export { sessionMcpRoute };

export async function sessionMcpRequest<T>(
  send: SessionMcpSend,
  input: string,
  init: RequestInit | undefined,
  pick: (body: Record<string, unknown>) => T | undefined,
): Promise<SessionMcpResult<T>> {
  let response: Response;
  try {
    response = await send(input, init);
  } catch {
    return { error: UNREACHABLE };
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok && isRecord(body)) {
    const picked = pick(body);
    if (picked !== undefined) return picked;
  }
  return {
    error:
      isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${String(response.status)}.`,
  };
}

export function listClients(
  send: SessionMcpSend,
  workspaceId: string,
  sessionId: string,
): Promise<SessionMcpResult<{ clients: SessionMcpClient[] }>> {
  return sessionMcpRequest(
    send,
    `${sessionMcpRoute(workspaceId, sessionId)}/clients`,
    { cache: 'no-store' },
    (body) => {
      if (!Array.isArray(body.clients)) return undefined;
      const clients = body.clients.map(clientMetadata);
      return clients.every((client) => client !== undefined) ? { clients } : undefined;
    },
  );
}

export function revokeClient(
  send: SessionMcpSend,
  workspaceId: string,
  sessionId: string,
  clientId: string,
): Promise<SessionMcpResult<{ ok: true }>> {
  return sessionMcpRequest(
    send,
    `${sessionMcpRoute(workspaceId, sessionId)}/clients/${encodeURIComponent(clientId)}`,
    { method: 'DELETE', headers: { 'X-Po-Mcp-Csrf': '1' } },
    (body) => (body.ok === true ? { ok: true } : undefined),
  );
}

export function removeSetup(
  send: SessionMcpSend,
  workspaceId: string,
  parentSessionId: string,
  reservationId: string,
): Promise<SessionMcpResult<{ ok: true }>> {
  return sessionMcpRequest(
    send,
    `${sessionMcpRoute(workspaceId, parentSessionId)}/conversations/${encodeURIComponent(reservationId)}`,
    { method: 'DELETE', headers: JSON_HEADERS },
    (body) => (body.ok === true ? { ok: true } : undefined),
  );
}
