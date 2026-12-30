import { pluginApiBase, t } from '@agimon-ai/po-core/web';

import { mcp as api } from '../../../../../../generated/client';
import {
  MCP_FLOW_ID_PARAM,
  MCP_REPOSITORY_ID_QUERY,
  type McpAddServerRequest,
  type McpAddServerResult,
  type McpAuthorizationFlow,
  type McpHostServers,
  type McpHostSettingsView,
  type McpMutateServerRequest,
  type McpMutateServerResult,
  type McpRepositoryCatalog,
  type McpRepositoryServer,
  type McpRepositorySecretRequest,
  type McpSupplySecretResult,
  mcpScopeToWire,
} from '../../../../../types/webMcp';

/**
 * The panel's half of this package's repository API.
 *
 * The generated client owns every URL, addressed at the workspace scope the
 * repository names, so nothing here spells a mount. The workspace prefix, the
 * plugins segment and the base path used to be concatenated at the top of this
 * file, the only copy of that shape outside the host, and it agreed with the
 * route by inspection alone.
 *
 * The transport stays injected, which is the one way this package differs from
 * its siblings. Every write here is step-up gated: the panel passes the
 * elevated request for discovery, authorization and cancellation and the plain
 * one for reads, and that choice belongs to the caller. So the client is asked
 * for the URL and the method, and the caller's own request issues them.
 */

const JSON_HEADERS = { 'content-type': 'application/json' };

export type McpRequest = (input: string, init?: RequestInit) => Promise<Response>;
export type McpApiResult<T> = { value: T } | { error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function resultOf<T>(response: Response, fallback: string): Promise<McpApiResult<T>> {
  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    return { error: isRecord(body) && typeof body.error === 'string' ? body.error : fallback };
  }
  return { value: body as T };
}

export async function readMcpCatalog(
  request: McpRequest,
  repositoryId: string,
  environmentId?: string,
): Promise<McpApiResult<McpRepositoryCatalog>> {
  const route = api.workspace(repositoryId).catalog;
  const response = await request(route.url({ query: { [MCP_REPOSITORY_ID_QUERY]: repositoryId, environmentId } }));
  return await resultOf(
    response,
    t('mcp.ui.theSyncedMcpCatalogCouldNotBeRead', 'The synced MCP catalog could not be read.'),
  );
}

export async function discoverMcpCatalog(
  requestWithStepUp: McpRequest,
  repositoryId: string,
  environmentId?: string,
): Promise<McpApiResult<McpRepositoryCatalog>> {
  const route = api.workspace(repositoryId).discover;
  const response = await requestWithStepUp(route.url(), {
    method: route.spec.method,
    headers: JSON_HEADERS,
    body: JSON.stringify({ repositoryId, environmentId }),
  });
  return await resultOf(response, t('mcp.ui.mcpDiscoveryCouldNotBeCompleted', 'MCP discovery could not be completed.'));
}

export async function startMcpAuthorization(
  requestWithStepUp: McpRequest,
  repositoryId: string,
  serverName: string,
  environmentId?: string,
  expectedPluginOwner?: McpRepositoryServer['pluginOwner'],
): Promise<McpApiResult<McpAuthorizationFlow>> {
  const route = api.workspace(repositoryId).authorize;
  const response = await requestWithStepUp(route.url(), {
    method: route.spec.method,
    headers: JSON_HEADERS,
    body: JSON.stringify({ repositoryId, serverName, environmentId, expectedPluginOwner }),
  });
  return await resultOf(
    response,
    t('mcp.ui.mcpAuthorizationCouldNotBeStarted', 'MCP authorization could not be started.'),
  );
}

export async function readMcpAuthorization(
  request: McpRequest,
  repositoryId: string,
  flowId: string,
): Promise<McpApiResult<McpAuthorizationFlow>> {
  const route = api.workspace(repositoryId).readAuthorization;
  const response = await request(
    route.url({ params: { [MCP_FLOW_ID_PARAM]: flowId }, query: { [MCP_REPOSITORY_ID_QUERY]: repositoryId } }),
  );
  return await resultOf(
    response,
    t('mcp.ui.theAuthorizationStateCouldNotBeRead', 'The authorization state could not be read.'),
  );
}

export async function cancelMcpAuthorization(
  requestWithStepUp: McpRequest,
  repositoryId: string,
  flowId: string,
): Promise<McpApiResult<McpAuthorizationFlow>> {
  const route = api.workspace(repositoryId).cancelAuthorization;
  const response = await requestWithStepUp(
    route.url({ params: { [MCP_FLOW_ID_PARAM]: flowId }, query: { [MCP_REPOSITORY_ID_QUERY]: repositoryId } }),
    { method: route.spec.method },
  );
  return await resultOf(
    response,
    t('mcp.ui.theAuthorizationFlowCouldNotBeCancelled', 'The authorization flow could not be cancelled.'),
  );
}

/** Step-up gated: a new server is new executable or networked configuration. */
export async function addMcpServer(
  requestWithStepUp: McpRequest,
  body: McpAddServerRequest,
): Promise<McpApiResult<McpAddServerResult>> {
  const route =
    body.scope === 'repository' && body.repositoryId ? api.workspace(body.repositoryId).addServer : api.host.addServer;
  const response = await requestWithStepUp(route.url(), {
    method: route.spec.method,
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...body, scope: mcpScopeToWire(body.scope) }),
  });
  return await resultOf(response, t('mcp.ui.theServerCouldNotBeAdded', 'The server could not be added.'));
}

/** Every saved-definition mutation uses the caller's elevated transport. Omitted args retain saved arguments. */
export async function mutateSavedMcpServer(
  requestWithStepUp: McpRequest,
  action: 'edit' | 'remove',
  body: Omit<McpMutateServerRequest, 'entry'> & {
    entry?:
      | { type: 'http'; url: string; headers: Record<string, string> }
      | { command: string; env: Record<string, string> };
  },
): Promise<McpApiResult<McpMutateServerResult>> {
  const routes = body.repositoryId ? api.workspace(body.repositoryId) : api.host;
  const route = action === 'edit' ? routes.editServer : routes.removeServer;
  return await resultOf(
    await requestWithStepUp(route.url(), {
      method: route.spec.method,
      headers: JSON_HEADERS,
      body: JSON.stringify({ ...body, scope: mcpScopeToWire(body.scope) }),
    }),
    t('mcp.ui.theSavedDefinitionCouldNotBeChanged', 'The saved definition could not be changed.'),
  );
}

export async function readHostMcpServers(request: McpRequest): Promise<McpApiResult<McpHostServers>> {
  const route = api.host.hostServers;
  return await resultOf(
    await request(route.url()),
    t('mcp.ui.yourMcpServersCouldNotBeRead', 'Your MCP servers could not be read.'),
  );
}

export async function readMcpSettings(request: McpRequest): Promise<McpApiResult<McpHostSettingsView>> {
  const route = api.host.readSettings;
  return await resultOf(
    await request(route.url()),
    t('mcp.ui.yourMcpSettingsCouldNotBeRead', 'Your MCP settings could not be read.'),
  );
}

/** Step-up gated: turning approval off lets tools change data without asking. */
export async function saveMcpSettings(
  requestWithStepUp: McpRequest,
  body: McpHostSettingsView,
): Promise<McpApiResult<McpHostSettingsView>> {
  const route = api.host.saveSettings;
  return await resultOf(
    await requestWithStepUp(route.url(), {
      method: route.spec.method,
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    }),
    t('mcp.ui.yourMcpSettingsCouldNotBeSaved', 'Your MCP settings could not be saved.'),
  );
}

/** Step-up gated: stores one missing `${vault:NAME}` secret for a workspace server without echoing it. */
export async function supplyRepositorySecret(
  requestWithStepUp: McpRequest,
  body: McpRepositorySecretRequest,
): Promise<McpApiResult<McpSupplySecretResult>> {
  const route = api.workspace(body.repositoryId).repositorySecret;
  return await resultOf(
    await requestWithStepUp(route.url(), {
      method: route.spec.method,
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    }),
    t('mcp.ui.poCouldNotSaveThatSecret', 'Po could not save that secret.'),
  );
}

export interface McpEnvironment {
  id: string;
  label: string;
}

export async function readMcpEnvironments(request: McpRequest): Promise<McpEnvironment[]> {
  const response = await request(pluginApiBase({ scope: 'host' }, 'environment'));
  if (!response.ok) throw new Error(String(response.status));
  const data: unknown = await response.json();
  if (!isRecord(data) || !Array.isArray(data.profiles)) throw new Error('Invalid environment catalog');
  return data.profiles.filter(
    (profile): profile is McpEnvironment =>
      isRecord(profile) &&
      typeof profile.id === 'string' &&
      !!profile.id &&
      profile.id !== 'default' &&
      typeof profile.label === 'string' &&
      !!profile.label,
  );
}

export async function removeMcpSignIn(
  requestWithStepUp: McpRequest,
  body: { repositoryId: string; serverName: string; environmentId: string; confirmation: string },
): Promise<McpApiResult<{ removed: true }>> {
  const route = api.workspace(body.repositoryId).removeSignIn;
  return resultOf(
    await requestWithStepUp(route.url(), {
      method: route.spec.method,
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    }),
    t('mcp.ui.removalFailed', 'Could not remove the sign-in. Check the current sign-in before trying again.'),
  );
}
