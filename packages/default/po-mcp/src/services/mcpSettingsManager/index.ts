import type { PoHostRuntimeService } from '@agimon-ai/po-contract';
import type { PoMcpProjectionSource } from '@agimon-ai/po-core/mcpProjection';
import type { PoOAuthRedirect, PoRepositorySyncView } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { McpServerStateChange, McpToolInfo, TokenStore } from '@agimon-ai/po-mcp-proxy';
import type { McpVault } from '@agimon-ai/po-vault';
import { Cause, type Path, Deferred, Effect, Exit, Semaphore } from 'effect';

import { VAULT_UNAVAILABLE } from '../../constants/mcp';
import { McpSecretSupplyError } from '../../dataTypes/mcpSecretsErrors';
import { McpPluginOwnerChanged, SettingsOperationError } from '../../dataTypes/mcpSettingsErrors';
import type { McpConfigGroups, McpConfigSource, McpSessionConfig } from '../../types/mcpConfig';
import type {
  McpAuthorizationFlow,
  McpRepositoryCatalog,
  McpRepositoryServer,
  McpRepositoryServerState,
  McpRepositoryTool,
  McpServerManagement,
  McpServerSource,
  McpServerTargetOption,
} from '../../types/webMcp';
import { buildMcpConfigGroups } from '../configSources';
import { toPiToolName } from '../mcpCatalog';
import { resolveMcpRunner } from '../mcpRunner';
import { cachePathForHome, hubCallbackSink, McpRuntimeOwner, readCatalogWithDiagnostics } from '../mcpRuntime';
import {
  actionVault,
  type McpAdminVault,
  createSecretResolver,
  definitionBinding,
  isSecretName,
  isSecretValue,
  type McpSecretWrite,
  missingSecretNames,
  storeSecret,
  secretFingerprint,
  vaultRefNames,
  withVaultFallback,
  writeSecrets,
} from '../mcpSecrets';
import {
  addMcpServer,
  listManagedMcpServers,
  listMcpServers,
  mcpServerRevision,
  mutateMcpServer,
} from '../mcpServerConfig';
import type { McpConfiguredServer, McpServerAddition, McpServerConfigResult } from '../mcpServerConfig/type';
import {
  createStagingDirectory,
  type McpConfigFiles,
  readJsonDocument,
  removeStagingDirectory,
  requireConfigFiles,
  writeJsonAtomically,
} from '../nodeHost';
import { mcpSessionConfigFromProjection } from '../projection';

const SETTINGS_CONCURRENCY = 8;

// Leave room for tool listing and cleanup before the web proxy’s 30-second header deadline.
const DISCOVERY_TIMEOUT_MS = 20_000;
const AUTHORIZATION_TIMEOUT_MS = 5 * 60_000;
const TERMINAL_FLOW_RETENTION_MS = 5 * 60_000;
const EMPTY_SYNC = { fresh: false, reasons: ['never-synced'] } as const;
export { VAULT_UNAVAILABLE } from '../../constants/mcp';

interface PreparedMcpRepository {
  catalog: McpRepositoryCatalog;
  configSources: McpConfigSource[];
  /** The projected layers the groups were built from, so an origin's source id can be looked up. */
  sources: readonly PoMcpProjectionSource[];
  groups: Awaited<ReturnType<typeof buildMcpConfigGroups>>;
  stagingDirectory?: string;
}

interface InternalAuthorizationFlow extends McpAuthorizationFlow {
  controller: AbortController;
  finished?: Promise<void>;
  cleanupError?: Error;
  stagingDirectory?: string;
  retainedUntil?: number;
  release: () => void;
}

/** Display and install facts for one live plugin, keyed by its projection source id. */
export interface McpSettingsLivePlugin {
  sourceId: string;
  name: string;
  /** Fetched from git or npm, so its files belong to that package rather than to this workspace. */
  installed: boolean;
}

/** What settings reads from disk now, beside the last sync: the person's own config and every domain's plugins. */
export interface McpSettingsLiveSources {
  environmentId?: string;
  homeDirectory?: string;
  userConfigPath?: string;
  pluginSources: readonly PoMcpProjectionSource[];
  diagnostics: readonly string[];
  /** Names and install facts for `pluginSources`. A plugin missing here is never writable. */
  plugins?: readonly McpSettingsLivePlugin[];
  /** Po's own home and install directories. A plugin file under one is never written. */
  runtimeDirectories?: readonly string[];
  /** The hub's admitted environment: a plugin's `${VAR}` it leaves unset is read from Vault. */
  environment?: Readonly<Record<string, string | undefined>>;
}

/** Which saved file a mutation expects to own the name: one of the two scopes, or one plugin. */
export type McpExpectedOwner = 'host' | 'repository' | { pluginId: string };

/** A plugin `.mcp.json` this workspace may write, or why it may not. */
export type McpPluginWritability =
  | { ok: true; path: string; pluginId: string; pluginName: string; source: PoMcpProjectionSource }
  | { ok: false; status: 403 | 404; reason: string };

export interface McpSettingsManagerOptions {
  path: Path.Path;
  readonly fs?: FileSystem | (() => FileSystem | undefined);
  readonly hostRuntime?: PoHostRuntimeService | (() => PoHostRuntimeService | undefined);
  readonly pool?: import('@agimon-ai/po-mcp-proxy').McpHttpPool;
  readonly proxyHost?: import('@agimon-ai/po-mcp-proxy').ProxyHostService;
  invocation?: PoInvocation['Service'];
  discoveryTimeoutMs?: number;
  authorizationTimeoutMs?: number;
  /** The Po vault, read per call. Without one, credentials read as absent and authorization is refused. */
  vault?: () => McpAdminVault | undefined;
  /** Overrides the vault-backed store, for tests. */
  tokenStore?: TokenStore;
}

function configuredServerNames(groups: McpConfigGroups): string[] {
  return [...new Set([...groups.sessionLocal.serverNames, ...groups.shared.serverNames])].sort((left, right) =>
    left.localeCompare(right),
  );
}

function configSources(groups: McpConfigGroups): McpConfigSource[] {
  return [...groups.sessionLocal.configSources, ...groups.shared.configSources];
}

function toolView(serverName: string, tool: McpToolInfo): McpRepositoryTool {
  return {
    name: tool.name,
    piName: toPiToolName(serverName, tool.name),
    ...(tool.description ? { description: tool.description } : {}),
  };
}

function sanitizeDiagnostic(
  message: string,
  repositoryRoot: string,
  stagingDirectory: string | undefined,
  homeDirectory?: string,
): string {
  let safe = message;
  for (const value of [stagingDirectory, repositoryRoot, homeDirectory]) {
    if (value) safe = safe.split(value).join(value === homeDirectory ? '~' : '<repository>');
  }
  return safe.replace(/[A-Za-z]:\\[^\s,;)'"`]+/gu, '<path>').replace(/(^|\s)\/(?!\/)[^\s,;)'"`]+/gu, '$1<path>');
}

function publicFlow(flow: InternalAuthorizationFlow): McpAuthorizationFlow {
  return {
    id: flow.id,
    repositoryId: flow.repositoryId,
    serverName: flow.serverName,
    environmentId: flow.environmentId,
    status: flow.status,
    ...(!isTerminal(flow.status) && flow.authorizationUrl ? { authorizationUrl: flow.authorizationUrl } : {}),
    ...(flow.error ? { error: flow.error } : {}),
    expiresAt: flow.expiresAt,
  };
}

function isTerminal(status: McpAuthorizationFlow['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'expired';
}

function safeAuthorizationUrl(url: URL): string | undefined {
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.toString().length > 4096) return undefined;
  return url.toString();
}

const PLUGIN_SOURCE_PREFIX = 'plugin:';
const PLUGIN_CONFIG_FILE = '.mcp.json';
const REPOSITORY_RUNTIME_DIRECTORY = '.po';
const DEPENDENCY_DIRECTORY = 'node_modules';
const UNKNOWN_PLUGIN = "That plugin is not one of this workspace's plugins.";

/** The browser-facing plugin id: the stable digest after `plugin:`, never a path. */
export function pluginIdOf(sourceId: string): string {
  return sourceId.startsWith(PLUGIN_SOURCE_PREFIX) ? sourceId.slice(PLUGIN_SOURCE_PREFIX.length) : sourceId;
}

/** Never expose provider messages, arbitrary error names, tokens or absolute paths to settings clients. */
export function failureCategory(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof Error && error.name === 'AbortError') return 'cancelled';
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'ENOENT':
      return 'missing path';
    case 'EACCES':
    case 'EPERM':
      return 'permission denied';
    case 'ELOOP':
      return 'symbolic link loop';
    case 'ENOTDIR':
      return 'not a directory';
    case 'ECONNREFUSED':
      return 'connection refused';
    case 'ETIMEDOUT':
      return 'timeout';
    default:
      return 'unexpected error';
  }
}

async function realpathOrResolve(path: Path.Path, fs: McpConfigFiles, candidate: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch (error) {
    // An optional runtime directory may not exist yet. Never trust a lexical path after other failures.
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
      return path.resolve(candidate);
    throw new Error(`Could not verify the MCP path (${failureCategory(error)}).`, { cause: error });
  }
}

function isInside(path: Path.Path, parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Whether one live plugin source is a file this workspace owns: a local plugin's native `.mcp.json`
 * whose real path sits inside the repository, outside node_modules and outside Po's own directories.
 */
export async function pluginWritability(
  source: PoMcpProjectionSource,
  repositoryRoot: string,
  live: McpSettingsLiveSources | undefined,
  path: Path.Path,
  fileSystem?: FileSystem | McpConfigFiles,
): Promise<McpPluginWritability> {
  const plugin = live?.plugins?.find((candidate) => candidate.sourceId === source.sourceId);
  const refuse = (reason: string): McpPluginWritability => ({ ok: false, status: 403, reason });
  if (
    source.owner !== 'plugin' ||
    !plugin ||
    !live?.pluginSources.some((candidate) => candidate.sourceId === source.sourceId)
  )
    return { ok: false, status: 404, reason: UNKNOWN_PLUGIN };
  if (plugin.installed) return refuse('Installed plugin, managed by its package.');
  if (source.format !== 'native' || path.basename(source.configPath) !== PLUGIN_CONFIG_FILE)
    return refuse('Portable plugin config. Edit it in the plugin.');
  const fs = requireConfigFiles(fileSystem);
  let real: string;
  let root: string;
  try {
    real = await fs.realpath(source.configPath);
    root = await fs.realpath(repositoryRoot);
    const stat = await fs.lstat(real);
    if (!stat.isFile()) return refuse("The plugin's .mcp.json is not a file.");
  } catch (error) {
    return refuse(`The plugin's .mcp.json could not be verified (${failureCategory(error)}).`);
  }
  if (path.basename(real) !== PLUGIN_CONFIG_FILE || !isInside(path, root, real))
    return refuse('Outside this workspace.');
  const segments = path.relative(root, real).split(path.sep);
  if (segments.includes(DEPENDENCY_DIRECTORY)) return refuse('Installed under node_modules.');
  if (segments[0] === REPOSITORY_RUNTIME_DIRECTORY) return refuse("Inside Po's runtime directory.");
  for (const directory of live.runtimeDirectories ?? []) {
    if (isInside(path, await realpathOrResolve(path, fs, directory), real))
      return refuse("Inside Po's runtime directory.");
  }
  return { ok: true, path: real, pluginId: pluginIdOf(source.sourceId), pluginName: plugin.name, source };
}

/** Resolves a caller's plugin id against this repository's live plugins only. */
export async function resolveWritablePlugin(
  pluginId: string,
  repositoryRoot: string,
  live: McpSettingsLiveSources | undefined,
  path: Path.Path,
  fileSystem?: FileSystem | McpConfigFiles,
): Promise<McpPluginWritability> {
  const source = live?.pluginSources.find((candidate) => candidate.sourceId === `${PLUGIN_SOURCE_PREFIX}${pluginId}`);
  if (!source) return { ok: false, status: 404, reason: UNKNOWN_PLUGIN };
  return await pluginWritability(source, repositoryRoot, live, path, fileSystem);
}

/** The workspace's own `.mcp.json`, then every plugin `.mcp.json` it may write, in plugin order. */
export async function writableTargets(
  repositoryRoot: string,
  live: McpSettingsLiveSources | undefined,
  path: Path.Path,
  fileSystem?: FileSystem | McpConfigFiles,
): Promise<McpServerTargetOption[]> {
  const targets: McpServerTargetOption[] = [{ kind: 'repository' }];
  const seen = new Set<string>();
  for (const source of live?.pluginSources ?? []) {
    if (seen.has(source.sourceId)) continue;
    seen.add(source.sourceId);
    const writable = await pluginWritability(source, repositoryRoot, live, path, fileSystem);
    if (writable.ok) targets.push({ kind: 'plugin', pluginId: writable.pluginId, pluginName: writable.pluginName });
  }
  return targets;
}

type PluginOwner = NonNullable<McpRepositoryServer['pluginOwner']>;

export interface McpDiscoverOptions {
  readonly serverName?: string;
  readonly expectedPluginOwner?: PluginOwner;
}

interface ManagementReservation {
  readonly repositoryId: string;
  readonly environmentId: string;
  readonly serverName?: string;
}

function reservationsConflict(active: ManagementReservation, next: ManagementReservation): boolean {
  if (active.repositoryId !== next.repositoryId || active.environmentId !== next.environmentId) return false;
  return active.serverName === undefined || next.serverName === undefined || active.serverName === next.serverName;
}

function pickServerEntry<T>(record: Readonly<Record<string, T>> | undefined, serverName: string): Record<string, T> {
  return record && Object.hasOwn(record, serverName) ? { [serverName]: record[serverName] } : {};
}

/** Use the winning credential scope, never a matching server name or a synced display fallback. */
function livePluginOwner(
  groups: PreparedMcpRepository['groups'],
  name: string,
  live?: McpSettingsLiveSources,
): PluginOwner | undefined {
  const origin = groups.serverOrigins?.[name];
  if (origin?.owner !== 'plugin' || !origin.sourceId || groups.serverScopes[name] !== origin.sourceId) return undefined;
  const plugin = live?.plugins?.find((item) => item.sourceId === origin.sourceId);
  if (!plugin?.name || !/^plugin:[a-f0-9]{64}$/u.test(plugin.sourceId)) return undefined;
  if (!live?.pluginSources.some((source) => source.sourceId === plugin.sourceId && source.owner === 'plugin'))
    return undefined;
  if (
    live.plugins?.some(
      (other) => other !== plugin && (other.name === plugin.name || other.sourceId === plugin.sourceId),
    )
  )
    return undefined;
  return { pluginId: pluginIdOf(plugin.sourceId), pluginName: plugin.name };
}

function checkPluginOwner(catalog: McpRepositoryCatalog, name: string, expected?: PluginOwner): void {
  if (!expected) return;
  const owner = catalog.servers.find((server) => server.name === name)?.pluginOwner;
  if (owner?.pluginId !== expected.pluginId || owner.pluginName !== expected.pluginName)
    throw new McpPluginOwnerChanged();
}

export class McpSettingsManager {
  private readonly path: Path.Path;
  private readonly fs?: McpSettingsManagerOptions['fs'];
  private readonly hostRuntime?: McpSettingsManagerOptions['hostRuntime'];
  private readonly pool?: McpSettingsManagerOptions['pool'];
  private readonly proxyHost?: McpSettingsManagerOptions['proxyHost'];
  private readonly discoveryTimeoutMs: number;
  private readonly authorizationTimeoutMs: number;
  private readonly injectedTokenStore?: TokenStore;
  private readonly vault?: () => McpAdminVault | undefined;
  private readonly activeReservations = new Set<ManagementReservation>();
  private readonly flows = new Map<string, InternalAuthorizationFlow>();
  private readonly writes = Semaphore.makeUnsafe(1);
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();

  private readonly invocation: PoInvocation['Service'];

  private async runSettings<A, E>(program: Effect.Effect<A, E>, signal = this.shutdown.signal): Promise<A> {
    signal.throwIfAborted();
    const exit = await this.invocation.runExit(program, { signal });
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      // Preserve typed HTTP failures (including McpSecretSupplyError) at the Promise boundary.
      throw error instanceof SettingsOperationError ? error.cause : error;
    }
    return exit.value;
  }

  private mapSettings<A, B>(items: readonly A[], visit: (item: A) => Promise<B>) {
    return this.runSettings(
      Effect.forEach(
        items,
        (item) =>
          Effect.tryPromise({ try: () => visit(item), catch: (cause) => new SettingsOperationError({ cause }) }),
        {
          concurrency: SETTINGS_CONCURRENCY,
        },
      ),
    );
  }

  private reserve(reservation: ManagementReservation): () => void {
    for (const active of this.activeReservations) {
      if (reservationsConflict(active, reservation)) {
        throw new Error(
          reservation.serverName !== undefined
            ? `MCP management is already active for ${reservation.serverName} in this repository environment.`
            : 'MCP management is already active for this repository environment.',
        );
      }
    }
    this.activeReservations.add(reservation);
    return () => {
      this.activeReservations.delete(reservation);
    };
  }

  private async track<A>(work: () => Promise<A>): Promise<A> {
    this.shutdown.signal.throwIfAborted();
    const task = work();
    this.pending.add(task);
    try {
      return await task;
    } finally {
      this.pending.delete(task);
    }
  }

  // A queued writer can be cancelled. Once admitted, finish the rename or vault rollback before releasing.
  private write<A>(work: () => Promise<A>): Promise<A> {
    return this.track(() =>
      this.runSettings(
        this.writes.withPermit(
          Effect.uninterruptible(
            Effect.tryPromise({ try: work, catch: (cause) => new SettingsOperationError({ cause }) }),
          ),
        ),
      ),
    );
  }

  private resolveFs(): FileSystem {
    const fs = typeof this.fs === 'function' ? this.fs() : this.fs;
    if (!fs) throw new Error('MCP settings require the host filesystem.');
    return fs;
  }

  private resolveHostRuntime(): PoHostRuntimeService | undefined {
    return typeof this.hostRuntime === 'function' ? this.hostRuntime() : this.hostRuntime;
  }

  private existingFileMode(filePath: string): (() => Promise<number | undefined>) | undefined {
    const proxyFs = this.proxyHost?.fs;
    if (!proxyFs) return undefined;
    return async () => (await proxyFs.stat(filePath)).mode;
  }

  constructor(options: McpSettingsManagerOptions) {
    // Standalone Promise callers have no mounted host invocation.
    this.invocation = resolveMcpRunner(options.invocation);
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS;
    this.authorizationTimeoutMs = options.authorizationTimeoutMs ?? AUTHORIZATION_TIMEOUT_MS;
    this.injectedTokenStore = options.tokenStore;
    this.vault = options.vault;
    this.pool = options.pool;
    this.proxyHost = options.proxyHost;
    this.fs = options.fs;
    this.hostRuntime = options.hostRuntime;
    this.path = options.path;
  }

  private async tokenStoreFor(
    groups: McpConfigGroups,
    vault?: McpVault,
    assertActive?: () => Promise<void>,
    serverScopes: Readonly<Record<string, string>> = groups.serverScopes,
  ): Promise<TokenStore | undefined> {
    if (this.injectedTokenStore) return this.injectedTokenStore;
    if (!vault) return undefined;
    const { VaultTokenStore } = await import('../vaultTokenStore');
    return new VaultTokenStore(vault, serverScopes, {
      invocation: this.invocation,
      ...(assertActive ? { forceLogin: true, assertActive } : {}),
    });
  }

  /** Keep the transport bound to exactly the secret revisions that opened it. */
  private connectionSecrets(serverScopes: Readonly<Record<string, string>>, signal: AbortSignal, vault?: McpVault) {
    const secrets = new Map<string, Map<string, string>>();
    const resolveSecret = createSecretResolver({
      vault: () => vault,
      scopeOf: (serverName) => (Object.hasOwn(serverScopes, serverName) ? serverScopes[serverName] : undefined),
      onResolved(server, key, fingerprint) {
        const entries = secrets.get(server) ?? new Map<string, string>();
        if (entries.has(key) && entries.get(key) !== fingerprint) throw new Error('MCP credentials changed.');
        entries.set(key, fingerprint);
        secrets.set(server, entries);
      },
    });
    if (!vault) return { resolveSecret };
    return {
      resolveSecret,
      async beforeDispatch(server: string) {
        for (const [key, fingerprint] of secrets.get(server) ?? []) {
          const record = await vault.secrets.get(key);
          if (!record || secretFingerprint(record) !== fingerprint) throw new Error('MCP credentials changed.');
        }
        signal.throwIfAborted();
      },
    };
  }

  private async preview(prepared: PreparedMcpRepository, name: string, vault: McpVault, environmentId: string) {
    const definition = (await this.winningDefinition(prepared, name)) as { url?: unknown } | undefined;
    if (typeof definition?.url !== 'string') return;
    const { VaultTokenStore } = await import('../vaultTokenStore');
    const scopes = prepared.groups.serverScopes;
    const store = new VaultTokenStore(vault, scopes);
    const grant = await store.preview(name, definition.url);
    if (!grant) return;
    const inherited = grant.environmentId !== environmentId;
    const fallback = inherited ? undefined : await store.previewFallback(name, definition.url);
    // Confirm both the current account and the account that would take over, for this exact configuration.
    const confirmation = mcpServerRevision({ name, scope: scopes[name], definition, grant, fallback });
    const signIn = { environmentId, grant, ...(inherited ? {} : { confirmation }), ...(fallback ? { fallback } : {}) };
    return { signIn, store, url: definition.url };
  }

  async removeSignIn(
    repositoryId: string,
    repositoryRoot: string,
    sync: PoRepositorySyncView | undefined,
    serverName: string,
    confirmation: string,
    live: McpSettingsLiveSources,
  ) {
    return this.write(async () => {
      const environmentId = live.environmentId ?? 'default';
      const vault = await actionVault(this.vault?.(), environmentId);
      if (!vault || !sync?.fresh) throw new Error('Sign-in unavailable.');
      const prepared = await this.prepare(repositoryId, repositoryRoot, sync, undefined, live);
      try {
        const current = await this.preview(prepared, serverName, vault, environmentId);
        if (!current || current.signIn.confirmation !== confirmation) throw new Error('Sign-in changed.');
        await current.store.remove(serverName, current.url, current.signIn.grant, {
          fallback: current.signIn.fallback,
        });
      } finally {
        await this.cleanupPrepared(prepared);
      }
    });
  }

  private async credentials(
    prepared: PreparedMcpRepository,
    name: string,
    vault?: McpVault,
    environmentId = 'default',
  ) {
    try {
      if (this.injectedTokenStore) return { credentialPresent: !!(await this.injectedTokenStore.read(name)) };
      const current = vault && (await this.preview(prepared, name, vault, environmentId));
      return { credentialPresent: !!current, ...(current ? { signIn: current.signIn } : {}) };
    } catch (error) {
      const diagnostic = `MCP credential check failed (${failureCategory(error)}). Some credential statuses are unknown.`;
      if (!prepared.catalog.diagnostics.includes(diagnostic)) prepared.catalog.diagnostics.push(diagnostic);
      return { credentialPresent: false };
    }
  }

  private async prepare(
    repositoryId: string,
    repositoryRoot: string,
    sync: PoRepositorySyncView | undefined,
    onlyServer?: string,
    live?: McpSettingsLiveSources,
  ): Promise<PreparedMcpRepository> {
    if (!sync?.mcpProjection) {
      const readiness = sync ?? EMPTY_SYNC;
      return {
        catalog: {
          repositoryId,
          sync: { fresh: readiness.fresh, reasons: [...readiness.reasons] },
          servers: [],
          droppedServers: [],
          diagnostics: [],
        },
        configSources: [],
        sources: [],
        groups: {
          shared: { configSources: [], serverNames: [] },
          sessionLocal: { configSources: [], serverNames: [] },
          droppedServers: [],
          diagnostics: [],
          serverScopes: {},
        },
      };
    }

    const fs = this.resolveFs();
    const hostRuntime = this.resolveHostRuntime();
    const stagingDirectory = await createStagingDirectory(fs, this.path, hostRuntime?.temporaryDirectory);
    try {
      // Live, so a server added from settings shows before the next sync.
      const { allowlist: _sessionAllowlist, ...projected } = await mcpSessionConfigFromProjection(
        sync.mcpProjection,
        repositoryRoot,
        live?.userConfigPath ? { userConfigPath: live.userConfigPath } : {},
        this.path,
        fs,
      );
      // Settings lists every configured server, so the domain allowlist a session applies is left out,
      // and plugins of domains the sync did not select join before the repository layer that overrides them.
      // A synced plugin layer is read from its live copy when there is one, so an edit made here
      // shows at once instead of disabling the layer for a stale digest until the next sync.
      const known = new Set(projected.sources?.map((source) => source.sourceId));
      const synced = projected.sources ?? [];
      const liveById = new Map((live?.pluginSources ?? []).map((source) => [source.sourceId, source]));
      const configuration: McpSessionConfig = {
        ...projected,
        sources: [
          ...synced
            .filter((source) => source.owner !== 'repository')
            .map((source) => (source.owner === 'plugin' ? (liveById.get(source.sourceId) ?? source) : source)),
          ...(live?.pluginSources ?? []).filter((source) => !known.has(source.sourceId)),
          ...synced.filter((source) => source.owner === 'repository'),
        ],
        repoRoot: repositoryRoot,
        stagingDirectory,
        ...(onlyServer ? { allowlist: { servers: [onlyServer], proxy: [onlyServer] } } : {}),
        ...(live?.environment ? { environment: live.environment } : {}),
      };
      const groups = await buildMcpConfigGroups(configuration, this.path, fs);
      const sources = configSources(groups);
      const names = configuredServerNames(groups);
      const home =
        live?.homeDirectory ?? live?.environment?.HOME ?? live?.environment?.USERPROFILE ?? hostRuntime?.homeDirectory;
      // The legacy definitions cache has no environment or grant revision binding.
      const cachedByServer =
        this.vault?.() || live?.environmentId || !home
          ? undefined
          : new Map(
              (
                await readCatalogWithDiagnostics(sources, cachePathForHome(home, this.path), groups.diagnostics, fs)
              ).servers.map((server) => [server.name, server.tools]),
            );
      const servers: McpRepositoryServer[] = names.map((name) => {
        const tools = cachedByServer?.get(name) ?? [];
        const pluginOwner = sync.fresh ? livePluginOwner(groups, name, live) : undefined;
        return {
          name,
          ...(pluginOwner ? { pluginOwner } : {}),
          ...(groups.serverOrigins?.[name]?.oauthEligible ? { oauthEligible: true } : {}),
          state: 'not-connected',
          source: tools.length === 0 ? 'configured' : 'cached',
          credentialPresent: false,
          tools: tools.map((tool) => toolView(name, tool)),
        };
      });
      return {
        catalog: {
          repositoryId,
          sync: { fresh: sync.fresh, reasons: [...sync.reasons] },
          servers,
          droppedServers: [...groups.droppedServers],
          diagnostics: [...groups.diagnostics, ...(live?.diagnostics ?? [])].map((diagnostic) =>
            sanitizeDiagnostic(diagnostic, repositoryRoot, stagingDirectory, live?.homeDirectory),
          ),
        },
        configSources: sources,
        sources: configuration.sources ?? [],
        groups,
        stagingDirectory,
      };
    } catch (error) {
      await removeStagingDirectory(fs, stagingDirectory);
      throw error;
    }
  }

  /** Only a fixed writable file that owns the winning definition can be mutated. */
  private async managementFor(
    prepared: PreparedMcpRepository,
    name: string,
    repositoryRoot: string,
    live?: McpSettingsLiveSources,
  ): Promise<McpServerManagement> {
    const origin = prepared.groups.serverOrigins?.[name];
    if (!origin) return { owner: 'read-only', canEdit: false, canRemove: false };
    let source: McpServerSource;
    let owner: 'host' | 'repository' | 'plugin';
    let filePath: string | undefined;
    let sameFile = false;
    if (origin.owner === 'plugin') {
      const projected = prepared.sources.find((candidate) => candidate.sourceId === origin.sourceId);
      const pluginId = pluginIdOf(origin.sourceId ?? '');
      const pluginName = live?.plugins?.find((plugin) => plugin.sourceId === origin.sourceId)?.name ?? 'plugin';
      source = { kind: 'plugin', pluginId, pluginName };
      const fs = this.resolveFs();
      const writable = projected
        ? await pluginWritability(projected, repositoryRoot, live, this.path, fs)
        : ({ ok: false, status: 404, reason: UNKNOWN_PLUGIN } as const);
      if (!writable.ok)
        return { owner: 'read-only', source, readOnlyReason: writable.reason, canEdit: false, canRemove: false };
      owner = 'plugin';
      filePath = writable.path;
      sameFile = (await realpathOrResolve(this.path, requireConfigFiles(fs), origin.path)) === filePath;
    } else if (origin.owner === 'upstream') {
      return {
        owner: 'read-only',
        source: { kind: 'upstream' },
        readOnlyReason: 'Listed in mcp-config.yaml, which the MCP proxy reads.',
        canEdit: false,
        canRemove: false,
      };
    } else {
      owner = origin.owner === 'user' ? 'host' : 'repository';
      source = { kind: owner };
      filePath = owner === 'host' ? live?.userConfigPath : this.path.join(repositoryRoot, '.mcp.json');
      sameFile = filePath !== undefined && this.path.resolve(origin.path) === this.path.resolve(filePath);
    }
    const readOnly: McpServerManagement = { owner: 'read-only', source, canEdit: false, canRemove: false };
    if (!filePath || !sameFile) return readOnly;
    const fs = this.resolveFs();
    const read = await readJsonDocument(fs, filePath);
    const document = read?.document as { mcpServers?: Record<string, unknown> } | undefined;
    if (!document?.mcpServers || !Object.hasOwn(document.mcpServers, name)) return readOnly;
    const definition = document.mcpServers[name];
    if (typeof definition !== 'object' || definition === null || Array.isArray(definition)) return readOnly;
    const revision = mcpServerRevision(definition);
    let winning: unknown;
    for (const source of prepared.groups.sessionLocal.configSources) {
      const layer = await readJsonDocument(fs, source.path);
      const config = layer?.document as { mcpServers?: Record<string, unknown> } | undefined;
      if (config?.mcpServers && Object.hasOwn(config.mcpServers, name)) winning = config.mcpServers[name];
    }
    // A plugin's unset `${VAR}` keys are staged as Vault references, so compare like with like.
    const comparable =
      owner === 'plugin' && live?.environment ? withVaultFallback(definition, live.environment).definition : definition;
    if (
      winning === undefined ||
      mcpServerRevision(winning) !== mcpServerRevision(comparable) ||
      origin.revision !== revision
    )
      return readOnly;
    const configured = listMcpServers(document).find((server) => server.name === name);
    return {
      owner,
      source,
      canEdit: configured?.kind === 'local' || configured?.target === (definition as { url?: unknown }).url,
      canRemove: true,
      revision,
      ...(configured ? { target: configured.target, kind: configured.kind } : {}),
    };
  }

  private async cleanupPrepared(prepared: PreparedMcpRepository): Promise<void> {
    if (prepared.stagingDirectory) await removeStagingDirectory(this.resolveFs(), prepared.stagingDirectory);
  }

  async readCatalog(
    repositoryId: string,
    repositoryRoot: string,
    sync: PoRepositorySyncView | undefined,
    live?: McpSettingsLiveSources,
  ): Promise<McpRepositoryCatalog> {
    return await this.track(async () => {
      const prepared = await this.prepare(repositoryId, repositoryRoot, sync, undefined, live);
      try {
        const vault = await actionVault(this.vault?.(), live?.environmentId);
        const servers = await this.mapSettings(prepared.catalog.servers, async (server) => {
          const missingSecrets = await this.missingSecretsFor(prepared, server.name, vault);
          return {
            ...server,
            management: await this.managementFor(prepared, server.name, repositoryRoot, live),
            ...(await this.credentials(prepared!, server.name, vault, live?.environmentId)),
            ...(missingSecrets ? { missingSecrets } : {}),
          };
        });
        return {
          ...prepared.catalog,
          servers,
          targets: await writableTargets(repositoryRoot, live, this.path, this.resolveFs()),
        };
      } finally {
        await this.cleanupPrepared(prepared);
      }
    });
  }

  /** The staged definition that wins `name`, the one a connection would use. */
  private async winningDefinition(prepared: PreparedMcpRepository, name: string): Promise<unknown> {
    let winning: unknown;
    const fs = this.resolveFs();
    for (const source of [...prepared.groups.shared.configSources, ...prepared.groups.sessionLocal.configSources]) {
      const layer = await readJsonDocument(fs, source.path);
      const config = layer?.document as { mcpServers?: Record<string, unknown> } | undefined;
      if (config?.mcpServers && Object.hasOwn(config.mcpServers, name)) winning = config.mcpServers[name];
    }
    return winning;
  }

  /** Keys a server asks for that the vault cannot answer, or undefined when there is no vault to ask. */
  private async missingSecretsFor(
    prepared: PreparedMcpRepository,
    name: string,
    vault?: McpVault,
  ): Promise<string[] | undefined> {
    const scope = prepared.groups.serverScopes[name];
    if (!vault || scope === undefined) return undefined;
    return await missingSecretNames(vault, scope, await this.winningDefinition(prepared, name));
  }

  /**
   * Stores one key a configured server asks for, bound to that server's destination and kept under
   * its credential scope, so every session that loads the same server reads it. Never echoes it.
   */
  async supplySecret(
    repositoryId: string,
    repositoryRoot: string,
    sync: PoRepositorySyncView | undefined,
    request: { serverName: string; name: string; value: unknown; expectedPluginOwner?: PluginOwner },
    live?: McpSettingsLiveSources | (() => Promise<McpSettingsLiveSources>),
  ): Promise<{ server: string; name: string }> {
    return await this.write(async () => {
      const { serverName, name, value } = request;
      if (!isSecretName(name))
        throw new McpSecretSupplyError({ status: 400, message: 'That key name is not one Po can store.' });
      if (!isSecretValue(value))
        throw new McpSecretSupplyError({ status: 400, message: 'Enter the key as one line, up to 4 KB.' });
      // Resolve after earlier queued edits, not while this write is waiting for the lock.
      const sources = typeof live === 'function' ? await live() : live;
      const prepared = await this.prepare(repositoryId, repositoryRoot, sync, serverName, sources);
      try {
        checkPluginOwner(prepared.catalog, serverName, request.expectedPluginOwner);
        const vault = await actionVault(this.vault?.(), sources?.environmentId);
        if (!vault) throw new McpSecretSupplyError({ status: 503, message: VAULT_UNAVAILABLE });
        const scope = prepared.groups.serverScopes[serverName];
        const definition = await this.winningDefinition(prepared, serverName);
        if (scope === undefined || definition === undefined)
          throw new McpSecretSupplyError({ status: 404, message: 'That server is not configured in this workspace.' });
        if (!vaultRefNames(definition).includes(name))
          throw new McpSecretSupplyError({ status: 400, message: `${serverName} does not ask for ${name}.` });
        const boundTo = definitionBinding(definition);
        if (!boundTo)
          throw new McpSecretSupplyError({
            status: 400,
            message: `${serverName}'s address is only known when it connects, so Po can't keep a key for it here.`,
          });
        await storeSecret(vault, scope, { name, value, boundTo });
        return { server: serverName, name };
      } finally {
        await this.cleanupPrepared(prepared);
      }
    });
  }

  async discover(
    repositoryId: string,
    repositoryRoot: string,
    sync: PoRepositorySyncView | undefined,
    live?: McpSettingsLiveSources,
    options?: McpDiscoverOptions,
  ): Promise<McpRepositoryCatalog> {
    return await this.track(async () => {
      const environmentId = live?.environmentId ?? 'default';
      const targetServer = options?.serverName;
      const expectedPluginOwner = options?.expectedPluginOwner;
      if (expectedPluginOwner !== undefined && targetServer === undefined) {
        throw new Error('A serverName is required when expectedPluginOwner is provided.');
      }
      const release = this.reserve({
        repositoryId,
        environmentId,
        ...(targetServer !== undefined ? { serverName: targetServer } : {}),
      });
      let prepared: PreparedMcpRepository | undefined;
      const owner = new McpRuntimeOwner();
      const liveStates = new Map<string, McpServerStateChange>();
      try {
        prepared = await this.prepare(repositoryId, repositoryRoot, sync, targetServer, live);
        if (!prepared.catalog.sync.fresh) {
          throw new Error('Sync this repository before discovering MCP capabilities.');
        }
        if (targetServer !== undefined) {
          if (!prepared.groups.serverOrigins?.[targetServer]) {
            throw new Error('That MCP server is not enabled for this repository.');
          }
          checkPluginOwner(prepared.catalog, targetServer, expectedPluginOwner);
        }
        if (prepared.configSources.length === 0)
          return {
            ...prepared.catalog,
            targets: await writableTargets(repositoryRoot, live, this.path, this.resolveFs()),
          };
        const serverScopes =
          targetServer !== undefined
            ? pickServerEntry(prepared.groups.serverScopes, targetServer)
            : prepared.groups.serverScopes;
        const serverOrigins =
          targetServer !== undefined
            ? pickServerEntry(prepared.groups.serverOrigins, targetServer)
            : prepared.groups.serverOrigins;
        const signal = this.shutdown.signal;
        const { VaultTokenStore } = await import('../vaultTokenStore');
        const vault = await actionVault(this.vault?.(), live?.environmentId);
        const tokenStore =
          (await this.tokenStoreFor(prepared.groups, vault, undefined, serverScopes)) ??
          new (await import('@agimon-ai/po-mcp-proxy')).MemoryTokenStore();
        signal.throwIfAborted();
        // A browser login can outlive this request. Discovery only needs its status,
        // but must still wait for every other configured server to finish dialing.
        const pending = new Set(prepared.catalog.servers.map((server) => server.name));
        const reported = Deferred.makeUnsafe<void>();
        const report = (change: McpServerStateChange) => {
          if (targetServer !== undefined && change.serverName !== targetServer) return;
          liveStates.set(change.serverName, change);
          if (['connected', 'needs-auth', 'failed'].includes(change.state)) {
            pending.delete(change.serverName);
            if (!pending.size) Deferred.doneUnsafe(reported, Effect.void);
          }
        };
        const handle = await this.runSettings(
          Effect.promise(() =>
            owner.start({
              configSources: prepared!.configSources,
              workspaceRoot: repositoryRoot,
              executionCwd: repositoryRoot,
              path: this.path,
              host: this.proxyHost,
              hostRuntime: this.resolveHostRuntime(),
              homeDirectory: live?.homeDirectory,
              environment: live?.environment ?? {},
              // Discovery saves nothing, so it still lists servers when no vault is bound.
              sharedHttp:
                this.pool && tokenStore instanceof VaultTokenStore
                  ? tokenStore.sharing(this.pool, environmentId, serverOrigins)
                  : undefined,
              tokenStore,
              ...this.connectionSecrets(serverScopes, signal, vault),
              onAuthorizationUrl: (_url, serverName) => {
                report({ serverName, state: 'needs-auth' });
              },
              onServerStateChange: report,
            }),
          ),
        );
        if (handle) {
          await this.runSettings(
            Effect.raceFirst(
              Effect.promise(() => handle.connectionsSettled),
              Deferred.await(reported),
            ).pipe(Effect.timeoutOption(this.discoveryTimeoutMs)),
          );
        }
        signal.throwIfAborted();
        const manager = handle?.services.clientManager;
        const home =
          live?.homeDirectory ??
          live?.environment?.HOME ??
          live?.environment?.USERPROFILE ??
          this.resolveHostRuntime()?.homeDirectory;
        const cachedByServer =
          vault || live?.environmentId || !home
            ? undefined
            : new Map(
                (
                  await readCatalogWithDiagnostics(
                    prepared.configSources,
                    cachePathForHome(home, this.path),
                    prepared.catalog.diagnostics,
                    this.resolveFs(),
                  )
                ).servers.map((server) => [server.name, server.tools]),
              );
        const servers = await this.mapSettings(
          prepared.catalog.servers,
          async (server): Promise<McpRepositoryServer> => {
            const change = liveStates.get(server.name);
            const state = (change?.state ??
              manager?.getServerState(server.name) ??
              server.state) as McpRepositoryServerState;
            let tools = cachedByServer?.get(server.name) ?? [];
            let source: McpRepositoryServer['source'] = tools.length === 0 ? 'configured' : 'cached';
            let listingError: string | undefined;
            if (state === 'connected' && manager) {
              try {
                const connection = await manager.ensureConnected(server.name);
                signal.throwIfAborted();
                tools = await connection.listTools();
                source = 'live';
              } catch (error) {
                listingError = `Live tool listing failed (${failureCategory(error)}).`;
                if (source === 'cached') listingError += ' Showing cached tools.';
              }
            }
            signal.throwIfAborted();
            const missingSecrets = await this.missingSecretsFor(prepared!, server.name, vault);
            return {
              name: server.name,
              ...(server.pluginOwner ? { pluginOwner: server.pluginOwner } : {}),
              ...(server.oauthEligible ? { oauthEligible: true } : {}),
              management: await this.managementFor(prepared!, server.name, repositoryRoot, live),
              state,
              source,
              ...(await this.credentials(prepared!, server.name, vault, live?.environmentId)),
              tools: tools.map((tool) => toolView(server.name, tool)),
              ...(listingError
                ? { error: listingError }
                : change?.error
                  ? { error: 'The server reported a connection error.' }
                  : {}),
              ...(missingSecrets ? { missingSecrets } : {}),
            };
          },
        );
        return {
          ...prepared.catalog,
          servers,
          targets: await writableTargets(repositoryRoot, live, this.path, this.resolveFs()),
        };
      } finally {
        try {
          await owner.dispose();
        } finally {
          try {
            if (prepared) await this.cleanupPrepared(prepared);
          } finally {
            release();
          }
        }
      }
    });
  }

  async authorize(
    repositoryId: string,
    repositoryRoot: string,
    sync: PoRepositorySyncView | undefined,
    serverName: string,
    /**
     * The hub's redirect surface. Present, the authorization server sends the
     * browser back to the hub, which is reachable whether the operator is at
     * this machine or on a tunnel. Absent, the proxy keeps its loopback
     * listener and behaviour is unchanged.
     */
    redirect?: PoOAuthRedirect,
    live?: McpSettingsLiveSources,
    expectedPluginOwner?: PluginOwner,
    reload?: () => Promise<{ sync?: PoRepositorySyncView; live: McpSettingsLiveSources }>,
  ): Promise<McpAuthorizationFlow> {
    return await this.track(async () => {
      this.sweepFlows();
      const environmentId = live?.environmentId ?? 'default';
      const release = this.reserve({ repositoryId, environmentId, serverName });
      try {
        const prepared = await this.prepare(repositoryId, repositoryRoot, sync, serverName, live);
        const controller = new AbortController();
        let vault: McpVault | undefined;
        let tokenStore: TokenStore;
        try {
          this.shutdown.signal.throwIfAborted();
          checkPluginOwner(prepared.catalog, serverName, expectedPluginOwner);
          if (!prepared.catalog.sync.fresh) throw new Error('Sync this repository before authorizing an MCP server.');
          const origin = prepared.groups.serverOrigins?.[serverName];
          if (!origin) throw new Error('That MCP server is not enabled for this repository.');
          if (origin.owner === 'plugin' && !expectedPluginOwner) throw new McpPluginOwnerChanged();
          vault = await actionVault(this.vault?.(), environmentId);
          if (!origin.oauthEligible || (await this.missingSecretsFor(prepared, serverName, vault))?.length)
            throw new Error('OAuth is not enabled for this MCP server.');
          const revision = mcpServerRevision(await this.winningDefinition(prepared, serverName));
          const store = await this.tokenStoreFor(prepared.groups, vault, async () => {
            controller.signal.throwIfAborted();
            const latest = reload ? await reload() : { sync, live };
            if (!latest.sync?.fresh || (latest.live?.environmentId ?? 'default') !== environmentId)
              throw new Error('Server changed.');
            const current = await this.prepare(repositoryId, repositoryRoot, latest.sync, serverName, latest.live);
            try {
              checkPluginOwner(current.catalog, serverName, expectedPluginOwner);
              const winner = current.groups.serverOrigins?.[serverName];
              if (
                !winner?.oauthEligible ||
                winner.owner !== origin.owner ||
                winner.revision !== origin.revision ||
                current.groups.serverScopes[serverName] !== prepared.groups.serverScopes[serverName] ||
                mcpServerRevision(await this.winningDefinition(current, serverName)) !== revision
              )
                throw new Error('Server changed.');
            } finally {
              await this.cleanupPrepared(current);
            }
            if (!(await actionVault(this.vault?.(), environmentId))) throw new Error(VAULT_UNAVAILABLE);
            this.shutdown.signal.throwIfAborted();
            controller.signal.throwIfAborted();
          });
          if (!store) throw new Error(VAULT_UNAVAILABLE);
          tokenStore = store;
          this.shutdown.signal.throwIfAborted();
        } catch (error) {
          await this.cleanupPrepared(prepared);
          throw error;
        }
        const flow: InternalAuthorizationFlow = {
          controller,
          environmentId,
          id: crypto.randomUUID(),
          repositoryId,
          serverName,
          status: 'starting',
          expiresAt: Date.now() + this.authorizationTimeoutMs,
          stagingDirectory: prepared.stagingDirectory,
          release,
        };
        this.flows.set(flow.id, flow);
        const owner = new McpRuntimeOwner();
        const program = Effect.promise(() =>
          this.runAuthorization(
            owner,
            flow,
            prepared.configSources,
            tokenStore,
            repositoryRoot,
            redirect,
            prepared.groups.serverScopes,
            live,
            vault,
          ),
        ).pipe(
          Effect.timeoutOption(this.authorizationTimeoutMs),
          Effect.tap((outcome) =>
            Effect.sync(() => {
              if (outcome._tag === 'None' && !isTerminal(flow.status)) {
                flow.status = 'expired';
                controller.abort();
                flow.error = 'Authorization timed out.';
              }
            }),
          ),
        );
        flow.finished = this.observeAuthorization(flow, owner, program);
        return publicFlow(flow);
      } catch (error) {
        release();
        throw error;
      }
    });
  }

  /**
   * Adds one validated server to a config file, refusing rather than replacing an existing name.
   *
   * Secrets are written to the vault before the config, so the config never references a secret
   * that was not stored, and a config write that fails undoes them.
   */
  async addServer(
    filePath: string,
    fileLabel: string,
    addition: McpServerAddition,
    secrets?: { environmentId?: string; scope: string; writes: readonly McpSecretWrite[] },
  ): Promise<McpServerConfigResult<undefined>> {
    return await this.write(async (): Promise<McpServerConfigResult<undefined>> => {
      const fs = this.resolveFs();
      const read = await readJsonDocument(fs, filePath);
      if (read === null)
        return { ok: false, status: 409, error: `${fileLabel} isn't valid JSON, so Po left it alone.` };
      const next = addMcpServer(read.document, addition, fileLabel);
      if (!next.ok) return next;
      let rollback: ((cause?: unknown) => Promise<void>) | undefined;
      if (secrets && secrets.writes.length > 0) {
        const vault = await actionVault(this.vault?.(), secrets.environmentId);
        if (!vault) throw new Error(VAULT_UNAVAILABLE);
        rollback = await writeSecrets(vault, secrets.scope, secrets.writes);
      }
      try {
        await writeJsonAtomically(fs, this.path, filePath, next.value, this.existingFileMode(filePath));
      } catch (error) {
        await rollback?.(error);
        throw error;
      }
      return { ok: true, value: undefined };
    });
  }

  /** Rechecks ownership inside the same write queue as add, without touching any runtime or vault. */
  async mutateServer(
    filePath: string,
    fileLabel: string,
    name: string,
    revision: string,
    expected: McpExpectedOwner,
    repository?: { id: string; root: string; sync?: PoRepositorySyncView; live?: McpSettingsLiveSources },
    addition?: McpServerAddition,
    preserveArgs = false,
  ): Promise<McpServerConfigResult<'present' | 'none' | 'possible'>> {
    return await this.write(async (): Promise<McpServerConfigResult<'present' | 'none' | 'possible'>> => {
      // A plugin file is only ever checked against the repository whose live plugins name it.
      if (typeof expected !== 'string' && !repository)
        return {
          ok: false,
          status: 409,
          error: 'That server is no longer owned by this saved configuration. Refresh settings.',
        };
      let shadowed: 'present' | 'none' | 'possible' = repository ? 'none' : 'possible';
      if (repository) {
        const prepared = await this.prepare(
          repository.id,
          repository.root,
          repository.sync,
          undefined,
          repository.live,
        );
        try {
          const management = await this.managementFor(prepared, name, repository.root, repository.live);
          const owned =
            typeof expected === 'string'
              ? management.owner === expected
              : management.owner === 'plugin' &&
                management.source?.kind === 'plugin' &&
                management.source.pluginId === expected.pluginId;
          if (!management.canRemove || !owned || management.revision !== revision)
            return {
              ok: false,
              status: 409,
              error: 'That server is no longer owned by this saved configuration. Refresh settings.',
            };
          let definitions = 0;
          const fs = this.resolveFs();
          for (const source of prepared.groups.sessionLocal.configSources) {
            const layer = await readJsonDocument(fs, source.path);
            const config = layer?.document as { mcpServers?: Record<string, unknown> } | undefined;
            if (config?.mcpServers && Object.hasOwn(config.mcpServers, name)) definitions++;
          }
          shadowed = definitions > 1 ? 'present' : 'none';
        } finally {
          await this.cleanupPrepared(prepared);
        }
      }
      const fs = this.resolveFs();
      const read = await readJsonDocument(fs, filePath);
      if (read === null)
        return { ok: false, status: 409, error: `${fileLabel} isn't valid JSON, so Po left it alone.` };
      const next = mutateMcpServer(read.document, name, revision, addition, preserveArgs);
      if (!next.ok) return next;
      await writeJsonAtomically(fs, this.path, filePath, next.value, this.existingFileMode(filePath));
      return { ok: true, value: addition ? 'none' : shadowed };
    });
  }

  /** The servers one config file names; an unreadable file reads as a refusal, not as empty. */
  async listServers(filePath: string, fileLabel: string): Promise<McpServerConfigResult<McpConfiguredServer[]>> {
    const read = await readJsonDocument(this.resolveFs(), filePath);
    if (read === null) return { ok: false, status: 409, error: `${fileLabel} isn't valid JSON.` };
    return { ok: true, value: listManagedMcpServers(read.document) };
  }

  getAuthorization(flowId: string, repositoryId: string): McpAuthorizationFlow | undefined {
    this.sweepFlows();
    const flow = this.flows.get(flowId);
    return flow?.repositoryId === repositoryId ? publicFlow(flow) : undefined;
  }

  async cancelAuthorization(flowId: string, repositoryId: string): Promise<McpAuthorizationFlow | undefined> {
    const flow = this.flows.get(flowId);
    if (!flow || flow.repositoryId !== repositoryId) return undefined;
    if (!isTerminal(flow.status)) {
      flow.status = 'cancelled';
      flow.controller.abort();
    }
    await flow.finished;
    if (flow.cleanupError) throw flow.cleanupError;
    return publicFlow(flow);
  }

  private async observeAuthorization(
    flow: InternalAuthorizationFlow,
    owner: McpRuntimeOwner,
    program: Effect.Effect<unknown>,
  ): Promise<void> {
    try {
      await this.runSettings(program, flow.controller.signal);
    } catch (error) {
      if (!isTerminal(flow.status)) {
        flow.status = 'cancelled';
        flow.error = `MCP authorization interrupted (${failureCategory(error)}).`;
      }
    } finally {
      // A retired host can reject the invocation before its fiber even starts.
      await this.finishFlow(flow, owner);
    }
  }

  private async runAuthorization(
    owner: McpRuntimeOwner,
    flow: InternalAuthorizationFlow,
    sources: McpConfigSource[],
    tokenStore: TokenStore,
    repositoryRoot: string,
    redirect?: PoOAuthRedirect,
    serverScopes: Readonly<Record<string, string>> = {},
    live?: McpSettingsLiveSources,
    vault?: McpVault,
  ): Promise<void> {
    let handleStarted = false;
    try {
      const handle = await owner.start({
        configSources: sources,
        workspaceRoot: repositoryRoot,
        executionCwd: repositoryRoot,
        path: this.path,
        host: this.proxyHost,
        hostRuntime: this.resolveHostRuntime(),
        homeDirectory: live?.homeDirectory,
        environment: live?.environment ?? {},
        tokenStore,
        ...this.connectionSecrets(serverScopes, flow.controller.signal, vault),
        ...(redirect ? { callbackServer: hubCallbackSink(redirect) } : {}),
        onAuthorizationUrl: (url, serverName) => {
          if (serverName !== flow.serverName || isTerminal(flow.status)) return;
          const safeUrl = safeAuthorizationUrl(url);
          if (!safeUrl) {
            flow.status = 'failed';
            flow.error = 'The server returned an invalid authorization URL.';
            flow.controller.abort();
            return;
          }
          flow.authorizationUrl = safeUrl;
          flow.status = 'waiting';
        },
        onServerStateChange: (change) => this.applyAuthorizationState(flow, change),
      });
      // A resolved start without a live handle has no reconnect step. Preserve any terminal callback state.
      if (!handle || isTerminal(flow.status)) return;
      handleStarted = true;
      const manager = handle.services.clientManager;
      await manager.disconnectServer(flow.serverName);
      if (isTerminal(flow.status)) return;
      await manager.ensureConnected(flow.serverName);
      if (!isTerminal(flow.status)) flow.status = 'completed';
    } catch (error) {
      if (!isTerminal(flow.status)) {
        flow.status = 'failed';
        // Provider messages can contain credentials. Only expose known failure categories.
        flow.error =
          error instanceof Error && error.name === 'TimeoutError'
            ? 'Authorization timed out.'
            : handleStarted
              ? 'Could not reconnect to the MCP server for authorization.'
              : 'Could not start the MCP authorization runtime.';
      }
    } finally {
      if (!isTerminal(flow.status)) flow.status = 'completed';
    }
  }

  private applyAuthorizationState(flow: InternalAuthorizationFlow, change: McpServerStateChange): void {
    if (change.serverName !== flow.serverName || isTerminal(flow.status)) return;
    if (change.state === 'connected') flow.status = 'completed';
    else if (change.state === 'needs-auth' && flow.status === 'starting') flow.status = 'waiting';
    else if (change.state === 'failed') {
      flow.status = 'failed';
      flow.error = 'Po could not verify the MCP connection. Check the server settings and try again.';
    }
    if (isTerminal(flow.status)) flow.controller.abort();
  }

  private async finishFlow(flow: InternalAuthorizationFlow, owner: McpRuntimeOwner): Promise<void> {
    flow.controller.abort();
    try {
      try {
        await owner.dispose();
      } finally {
        if (flow.stagingDirectory) await removeStagingDirectory(this.resolveFs(), flow.stagingDirectory);
      }
    } catch (error) {
      flow.cleanupError = new Error('MCP authorization cleanup failed.', { cause: error });
    } finally {
      flow.release();
      flow.retainedUntil = Date.now() + TERMINAL_FLOW_RETENTION_MS;
    }
  }

  private sweepFlows(): void {
    const now = Date.now();
    for (const [id, flow] of this.flows) {
      if (flow.retainedUntil !== undefined && flow.retainedUntil <= now) this.flows.delete(id);
    }
  }

  async dispose(): Promise<void> {
    this.shutdown.abort();
    const flows = [...this.flows.values()];
    for (const flow of flows) {
      if (!isTerminal(flow.status)) flow.status = 'cancelled';
      flow.controller.abort();
    }
    await Promise.allSettled([...this.pending, ...flows.map((flow) => flow.finished)]);
    this.flows.clear();
    const errors = flows.flatMap((flow) => (flow.cleanupError ? [flow.cleanupError] : []));
    if (errors.length) throw new AggregateError(errors, 'MCP authorization cleanup failed.');
  }
}
