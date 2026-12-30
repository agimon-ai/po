import type { HostConfigService } from '@agimon-ai/po-config';
import { pluginMcpSourceAsync } from '@agimon-ai/po-config/agentPluginMcp';
import { domainNamesOf, loadDomainsAsync, resolveManifestPluginEntriesAsync } from '@agimon-ai/po-config/domains';
import type { PoHostRuntimeService } from '@agimon-ai/po-contract';
import type { PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import { McpServerSnapshotSchema } from '@agimon-ai/po-core/mcpStatus';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { marketplaceOrigin } from '@agimon-ai/po-core/verifiedArchive';
import type { Path } from 'effect';
import { Value } from 'typebox/value';

import { McpSecretSupplyError } from '../../dataTypes/mcpSecretsErrors';
import { McpPluginOwnerChanged } from '../../dataTypes/mcpSettingsErrors';
import type { McpHostSettings } from '../../services/mcpHostSettings';
import { projectedSourceMcpScope, repositoryMcpScope, USER_MCP_SCOPE } from '../../services/mcpScope';
import { prepareSecretAddition } from '../../services/mcpSecrets';
import { parseMcpServerAddition } from '../../services/mcpServerConfig';
import {
  failureCategory,
  type McpExpectedOwner,
  McpSettingsManager,
  type McpSettingsLiveSources,
  resolveWritablePlugin,
  VAULT_UNAVAILABLE,
} from '../../services/mcpSettingsManager';
import { requireConfigFiles } from '../../services/nodeHost';
import { routes } from '../../types/apiRoutes';
import { MCP_FLOW_ID_PARAM, MCP_REPOSITORY_ID_QUERY, mcpScopeToWire, type McpServerTarget } from '../../types/webMcp';
import type { McpAdminVault } from '../mcpSecrets';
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
} from './http';

/**
 * What sits above a flow id, read off the flow route itself.
 *
 * This handler matches paths by hand rather than through a router, so the one
 * route carrying a parameter is split here: everything before `:flowId` is the
 * prefix a request must start with, and what follows it is the id.
 */
const AUTHORIZATION_FLOW_PREFIX = routes.readAuthorization.path.replace(`:${MCP_FLOW_ID_PARAM}`, '');

// Legacy 32-hex ids, `repo-` ids, and the UUIDs the workspace registry mints today.
const REPOSITORY_ID =
  /^(?:[a-f0-9]{32}|repo-[A-Za-z0-9_-]{24}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u;
const FLOW_ID = /^[a-f0-9-]{36}$/u;
const PLUGIN_ID = /^[a-f0-9]{64}$/u;
const REPOSITORY_CONFIG_FILE = '.mcp.json';
const USER_CONFIG_LABEL = 'your personal MCP config';
const PLUGIN_DATA_DIRECTORY = 'plugin-data';

/** How a plugin's file is named in a refusal. The name is the plugin's, never its path. */
function pluginConfigLabel(pluginName: string): string {
  return `the ${pluginName} plugin's .mcp.json`;
}

function repositoryIdOf(value: unknown): string | undefined {
  return typeof value === 'string' && REPOSITORY_ID.test(value) ? value : undefined;
}

/**
 * The write target a caller named, never a path: absent or `{ kind: 'repository' }` is the repository's
 * own `.mcp.json`, and `{ kind: 'plugin', pluginId }` names a plugin by its stable id. `null` is malformed.
 */
function targetOf(value: unknown): McpServerTarget | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).sort().join(',');
  if (value.kind === 'repository' && keys === 'kind') return { kind: 'repository' };
  if (value.kind === 'plugin' && keys === 'kind,pluginId' && typeof value.pluginId === 'string')
    return PLUGIN_ID.test(value.pluginId) ? { kind: 'plugin', pluginId: value.pluginId } : null;
  return null;
}

function resolveRepository(context: McpHubContext, repositoryId: string): string | undefined {
  return context.resolveRepository?.(repositoryId);
}

/**
 * Every plugin MCP config the repository's domains name, not only the ones its last sync selected,
 * so settings lists and connects each configured server. A remote plugin that was never fetched
 * has no directory yet and is skipped rather than installed by a read.
 */
async function liveSources(
  context: McpHubContext,
  repositoryRoot: string,
  environmentId?: string,
): Promise<McpSettingsLiveSources> {
  const userConfig = userConfigPath(context);
  const home = context.homeDirectory;
  // The hub's admitted environment decides which plugin `${VAR}` keys come from Vault.
  const environment = {
    ...(environmentId ? { environmentId } : {}),
    environment: context.environment ?? {},
    homeDirectory: home,
  };
  if (!home) return { userConfigPath: userConfig, pluginSources: [], diagnostics: [], ...environment };
  try {
    const fs = context.fs?.();
    const path = context.path;
    if (!fs || !path) throw new Error('MCP domain discovery needs the host filesystem and path.');
    const host = context.hostConfig?.();
    // Explicit null keeps local plugins available without consulting disk for marketplace authority.
    const origin = host ? marketplaceOrigin((await host.read()).settings.marketplace?.url) : null;
    const manifest = await loadDomainsAsync(
      fs,
      repositoryRoot,
      BACKGROUND_CONTEXT,
      home,
      context.environment,
      origin,
      path,
    );
    const entries = await resolveManifestPluginEntriesAsync(
      fs,
      manifest,
      domainNamesOf(manifest),
      [],
      BACKGROUND_CONTEXT,
      home,
      path,
    );
    const poHome = poHomeDirectory(home, context.environment ?? {}, path);
    const dataRoot = path.join(poHome, PLUGIN_DATA_DIRECTORY);
    const found = await Promise.all(
      entries.map(async (entry) => {
        const check = fs.access
          ? await fs.access(entry.directory, undefined, BACKGROUND_CONTEXT)
          : await fs.exists(entry.directory, BACKGROUND_CONTEXT);
        if (!check.ok) {
          const { code, nativeCode } = check.error;
          if (code !== 'not_found' && nativeCode !== 'ENOENT') {
            const category = failureCategory({ code: nativeCode ?? code });
            context.onNotice(`MCP plugin directory check failed (${category}).`);
          }
          return undefined;
        }
        if (check.value === false) return undefined;
        const source = await pluginMcpSourceAsync(fs, entry, dataRoot, BACKGROUND_CONTEXT, path);
        if (!source) return undefined;
        return {
          source,
          plugin: {
            sourceId: source.sourceId,
            name: entry.name ?? path.basename(entry.directory),
            // A git or npm plugin is fetched into Po's home: its files belong to that package.
            installed: entry.source?.type === 'git' || entry.source?.type === 'npm',
          },
        };
      }),
    );
    const live = found.filter((item) => item !== undefined);
    return {
      userConfigPath: userConfig,
      pluginSources: live.map((item): PoMcpProjectionSource => item.source),
      diagnostics: [],
      plugins: live.map((item) => item.plugin),
      runtimeDirectories: [poHome],
      ...environment,
    };
  } catch (error) {
    context.onNotice(`MCP plugin source resolution failed (${failureCategory(error)}).`);
    return {
      userConfigPath: userConfig,
      pluginSources: [],
      diagnostics: ["Po couldn't read this repository's domains, so only servers from its last sync are listed."],
      ...environment,
    };
  }
}

function errorStatus(error: unknown): { status: number; message: string } {
  if (isVaultUnavailable(error)) return { status: 503, message: VAULT_UNAVAILABLE };
  const message = error instanceof Error ? error.message : '';
  if (message.includes('already active')) return { status: 409, message };
  if (message.startsWith('Sync this repository')) return { status: 409, message };
  if (message.includes('not enabled')) return { status: 404, message };
  return { status: 500, message: 'MCP management could not complete that request.' };
}

async function handleCatalog(manager: McpSettingsManager, request: Request, context: McpHubContext): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const environmentId = params.get('environmentId') ?? undefined;
  if (!validEnvironmentId(environmentId) || params.getAll('environmentId').length > 1)
    return json({ error: 'Invalid environmentId.' }, 400);
  const repositoryId = repositoryIdOf(params.get(MCP_REPOSITORY_ID_QUERY));
  if (!repositoryId) return json({ error: 'A valid repositoryId is required.' }, 400);
  const repositoryRoot = resolveRepository(context, repositoryId);
  if (!repositoryRoot) return json({ error: 'That repository is not available to this hub.' }, 404);
  try {
    return json(
      await manager.readCatalog(
        repositoryId,
        repositoryRoot,
        await context.readRepositorySync?.(repositoryId),
        await liveSources(context, repositoryRoot, environmentId),
      ),
    );
  } catch (error) {
    context.onNotice(`MCP catalog read failed (${failureCategory(error)}).`);
    return json({ error: 'The synced MCP catalog could not be read.' }, 500);
  }
}

async function handleDiscovery(
  manager: McpSettingsManager,
  request: Request,
  context: McpHubContext,
): Promise<Response> {
  const body = await bodyOf(request);
  const environmentId = body?.environmentId;
  if (!validEnvironmentId(environmentId)) return json({ error: 'Invalid environmentId.' }, 400);
  if (body?.scope === 'global')
    return json({ error: "The 'global' scope was renamed to 'host'. Update this client." }, 400);
  const repositoryId = repositoryIdOf(body?.repositoryId);
  if (!repositoryId) return json({ error: 'A valid repositoryId is required.' }, 400);
  const hasServerName = body?.serverName !== undefined;
  const serverName = hasServerName ? serverNameOf(body.serverName) : undefined;
  if (hasServerName && !serverName) return json({ error: 'A valid serverName is required.' }, 400);
  const expected = body?.expectedPluginOwner;
  if (expected !== undefined && !Value.Check(McpServerSnapshotSchema.properties.pluginOwner, expected))
    return json({ error: 'Invalid expected plugin owner.' }, 400);
  if (expected !== undefined && !serverName)
    return json({ error: 'A serverName is required when expectedPluginOwner is provided.' }, 400);
  const repositoryRoot = resolveRepository(context, repositoryId);
  if (!repositoryRoot) return json({ error: 'That repository is not available to this hub.' }, 404);
  try {
    const sync = await context.readRepositorySync?.(repositoryId);
    const live = await liveSources(context, repositoryRoot, environmentId);
    const discoverOptions =
      serverName !== undefined
        ? { serverName, ...(expected !== undefined ? { expectedPluginOwner: expected } : {}) }
        : undefined;
    return json(
      discoverOptions
        ? await manager.discover(repositoryId, repositoryRoot, sync, live, discoverOptions)
        : await manager.discover(repositoryId, repositoryRoot, sync, live),
    );
  } catch (error) {
    if (error instanceof McpPluginOwnerChanged)
      return json({ code: 'MCP_PLUGIN_OWNER_CHANGED', error: error.message }, 409);
    const failure = errorStatus(error);
    return json({ error: failure.message }, failure.status);
  }
}

async function handleRemoveSignIn(
  manager: McpSettingsManager,
  request: Request,
  context: McpHubContext,
): Promise<Response> {
  const body = await bodyOf(request);
  const repositoryId = repositoryIdOf(body?.repositoryId);
  const serverName = serverNameOf(body?.serverName);
  const environmentId = body?.environmentId;
  if (
    !repositoryId ||
    !serverName ||
    !validEnvironmentId(environmentId) ||
    !environmentId ||
    typeof body?.confirmation !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(body.confirmation)
  )
    return json({ error: 'Review the saved sign-in first.' }, 400);
  const root = resolveRepository(context, repositoryId);
  if (!root) return json({ error: 'That repository is not available to this hub.' }, 404);
  try {
    await manager.removeSignIn(
      repositoryId,
      root,
      await context.readRepositorySync?.(repositoryId),
      serverName,
      body.confirmation,
      await liveSources(context, root, environmentId),
    );
    return json({ removed: true, configurationPreserved: true, providerRevoked: false });
  } catch (error) {
    context.onNotice(`MCP sign-in removal failed (${failureCategory(error)}).`);
    return json({ error: 'Review the current sign-in before removing it.' }, 409);
  }
}

async function handleAuthorize(
  manager: McpSettingsManager,
  request: Request,
  context: McpHubContext,
): Promise<Response> {
  const body = await bodyOf(request);
  const environmentId = body?.environmentId;
  if (!validEnvironmentId(environmentId)) return json({ error: 'Invalid environmentId.' }, 400);
  if (body?.scope === 'global')
    return json({ error: "The 'global' scope was renamed to 'host'. Update this client." }, 400);
  const repositoryId = repositoryIdOf(body?.repositoryId);
  const serverName = serverNameOf(body?.serverName);
  if (!repositoryId || !serverName) return json({ error: 'A valid repositoryId and serverName are required.' }, 400);
  const expected = body?.expectedPluginOwner;
  if (expected !== undefined && !Value.Check(McpServerSnapshotSchema.properties.pluginOwner, expected))
    return json({ error: 'Invalid expected plugin owner.' }, 400);
  const repositoryRoot = resolveRepository(context, repositoryId);
  if (!repositoryRoot) return json({ error: 'That repository is not available to this hub.' }, 404);
  try {
    return json(
      await manager.authorize(
        repositoryId,
        repositoryRoot,
        await context.readRepositorySync?.(repositoryId),
        serverName,
        context.oauthRedirect?.(),
        await liveSources(context, repositoryRoot, environmentId),
        expected,
        async () => {
          if (resolveRepository(context, repositoryId) !== repositoryRoot) throw new Error('Repository changed.');
          return {
            sync: await context.readRepositorySync?.(repositoryId),
            live: await liveSources(context, repositoryRoot, environmentId),
          };
        },
      ),
      202,
    );
  } catch (error) {
    if (error instanceof McpPluginOwnerChanged)
      return json({ code: 'MCP_PLUGIN_OWNER_CHANGED', error: error.message }, 409);
    const failure = errorStatus(error);
    return json({ error: failure.message }, failure.status);
  }
}

/** Stores one key a configured server asks for. The value is read once and never answered with. */
async function handleRepositorySecret(
  manager: McpSettingsManager,
  request: Request,
  context: McpHubContext,
): Promise<Response> {
  const body = await bodyOf(request);
  const environmentId = body?.environmentId;
  if (!validEnvironmentId(environmentId)) return json({ error: 'Invalid environmentId.' }, 400);
  const repositoryId = repositoryIdOf(body?.repositoryId);
  const serverName = serverNameOf(body?.serverName);
  if (!repositoryId || !serverName || typeof body?.name !== 'string') {
    return json({ error: 'A valid repositoryId, serverName and key name are required.' }, 400);
  }
  const expected = body?.expectedPluginOwner;
  if (expected !== undefined && !Value.Check(McpServerSnapshotSchema.properties.pluginOwner, expected))
    return json({ error: 'Invalid expected plugin owner.' }, 400);
  const repositoryRoot = resolveRepository(context, repositoryId);
  if (!repositoryRoot) return json({ error: 'That repository is not available to this hub.' }, 404);
  try {
    return json(
      await manager.supplySecret(
        repositoryId,
        repositoryRoot,
        await context.readRepositorySync?.(repositoryId),
        { serverName, name: body.name, value: body.value, ...(expected ? { expectedPluginOwner: expected } : {}) },
        () => liveSources(context, repositoryRoot, environmentId),
      ),
    );
  } catch (error) {
    if (error instanceof McpSecretSupplyError) return json({ error: error.message }, error.status);
    if (error instanceof McpPluginOwnerChanged)
      return json({ code: 'MCP_PLUGIN_OWNER_CHANGED', error: error.message }, 409);
    const failure = errorStatus(error);
    return json({ error: failure.message }, failure.status);
  }
}

async function handleAuthorizationFlow(
  manager: McpSettingsManager,
  request: Request,
  context: McpHubContext,
  path: string,
): Promise<Response> {
  const flowId = path.slice(AUTHORIZATION_FLOW_PREFIX.length);
  const repositoryId = repositoryIdOf(new URL(request.url).searchParams.get(MCP_REPOSITORY_ID_QUERY));
  if (!repositoryId || !FLOW_ID.test(flowId))
    return json({ error: 'A valid repositoryId and flow id are required.' }, 400);
  if (!resolveRepository(context, repositoryId)) {
    return json({ error: 'That repository is not available to this hub.' }, 404);
  }
  if (request.method === routes.cancelAuthorization.method) {
    const flow = await manager.cancelAuthorization(flowId, repositoryId);
    return flow ? json(flow) : json({ error: 'That authorization flow was not found.' }, 404);
  }
  const flow = manager.getAuthorization(flowId, repositoryId);
  return flow ? json(flow) : json({ error: 'That authorization flow was not found.' }, 404);
}

async function handleAddServer(
  manager: McpSettingsManager,
  request: Request,
  context: McpHubContext,
): Promise<Response> {
  const body = await bodyOf(request);
  const environmentId = body?.environmentId;
  if (!validEnvironmentId(environmentId)) return json({ error: 'Invalid environmentId.' }, 400);
  if (body?.scope === 'global')
    return json({ error: "The 'global' scope was renamed to 'host'. Update this client." }, 400);
  const scope = mcpScopeFromWire(body?.scope);
  if (!body || !scope) return json({ error: 'Choose where to add the server.' }, 400);
  const addition = parseMcpServerAddition(body.name, body.entry, body.trusted);
  if (!addition.ok) return json({ error: addition.error }, addition.status);
  const prepared = prepareSecretAddition(addition.value, body.secretFields);
  if (!prepared.ok) return json({ error: prepared.error }, prepared.status);
  const { secrets } = prepared.value;
  const requested = targetOf(body.target);
  if (requested === null || (scope === 'host' && requested !== undefined))
    return json({ error: 'Choose this workspace or one of its plugins.' }, 400);

  let target: { filePath: string; label: string; secretScope: () => Promise<string> };
  if (scope === 'repository') {
    const repositoryId = repositoryIdOf(body.repositoryId);
    if (!repositoryId) return json({ error: 'A valid repositoryId is required.' }, 400);
    const repositoryRoot = resolveRepository(context, repositoryId);
    if (!repositoryRoot) return json({ error: 'That repository is not available to this hub.' }, 404);
    if (requested?.kind === 'plugin') {
      const configFiles = requireConfigFiles(context.fs?.());
      const plugin = await resolveWritablePlugin(
        requested.pluginId,
        repositoryRoot,
        await liveSources(context, repositoryRoot),
        context.path,
        configFiles,
      );
      if (!plugin.ok) return json({ error: plugin.reason }, plugin.status);
      target = {
        filePath: plugin.path,
        label: pluginConfigLabel(plugin.pluginName),
        secretScope: async () =>
          await projectedSourceMcpScope(plugin.source, repositoryRoot, context.path, configFiles),
      };
    } else {
      target = {
        filePath: context.path.join(repositoryRoot, REPOSITORY_CONFIG_FILE),
        label: REPOSITORY_CONFIG_FILE,
        secretScope: async () =>
          await repositoryMcpScope(repositoryRoot, context.path, requireConfigFiles(context.fs?.())),
      };
    }
  } else {
    const filePath = userConfigPath(context);
    if (!filePath) return json({ error: "Po couldn't find your home directory on this hub." }, 503);
    target = { filePath, label: USER_CONFIG_LABEL, secretScope: async () => USER_MCP_SCOPE };
  }

  try {
    // The scope matches what a session derives for this layer, so the session finds these secrets.
    const secretScope = await target.secretScope();
    const result = await manager.addServer(
      target.filePath,
      target.label,
      prepared.value.addition,
      secrets.length === 0 ? undefined : { scope: secretScope, writes: secrets, environmentId },
    );
    return result.ok
      ? json({ scope: mcpScopeToWire(scope), name: addition.value.name }, 201)
      : json({ error: result.error }, result.status);
  } catch (error) {
    context.onNotice(`MCP server addition failed (${failureCategory(error)}).`);
    if (isVaultUnavailable(error)) return json({ error: VAULT_UNAVAILABLE }, 503);
    return json({ error: `Po couldn't save ${target.label}.` }, 500);
  }
}

async function handleMutateServer(
  manager: McpSettingsManager,
  request: Request,
  context: McpHubContext,
  settings?: McpHostSettings,
): Promise<Response> {
  const body = await bodyOf(request);
  if (body?.scope === 'global')
    return json({ error: "The 'global' scope was renamed to 'host'. Update this client." }, 400);
  const allowed = new Set(['scope', 'repositoryId', 'target', 'name', 'revision', 'entry', 'trusted']);
  const scope = mcpScopeFromWire(body?.scope);
  if (
    !body ||
    Object.keys(body).some((key) => !allowed.has(key)) ||
    !scope ||
    typeof body.revision !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(body.revision)
  )
    return json({ error: 'A saved scope, name and current revision are required.' }, 400);
  const name = serverNameOf(body.name);
  if (!name) return json({ error: 'A valid name is required.' }, 400);
  const requested = targetOf(body.target);
  if (requested === null || (scope === 'host' && requested !== undefined))
    return json({ error: 'A saved scope, name and current revision are required.' }, 400);
  const editing = request.method === routes.editServer.method;
  const parsed = editing ? parseMcpServerAddition(name, body.entry, body.trusted) : undefined;
  if (parsed && !parsed.ok) return json({ error: parsed.error }, parsed.status);
  if (!editing && body.entry !== undefined) return json({ error: 'Remove does not accept an entry.' }, 400);
  const repositoryId = repositoryIdOf(body.repositoryId);
  if ((scope === 'repository' || body.repositoryId !== undefined) && !repositoryId)
    return json({ error: 'A valid repositoryId is required.' }, 400);
  const root = repositoryId ? resolveRepository(context, repositoryId) : undefined;
  if (repositoryId && !root) return json({ error: 'That repository is not available to this hub.' }, 404);
  const live = root ? await liveSources(context, root) : undefined;
  let filePath = scope === 'repository' ? context.path.join(root!, REPOSITORY_CONFIG_FILE) : userConfigPath(context);
  if (!filePath) return json({ error: "Po couldn't find your home directory on this hub." }, 503);
  let label = scope === 'repository' ? REPOSITORY_CONFIG_FILE : USER_CONFIG_LABEL;
  let expected: McpExpectedOwner = scope === 'host' ? 'host' : 'repository';
  if (requested?.kind === 'plugin') {
    const plugin = await resolveWritablePlugin(
      requested.pluginId,
      root!,
      live,
      context.path,
      requireConfigFiles(context.fs?.()),
    );
    if (!plugin.ok) return json({ error: plugin.reason }, plugin.status);
    filePath = plugin.path;
    label = pluginConfigLabel(plugin.pluginName);
    expected = { pluginId: plugin.pluginId };
  }
  try {
    const repository =
      repositoryId && root
        ? {
            id: repositoryId,
            root,
            sync: await context.readRepositorySync?.(repositoryId),
            live,
          }
        : undefined;
    const result = await manager.mutateServer(
      filePath,
      label,
      name,
      body.revision,
      expected,
      repository,
      parsed?.ok ? parsed.value : undefined,
      isRecord(body.entry) && !Object.hasOwn(body.entry, 'args'),
    );
    if (!result.ok) return json({ error: result.error }, result.status);
    // Each live session drops the server only when its own copy came from the file that lost it.
    // Sessions do not track plugin files as owned, so a plugin removal reaches them at the next sync.
    const notified = !editing && settings !== undefined && requested?.kind !== 'plugin';
    if (notified)
      settings.serverRemoved({
        scope,
        name,
        ...(scope === 'repository' && root ? { repositoryRoot: root } : {}),
      });
    return json({
      scope: mcpScopeToWire(scope),
      name,
      credentialsPreserved: true,
      liveSessionsChanged: notified,
      syncRequired: true,
      shadowedDefinition: result.value,
    });
  } catch (error) {
    context.onNotice(`MCP server update failed (${failureCategory(error)}).`);
    return json({ error: `Po couldn't save ${label}.` }, 500);
  }
}

async function handleHostServers(manager: McpSettingsManager, context: McpHubContext): Promise<Response> {
  const filePath = userConfigPath(context);
  if (!filePath) return json({ error: "Po couldn't find your home directory on this hub." }, 503);
  try {
    const result = await manager.listServers(filePath, USER_CONFIG_LABEL);
    return result.ok ? json({ servers: result.value }) : json({ error: result.error }, result.status);
  } catch (error) {
    context.onNotice(`MCP host server listing failed (${failureCategory(error)}).`);
    return json({ error: `Po couldn't read ${USER_CONFIG_LABEL}.` }, 500);
  }
}

type McpHubContext = PoApiContext & Pick<McpHubApiOptions, 'fs' | 'hostConfig' | 'path'>;

export interface McpHubApiOptions {
  readonly pool?: import('@agimon-ai/po-mcp-proxy').McpHttpPool;
  readonly proxyHost?: import('@agimon-ai/po-mcp-proxy').ProxyHostService;
  fs?: () => FileSystem | undefined;
  hostRuntime?: () => PoHostRuntimeService | undefined;
  path: Path.Path;
  hostConfig?: () => HostConfigService | undefined;
  invocation?: PoInvocation['Service'];
  /** The Po vault, read per request so a binding that arrives after mount is still used. */
  vault: () => McpAdminVault | undefined;
  /** Po-wide MCP preferences, shared with live sessions so a save reaches them at once. */
  settings?: McpHostSettings;
}

/**
 * The hub's MCP settings API. Each mount owns one settings manager, so authorization flows
 * started through it complete and are cancelled through the same mount, and closing the mount
 * cancels them.
 */
export function createMcpHubApi(options: McpHubApiOptions): PoApi {
  return {
    basePath: 'mcp',
    start(apiContext) {
      const context = { ...apiContext, fs: options.fs, path: options.path, hostConfig: options.hostConfig };
      const manager = new McpSettingsManager({
        path: options.path,
        fs: options.fs,
        hostRuntime: options.hostRuntime,
        vault: options.vault,
        invocation: options.invocation,
        pool: options.pool,
        proxyHost: options.proxyHost,
      });
      return {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (request.method === routes.catalog.method && path === routes.catalog.path) {
            return await handleCatalog(manager, request, context);
          }
          if (request.method === routes.discover.method && path === routes.discover.path) {
            return await handleDiscovery(manager, request, context);
          }
          if (request.method === routes.removeSignIn.method && path === routes.removeSignIn.path)
            return handleRemoveSignIn(manager, request, context);
          if (request.method === routes.authorize.method && path === routes.authorize.path) {
            return await handleAuthorize(manager, request, context);
          }
          if (request.method === routes.repositorySecret.method && path === routes.repositorySecret.path) {
            return await handleRepositorySecret(manager, request, context);
          }
          if (request.method === routes.addServer.method && path === routes.addServer.path) {
            return await handleAddServer(manager, request, context);
          }
          if (
            (request.method === routes.editServer.method || request.method === routes.removeServer.method) &&
            path === routes.editServer.path
          ) {
            return await handleMutateServer(manager, request, context, options.settings);
          }
          if (request.method === routes.hostServers.method && path === routes.hostServers.path) {
            return handleHostServers(manager, context);
          }
          if (
            options.settings &&
            (request.method === routes.readSettings.method || request.method === routes.saveSettings.method) &&
            path === routes.readSettings.path
          ) {
            return await handleSettings(options.settings, request, context, {
              localCommands: true,
              liveRemoval: true,
            });
          }
          if (
            (request.method === routes.readAuthorization.method ||
              request.method === routes.cancelAuthorization.method) &&
            path.startsWith(AUTHORIZATION_FLOW_PREFIX)
          ) {
            return await handleAuthorizationFlow(manager, request, context, path);
          }
          return json({ error: 'Not found.' }, 404);
        },
        close() {
          void manager.dispose().catch(() => context.onNotice('MCP authorization cleanup failed.'));
        },
      };
    },
  };
}
