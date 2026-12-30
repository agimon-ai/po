import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';

import { VAULT_UNAVAILABLE } from '../../constants/mcp';
import { routes } from '../../types/apiRoutes';
import { MCP_FLOW_ID_PARAM, mcpScopeToWire } from '../../types/webMcp';
import { mcpFailureKind } from '../mcpFailure';
import { createMcpHostServers, type McpHostServers } from '../mcpHostServers';
import {
  bodyOf,
  validEnvironmentId,
  handleSettings,
  isRecord,
  isVaultUnavailable,
  json,
  mcpScopeFromWire,
  serverNameOf,
  userConfigPath,
} from '../mcpHubApi/http';
import { USER_MCP_SCOPE } from '../mcpScope';
import { prepareSecretAddition } from '../mcpSecrets';
import { parseMcpServerAddition } from '../mcpServerConfig';
import type { McpHostHubApiOptions } from './type';

export type { McpHostHubApiOptions } from './type';

const USER_CONFIG_LABEL = 'your personal MCP config';
const NO_HOME = "Po couldn't find your home directory on this hub.";
const REPOSITORY_UNAVAILABLE =
  'Repository MCP management is not available on this host. Manage your own servers instead.';
const LOCAL_UNAVAILABLE = 'Local command servers cannot run on this host. Add a remote server by URL instead.';
const MUTATION_FIELDS = new Set(['scope', 'repositoryId', 'target', 'name', 'revision', 'entry', 'trusted']);
const REVISION = /^[a-f0-9]{64}$/u;
const AUTHORIZATION_FLOW_PREFIX = routes.readAuthorization.path.replace(`:${MCP_FLOW_ID_PARAM}`, '');

/** A server entry that runs a command, which a host without processes cannot start. */
function isLocalEntry(entry: unknown): boolean {
  return isRecord(entry) && 'command' in entry;
}

async function handleAddServer(
  servers: McpHostServers,
  request: Request,
  context: PoApiContext & Pick<McpHostHubApiOptions, 'path'>,
): Promise<Response> {
  const body = await bodyOf(request);
  const environmentId = body?.environmentId;
  if (!validEnvironmentId(environmentId)) return json({ error: 'Invalid environmentId.' }, 400);
  if (body?.scope === 'global')
    return json({ error: "The 'global' scope was renamed to 'host'. Update this client." }, 400);
  const scope = mcpScopeFromWire(body?.scope);
  if (!body || !scope) return json({ error: 'Choose where to add the server.' }, 400);
  if (scope === 'repository') return json({ error: REPOSITORY_UNAVAILABLE }, 501);
  if (isLocalEntry(body.entry)) return json({ error: LOCAL_UNAVAILABLE }, 501);
  const addition = parseMcpServerAddition(body.name, body.entry, body.trusted);
  if (!addition.ok) return json({ error: addition.error }, addition.status);
  const prepared = prepareSecretAddition(addition.value, body.secretFields);
  if (!prepared.ok) return json({ error: prepared.error }, prepared.status);
  if (body.target !== undefined) return json({ error: 'Choose this workspace or one of its plugins.' }, 400);
  const filePath = userConfigPath(context);
  if (!filePath) return json({ error: NO_HOME }, 503);
  const { secrets } = prepared.value;
  try {
    const result = await servers.add(
      filePath,
      USER_CONFIG_LABEL,
      prepared.value.addition,
      secrets.length === 0 ? undefined : { scope: USER_MCP_SCOPE, writes: secrets, environmentId },
    );
    return result.ok
      ? json({ scope: mcpScopeToWire('host'), name: addition.value.name }, 201)
      : json({ error: result.error }, result.status);
  } catch (error) {
    if (isVaultUnavailable(error)) return json({ error: VAULT_UNAVAILABLE }, 503);
    return json({ error: `Po couldn't save ${USER_CONFIG_LABEL}.` }, 500);
  }
}

async function handleMutateServer(
  servers: McpHostServers,
  request: Request,
  context: PoApiContext & Pick<McpHostHubApiOptions, 'path'>,
): Promise<Response> {
  const body = await bodyOf(request);
  if (body?.scope === 'global')
    return json({ error: "The 'global' scope was renamed to 'host'. Update this client." }, 400);
  const scope = mcpScopeFromWire(body?.scope);
  if (
    !body ||
    Object.keys(body).some((key) => !MUTATION_FIELDS.has(key)) ||
    !scope ||
    typeof body.revision !== 'string' ||
    !REVISION.test(body.revision)
  )
    return json({ error: 'A saved scope, name and current revision are required.' }, 400);
  const name = serverNameOf(body.name);
  if (!name) return json({ error: 'A valid name is required.' }, 400);
  if (scope === 'repository' || body.repositoryId !== undefined) return json({ error: REPOSITORY_UNAVAILABLE }, 501);
  if (body.target !== undefined) return json({ error: 'A saved scope, name and current revision are required.' }, 400);
  const editing = request.method === routes.editServer.method;
  if (editing && isLocalEntry(body.entry)) return json({ error: LOCAL_UNAVAILABLE }, 501);
  const parsed = editing ? parseMcpServerAddition(name, body.entry, body.trusted) : undefined;
  if (parsed && !parsed.ok) return json({ error: parsed.error }, parsed.status);
  if (!editing && body.entry !== undefined) return json({ error: 'Remove does not accept an entry.' }, 400);
  const filePath = userConfigPath(context);
  if (!filePath) return json({ error: NO_HOME }, 503);
  try {
    const result = await servers.mutate(
      filePath,
      USER_CONFIG_LABEL,
      name,
      body.revision,
      parsed?.ok ? parsed.value : undefined,
    );
    if (!result.ok) return json({ error: result.error }, result.status);
    // This response tells no session itself. Sessions read this file through the host's `po/mcp-remote-servers`
    // binding and reload when the host reports a change. There is no agent config here, so no `po sync` applies.
    return json({
      scope: mcpScopeToWire('host'),
      name,
      credentialsPreserved: true,
      liveSessionsChanged: false,
      syncRequired: false,
      shadowedDefinition: result.value,
    });
  } catch (error) {
    context.onNotice(`MCP host server mutation failed: ${mcpFailureKind(error)}.`);
    return json({ error: `Po couldn't save ${USER_CONFIG_LABEL}.` }, 500);
  }
}

async function handleHostServers(
  servers: McpHostServers,
  context: PoApiContext & Pick<McpHostHubApiOptions, 'path'>,
): Promise<Response> {
  const filePath = userConfigPath(context);
  if (!filePath) return json({ error: NO_HOME }, 503);
  try {
    const result = await servers.list(filePath, USER_CONFIG_LABEL);
    return result.ok ? json({ servers: result.value }) : json({ error: result.error }, result.status);
  } catch (error) {
    context.onNotice(`MCP host server listing failed: ${mcpFailureKind(error)}.`);
    return json({ error: `Po couldn't read ${USER_CONFIG_LABEL}.` }, 500);
  }
}

/** Catalogs, discovery and sign-in need a repository checkout and local processes; this host has neither. */
function isRepositoryRoute(request: Request, path: string): boolean {
  const flow =
    request.method === routes.readAuthorization.method || request.method === routes.cancelAuthorization.method;
  return (
    [routes.catalog, routes.discover, routes.authorize, routes.removeSignIn].some(
      (route) => request.method === route.method && path === route.path,
    ) ||
    (flow && path.startsWith(AUTHORIZATION_FLOW_PREFIX))
  );
}

/**
 * The hub's MCP settings API for a host that has a filesystem but no repository checkout and no processes:
 * approval, and the person's own remote servers. A repository route, or a command server, is answered 501,
 * so the settings page says what this host cannot do instead of showing an empty catalog.
 */
export function createMcpHostHubApi(options: McpHostHubApiOptions): PoApi {
  const servers = createMcpHostServers({ path: options.path, fs: options.fs, vault: options.vault });
  return {
    basePath: 'mcp',
    start(apiContext) {
      const context = { ...apiContext, path: options.path };
      return {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (request.method === routes.hostServers.method && path === routes.hostServers.path)
            return await handleHostServers(servers, context);
          if (
            (request.method === routes.readSettings.method || request.method === routes.saveSettings.method) &&
            path === routes.readSettings.path
          )
            return await handleSettings(options.settings, request, context, {
              localCommands: false,
              liveRemoval: false,
            });
          if (request.method === routes.addServer.method && path === routes.addServer.path)
            return await handleAddServer(servers, request, context);
          if (
            (request.method === routes.editServer.method || request.method === routes.removeServer.method) &&
            path === routes.editServer.path
          )
            return await handleMutateServer(servers, request, context);
          if (isRepositoryRoute(request, path)) return json({ error: REPOSITORY_UNAVAILABLE }, 501);
          return json({ error: 'Not found.' }, 404);
        },
        // Nothing to release: every request reads the files and the vault the host holds.
        close: () => undefined,
      };
    },
  };
}
