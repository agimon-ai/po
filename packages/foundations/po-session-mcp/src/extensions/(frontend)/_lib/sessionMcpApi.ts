import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { SESSION_MCP_ORIGIN_UNAVAILABLE } from '../../../constants/sessionMcp';
import type {
  CreatedSessionMcpClient,
  SessionMcpActivitySnapshot,
  CreateSessionMcpClientInput,
  SessionMcpClient,
  SessionMcpConfig,
  SessionMcpServer,
  SessionMcpServerMovePreview,
  SessionMcpServerSummary,
  SessionMcpSkill,
  SessionMcpTool,
  SessionMcpUnavailableCapability,
} from '../../../types/sessionMcp';
import {
  isClient,
  isOptionalString,
  isRecord,
  isStringArray,
  JSON_HEADERS,
  listClients,
  revokeClient,
  sessionMcpRequest,
  sessionMcpRoute as route,
  type SessionMcpResult,
} from './sessionMcpWire';

export type { SessionMcpResult } from './sessionMcpWire';

const send = (input: string, init?: RequestInit) => browserTransport.fetch(input, init);

function request<T>(
  input: string,
  init: RequestInit | undefined,
  pick: (body: Record<string, unknown>) => T | undefined,
): Promise<SessionMcpResult<T>> {
  return sessionMcpRequest(send, input, init, pick);
}
function isTool(value: unknown): value is SessionMcpTool {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.label === 'string' &&
    typeof value.description === 'string'
  );
}

function isSkill(value: unknown): value is SessionMcpSkill {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.uri === 'string'
  );
}

function isUnavailableCapability(value: unknown): value is SessionMcpUnavailableCapability {
  return (
    isRecord(value) &&
    (value.kind === 'tool' || value.kind === 'skill' || value.kind === 'codemode' || value.kind === 'namespace') &&
    typeof value.name === 'string' &&
    typeof value.reason === 'string'
  );
}

function isServerSummary(value: unknown): value is SessionMcpServerSummary {
  return (
    isRecord(value) &&
    typeof value.serverId === 'string' &&
    typeof value.bindingRevision === 'number' &&
    typeof value.audience === 'string' &&
    typeof value.mcpUrl === 'string' &&
    typeof value.mcpAppUrl === 'string'
  );
}

function isServer(value: unknown): value is SessionMcpServer {
  return (
    isRecord(value) &&
    typeof value.serverId === 'string' &&
    typeof value.workspaceId === 'string' &&
    typeof value.targetSessionId === 'string' &&
    typeof value.bindingRevision === 'number' &&
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number' &&
    (value.targetStatus === 'live' || value.targetStatus === 'unavailable') &&
    isOptionalString(value.targetSessionName) &&
    isOptionalString(value.audience) &&
    isOptionalString(value.mcpUrl) &&
    isOptionalString(value.mcpAppUrl) &&
    Array.isArray(value.clients) &&
    value.clients.every(isClient)
  );
}

function isMovePreview(value: unknown): value is SessionMcpServerMovePreview {
  return (
    isRecord(value) &&
    typeof value.serverId === 'string' &&
    typeof value.bindingRevision === 'number' &&
    typeof value.impactToken === 'string' &&
    isOptionalString(value.mcpUrl) &&
    isOptionalString(value.mcpAppUrl) &&
    isRecord(value.source) &&
    typeof value.source.sessionId === 'string' &&
    typeof value.source.name === 'string' &&
    typeof value.source.live === 'boolean' &&
    isRecord(value.destination) &&
    typeof value.destination.sessionId === 'string' &&
    typeof value.destination.name === 'string' &&
    typeof value.destination.live === 'boolean' &&
    typeof value.destination.revision === 'number' &&
    Array.isArray(value.affectedClients) &&
    value.affectedClients.every(isClient) &&
    typeof value.busy === 'boolean' &&
    isRecord(value.changes) &&
    typeof value.changes.access === 'string' &&
    typeof value.changes.workingContext === 'string' &&
    typeof value.changes.approvals === 'string' &&
    typeof value.changes.oauthReauthRequired === 'boolean'
  );
}

function isConfig(value: unknown): value is SessionMcpConfig {
  return (
    isRecord(value) &&
    typeof value.audience === 'string' &&
    typeof value.mcpUrl === 'string' &&
    typeof value.mcpAppUrl === 'string' &&
    typeof value.authorizationEndpoint === 'string' &&
    typeof value.tokenEndpoint === 'string' &&
    Array.isArray(value.tools) &&
    value.tools.every(isTool) &&
    Array.isArray(value.skills) &&
    value.skills.every(isSkill) &&
    (value.servers === undefined || (Array.isArray(value.servers) && value.servers.every(isServerSummary))) &&
    (value.unavailable === undefined ||
      (Array.isArray(value.unavailable) && value.unavailable.every(isUnavailableCapability)))
  );
}

function isCreatedClient(value: unknown): value is CreatedSessionMcpClient {
  if (!isClient(value) || !isRecord(value)) return false;
  return value.tokenEndpointAuthMethod === 'url_token'
    ? typeof value.connectionUrl === 'string' &&
        value.connectionUrl !== '' &&
        typeof value.mcpAppConnectionUrl === 'string' &&
        value.mcpAppConnectionUrl !== '' &&
        value.clientSecret === undefined
    : typeof value.clientSecret === 'string' &&
        value.clientSecret !== '' &&
        value.connectionUrl === undefined &&
        value.mcpAppConnectionUrl === undefined;
}

/** `config` is undefined while the host has no public origin: Remote control is off, which is not a failure. */
export async function readSessionMcpConfig(
  workspaceId: string,
  sessionId: string,
): Promise<SessionMcpResult<{ config: SessionMcpConfig | undefined }>> {
  const result = await request(`${route(workspaceId, sessionId)}/config`, { cache: 'no-store' }, (body) =>
    isConfig(body) ? { config: body } : undefined,
  );
  return 'error' in result && result.error === SESSION_MCP_ORIGIN_UNAVAILABLE ? { config: undefined } : result;
}

export function listSessionMcpClients(
  workspaceId: string,
  sessionId: string,
): Promise<SessionMcpResult<{ clients: SessionMcpClient[] }>> {
  return listClients(send, workspaceId, sessionId);
}

export async function createSessionMcpClient(
  workspaceId: string,
  sessionId: string,
  input: CreateSessionMcpClientInput,
): Promise<SessionMcpResult<{ client: CreatedSessionMcpClient }>> {
  const result = await request(
    `${route(workspaceId, sessionId)}/clients`,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) },
    (body) => (isCreatedClient(body.client) ? { client: body.client } : undefined),
  );
  if ('client' in result && result.client.routing !== input.routing)
    return {
      error:
        'The host did not enable automatic per-conversation worktrees. Restart an updated host before creating this connection.',
    };
  return result;
}

export function revokeSessionMcpClient(
  workspaceId: string,
  sessionId: string,
  clientId: string,
): Promise<SessionMcpResult<{ ok: true }>> {
  return revokeClient(send, workspaceId, sessionId, clientId);
}

function serversRoute(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/mcp-servers`;
}

export function listSessionMcpServers(
  workspaceId: string,
  sessionId?: string,
): Promise<SessionMcpResult<{ servers: SessionMcpServer[] }>> {
  const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`;
  return request(`${serversRoute(workspaceId)}${query}`, { cache: 'no-store' }, (body) =>
    Array.isArray(body.servers) && body.servers.every(isServer) ? { servers: body.servers } : undefined,
  );
}

export function createSessionMcpServer(
  workspaceId: string,
  targetSessionId: string,
): Promise<SessionMcpResult<{ server: SessionMcpServer }>> {
  return request(
    serversRoute(workspaceId),
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ targetSessionId }) },
    (body) => (isServer(body.server) ? { server: body.server } : undefined),
  );
}

export function deleteSessionMcpServer(
  workspaceId: string,
  serverId: string,
  input: { expectedBindingRevision: number; expectedClientIds: readonly string[] },
): Promise<SessionMcpResult<{ ok: true }>> {
  return request(
    `${serversRoute(workspaceId)}/${encodeURIComponent(serverId)}`,
    { method: 'DELETE', headers: JSON_HEADERS, body: JSON.stringify(input) },
    (body) => (body.ok === true ? { ok: true } : undefined),
  );
}

export function previewSessionMcpServerMove(
  workspaceId: string,
  serverId: string,
  destinationSessionId: string,
): Promise<SessionMcpResult<{ preview: SessionMcpServerMovePreview }>> {
  return request(
    `${serversRoute(workspaceId)}/${encodeURIComponent(serverId)}/move-preview`,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ destinationSessionId }) },
    (body) => (isMovePreview(body.preview) ? { preview: body.preview } : undefined),
  );
}

export function moveSessionMcpServer(
  workspaceId: string,
  serverId: string,
  input: {
    destinationSessionId: string;
    expectedBindingRevision: number;
    expectedSourceRevision?: number;
    expectedDestinationRevision: number;
    expectedImpactToken: string;
  },
): Promise<SessionMcpResult<{ server: SessionMcpServer; movedFrom: string; movedTo: string }>> {
  return request(
    `${serversRoute(workspaceId)}/${encodeURIComponent(serverId)}/move`,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) },
    (body) =>
      isServer(body.server) && typeof body.movedFrom === 'string' && typeof body.movedTo === 'string'
        ? { server: body.server, movedFrom: body.movedFrom, movedTo: body.movedTo }
        : undefined,
  );
}

export function isSessionMcpActivity(value: unknown): value is SessionMcpActivitySnapshot {
  if (
    !isRecord(value) ||
    typeof value.enabled !== 'boolean' ||
    typeof value.available !== 'boolean' ||
    !Number.isSafeInteger(value.total) ||
    Number(value.total) < 0 ||
    (value.nextBefore !== undefined && (!Number.isSafeInteger(value.nextBefore) || Number(value.nextBefore) <= 0)) ||
    !isOptionalString(value.toolPrefix) ||
    !Array.isArray(value.tools) ||
    !Array.isArray(value.calls)
  )
    return false;
  return (
    value.tools.every(
      (tool: unknown) =>
        isRecord(tool) && isTool(tool) && isRecord(tool.inputSchema) && isStringArray(tool.connections),
    ) &&
    value.calls.every(
      (call: unknown) =>
        isRecord(call) &&
        Number.isSafeInteger(call.sequence) &&
        Number(call.sequence) > 0 &&
        typeof call.id === 'string' &&
        typeof call.toolName === 'string' &&
        typeof call.clientName === 'string' &&
        typeof call.startedAt === 'number' &&
        Number.isFinite(call.startedAt) &&
        (call.finishedAt === undefined || (typeof call.finishedAt === 'number' && Number.isFinite(call.finishedAt))) &&
        ['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(String(call.status)) &&
        typeof call.input === 'string' &&
        (call.output === undefined || typeof call.output === 'string'),
    )
  );
}

export function readSessionMcpActivity(
  workspaceId: string,
  sessionId: string,
  before?: number,
): Promise<SessionMcpResult<{ activity: SessionMcpActivitySnapshot }>> {
  const query = before === undefined ? '' : `?before=${encodeURIComponent(String(before))}`;
  return request(`${route(workspaceId, sessionId)}/activity${query}`, { cache: 'no-store' }, (body) =>
    isSessionMcpActivity(body) ? { activity: body } : undefined,
  );
}
