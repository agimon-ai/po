/**
 * Proxy Container
 *
 * DESIGN PATTERNS:
 * - Composition root pattern for wiring proxy services
 * - Factory-based service construction
 * - Single place for runtime service initialization
 *
 * CODING STANDARDS:
 * - Keep service wiring centralized here
 * - Prefer lazy initialization for cache-heavy services
 * - Return a dispose function for owned resources
 *
 * AVOID:
 * - Instantiating proxy services directly in transport or CLI layers
 * - Spreading construction logic across commands
 */

import type { ClientCapabilities } from '@modelcontextprotocol/client';

import packageJson from '../../package.json' with { type: 'json' };
import { acquireSharedCallbackServer, releaseSharedCallbackServer } from '../auth';
import { type ProxyHostService, requireProxyHost } from '../host';
import {
  type ConfigFetcherOptions,
  ConfigFetcherService,
  type ConfigSource,
  DefinitionsCacheService,
  type McpClientManagerAuthOptions,
  McpClientManagerService,
  type OutputGuardOptions,
  OutputGuardService,
  PrefetchService,
  type PrefetchServiceConfig,
  RuntimeStateService,
  resolveOutputGuardOptions,
  SkillService,
  StopServerService,
} from '../services';
import { createProxyLogger, type LoggerLike } from '../services/logger';
import type { OutputSchemaValidationOptions } from '../services/OutputSchemaCompatibilityClient';
import { DescribeToolsTool, SearchListToolsTool, UseToolTool } from '../tools';
import { HttpTransportHandler, StdioHttpTransportHandler, StdioTransportHandler } from '../transports';
import type { DefinitionsCacheFile, ProxyMode, RemoteMcpConfiguration, TransportConfig } from '../types';
import { generateServerId, resolveWorkspaceRoot, toConfigPaths, toConfigSources } from '../utils';

/**
 * Configuration options for creating an MCP proxy container.
 */
export interface ServerOptions {
  /** One config file, or an ordered list of layers where later entries override earlier ones. */
  configFilePath?: string | string[];
  /**
   * Ordered typed configuration layers. A non-empty list takes precedence over
   * `configFilePath`; omitted formats use the backward-compatible Claude schema.
   */
  configSources?: ConfigSource[];
  /**
   * When to hand control back to the caller.
   *
   * `blocking` (default) connects every configured server before returning, and
   * throws when all of them fail. `background` returns as soon as the container is
   * built and connects downstream servers on a detached promise that never rejects,
   * so an unreachable server cannot delay or fail startup. Hosts that register tools
   * from the definitions cache can use `lazy` to connect only when invoked, or
   * use `lazy-remote` to start stdio only. With `background`, follow
   * `clientManager.onServerStateChange` to fold live servers in as they land.
   */
  startupMode?: 'blocking' | 'background' | 'lazy' | 'lazy-remote';
  /** Positive integer limit for concurrent background connections. Defaults to all servers. */
  backgroundConcurrency?: number;
  /** Repository root for PROJECT_PATH, configuration, cache and process leases. */
  workspaceRoot?: string;
  /** Exact execution directory for downstream children and relative skill paths, including repository subdirectories. */
  executionCwd?: string;
  /** The complete admitted environment for an embedded container. */
  environment?: Readonly<Record<string, string | undefined>>;
  /**
   * Authentication collaborators for URL-based downstream servers.
   *
   * A host with a UI supplies `onAuthorizationUrl` so an OAuth prompt reaches the user
   * instead of the log, and its own `TokenStore` when it can persist credentials more
   * securely than the default owner-only file store.
   */
  auth?: McpClientManagerAuthOptions;
  /** Opt-in advisory output validation. Input and other protocol validation remain strict. */
  outputSchemaValidation?: OutputSchemaValidationOptions;
  /** Capabilities advertised to downstream servers. Omitted by default. */
  clientCapabilities?: ClientCapabilities;
  noCache?: boolean;
  skills?: { paths: string[] };
  serverId?: string;
  definitionsCachePath?: string;
  clearDefinitionsCache?: boolean;
  proxyMode?: ProxyMode;
  onServerIdResolved?: (serverId: string) => Promise<void> | void;
  /** Injected filesystem/path host service. */
  host?: ProxyHostService;
}

/**
 * Shared services and tools for multi-session HTTP transport.
 */
export interface SharedServices {
  clientManager: McpClientManagerService;
  definitionsCacheService: DefinitionsCacheService;
  skillService?: SkillService;
  logger: LoggerLike;
  describeTools: DescribeToolsTool;
  useTool: UseToolTool;
  searchListTools: SearchListToolsTool;
  serverId: string;
  proxyMode: ProxyMode;
  /**
   * Resolves once the initial connection pass has settled.
   *
   * Already resolved in `blocking` startup mode. In `background` mode it lets a host
   * show readiness, or time out, without having to reconcile
   * `onServerStateChange` events against the configured server list itself. It never
   * rejects: individual server failures are reported on the state stream.
   */
  connectionsSettled: Promise<void>;
  dispose: () => Promise<void>;
}

export interface ProxyContainer {
  createConfigFetcherService(options: ConfigFetcherOptions): ConfigFetcherService;
  createClientManagerService(
    outputGuardOptions?: OutputGuardOptions,
    authOptions?: McpClientManagerAuthOptions,
    outputSchemaValidation?: OutputSchemaValidationOptions,
    clientCapabilities?: ClientCapabilities,
  ): Promise<McpClientManagerService>;
  createRuntimeStateService(runtimeDir?: string): RuntimeStateService;
  createStopServerService(runtimeStateService?: RuntimeStateService): StopServerService;
  createSkillService(cwd: string, skillPaths: string[], options?: { onCacheInvalidated?: () => void }): SkillService;
  createDefinitionsCacheService(
    clientManager: McpClientManagerService,
    skillService?: SkillService,
    options?: { cacheData?: DefinitionsCacheFile },
  ): DefinitionsCacheService;
  createPrefetchService(config: PrefetchServiceConfig): PrefetchService;
  createDescribeToolsTool(
    clientManager: McpClientManagerService,
    skillService?: SkillService,
    serverId?: string,
    definitionsCacheService?: DefinitionsCacheService,
  ): DescribeToolsTool;
  createUseToolTool(
    clientManager: McpClientManagerService,
    skillService?: SkillService,
    serverId?: string,
    definitionsCacheService?: DefinitionsCacheService,
  ): UseToolTool;
  createSearchListToolsTool(
    clientManager: McpClientManagerService,
    definitionsCacheService: DefinitionsCacheService,
  ): SearchListToolsTool;
  createStdioTransportHandler(
    createServer: () => Promise<import('@modelcontextprotocol/server').Server>,
  ): Promise<StdioTransportHandler>;
  createHttpTransportHandler(
    createServer: () => Promise<import('@modelcontextprotocol/server').Server>,
    config: TransportConfig,
    adminOptions?: HttpTransportAdminOptions,
  ): HttpTransportHandler;
  createStdioHttpTransportHandler(endpoint: URL): StdioHttpTransportHandler;
}

export function createProxyIoCContainer(
  logger: LoggerLike = console,
  workspaceRoot?: string,
  env?: Record<string, string | undefined>,
  executionCwd?: string,
  host?: ProxyHostService,
): ProxyContainer {
  return {
    createConfigFetcherService: (options: ConfigFetcherOptions) =>
      new ConfigFetcherService({ ...options, host: options.host ?? host }, logger),
    createClientManagerService: async (
      outputGuardOptions?: OutputGuardOptions,
      authOptions?: McpClientManagerAuthOptions,
      outputSchemaValidation?: OutputSchemaValidationOptions,
      clientCapabilities?: ClientCapabilities,
    ) =>
      workspaceRoot || env || executionCwd
        ? new McpClientManagerService(
            logger,
            await resolveWorkspaceRoot(workspaceRoot ?? executionCwd, host),
            new OutputGuardService({ ...outputGuardOptions, host: outputGuardOptions?.host ?? host }),
            authOptions,
            workspaceRoot ? await resolveWorkspaceRoot(workspaceRoot, host) : undefined,
            env,
            executionCwd,
            outputSchemaValidation,
            clientCapabilities,
            host,
          )
        : new McpClientManagerService(
            logger,
            await resolveWorkspaceRoot(undefined, host),
            new OutputGuardService({ ...outputGuardOptions, host: outputGuardOptions?.host ?? host }),
            authOptions,
            undefined,
            undefined,
            undefined,
            outputSchemaValidation,
            clientCapabilities,
            host,
          ),
    createRuntimeStateService: (runtimeDir?: string) => new RuntimeStateService(runtimeDir, logger, host),
    createStopServerService: (runtimeStateService?: RuntimeStateService) =>
      new StopServerService(runtimeStateService ?? new RuntimeStateService(undefined, logger, host), logger),
    createSkillService: (cwd: string, skillPaths: string[], options?: { onCacheInvalidated?: () => void }) =>
      new SkillService(cwd, skillPaths, { ...options, host }, logger),
    createDefinitionsCacheService: (
      clientManager: McpClientManagerService,
      skillService?: SkillService,
      options?: { cacheData?: DefinitionsCacheFile },
    ) => new DefinitionsCacheService(clientManager, skillService, options, logger),
    createPrefetchService: (config: PrefetchServiceConfig) =>
      new PrefetchService({ ...config, host: config.host ?? host }),
    createDescribeToolsTool: (
      clientManager: McpClientManagerService,
      skillService?: SkillService,
      serverId?: string,
      definitionsCacheService?: DefinitionsCacheService,
    ) => new DescribeToolsTool(clientManager, skillService, serverId, definitionsCacheService, logger),
    createUseToolTool: (
      clientManager: McpClientManagerService,
      skillService?: SkillService,
      serverId?: string,
      definitionsCacheService?: DefinitionsCacheService,
    ) => new UseToolTool(clientManager, skillService, serverId, definitionsCacheService),
    createSearchListToolsTool: (
      clientManager: McpClientManagerService,
      definitionsCacheService: DefinitionsCacheService,
    ) => new SearchListToolsTool(clientManager, definitionsCacheService),
    createStdioTransportHandler: async (createServer: () => Promise<import('@modelcontextprotocol/server').Server>) => {
      const server = await createServer();
      return new StdioTransportHandler(server, logger, host);
    },
    createHttpTransportHandler: (
      createServer: () => Promise<import('@modelcontextprotocol/server').Server>,
      config: TransportConfig,
      adminOptions?: HttpTransportAdminOptions,
    ) => new HttpTransportHandler(createServer, config, adminOptions, logger, host),
    createStdioHttpTransportHandler: (endpoint: URL) => new StdioHttpTransportHandler({ endpoint, host }, logger),
  };
}

export interface HttpTransportAdminOptions {
  serverId: string;
  shutdownToken: string;
  onShutdownRequested: () => Promise<void>;
}

/**
 * Create the shared proxy container for a session or server startup.
 *
 * This is the composition root for the package: it owns service wiring,
 * cache warmup, and cleanup for all proxy-specific resources.
 */
/**
 * Load and merge the ordered configuration layers for a proxy container.
 * @param container - IoC container used to build the fetcher
 * @param configSources - Ordered typed config layers; later entries override earlier ones
 * @param noCache - Bypass the in-memory config cache
 * @returns The merged configuration
 */
async function loadProxyConfiguration(
  container: ProxyContainer,
  configSources: ConfigSource[],
  noCache: boolean,
  env?: Record<string, string | undefined>,
): Promise<RemoteMcpConfiguration> {
  try {
    const configFetcher = container.createConfigFetcherService({
      configSources,
      useCache: !noCache,
      env,
    });
    return await configFetcher.fetchConfiguration(noCache);
  } catch (error) {
    const configFilePaths = configSources.map((source) => source.path);
    throw new Error(
      `Failed to load MCP configuration from '${configFilePaths.join(', ')}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Connect every configured downstream server, tolerating individual failures.
 * @param clientManager - Manager that owns the connections
 * @param mcpServers - Server configurations to connect
 * @param logger - Logger for per-server progress
 * @returns The servers that failed, with their errors
 */
async function connectConfiguredServers(
  clientManager: McpClientManagerService,
  mcpServers: RemoteMcpConfiguration['mcpServers'],
  logger: LoggerLike,
  concurrency = Infinity,
  isDisposed?: () => boolean,
): Promise<Array<{ serverName: string; error: Error }>> {
  const failedConnections: Array<{ serverName: string; error: Error }> = [];

  const servers = Object.entries(mcpServers);
  let next = 0;
  const worker = async () => {
    while (next < servers.length && !isDisposed?.()) {
      const [serverName, serverConfig] = servers[next++];
      try {
        await clientManager.connectToServer(serverName, serverConfig);
        logger.info(`Connected to MCP server: ${serverName}`);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        failedConnections.push({ serverName, error: err });
        logger.warn(`Failed to connect to ${serverName}`, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, servers.length) }, worker));

  return failedConnections;
}

export async function createProxyContainer(options?: ServerOptions): Promise<SharedServices> {
  const concurrency = options?.backgroundConcurrency;
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
    throw new Error('backgroundConcurrency must be a positive integer');
  }
  const host = requireProxyHost(options?.host);
  const workspaceRoot = options?.workspaceRoot;
  const executionCwd = options?.executionCwd;
  if (executionCwd !== undefined && !host.path.isAbsolute(executionCwd)) {
    throw new Error('executionCwd must be an absolute directory');
  }
  const env = options?.environment ? { ...options.environment } : undefined;
  const resolvedWorkspaceRoot = await resolveWorkspaceRoot(workspaceRoot ?? executionCwd, host);
  const telemetry = await createProxyLogger({
    workspaceRoot: resolvedWorkspaceRoot,
    serviceName: '@agimon-ai/mcp-proxy',
    env,
  });
  const logger = telemetry;
  const container = createProxyIoCContainer(
    logger,
    workspaceRoot ? resolvedWorkspaceRoot : undefined,
    env,
    executionCwd,
    host,
  );

  const cleanup: Array<() => void | Promise<void>> = [];
  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      const results = await Promise.allSettled(cleanup.map((release) => Promise.resolve().then(release)));
      try {
        await telemetry.shutdown();
      } catch (reason) {
        results.push({ status: 'rejected', reason });
      }
      const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      if (errors.length) throw new AggregateError(errors, 'MCP proxy disposal failed');
    })();
    return disposePromise;
  };

  try {
    let configSkills: { paths: string[] } | undefined;
    let configId: string | undefined;
    let configHash: string | undefined;
    let effectiveDefinitionsCachePath: string | undefined;
    let shouldStartFromCache = false;
    let inspectedCacheData: DefinitionsCacheFile | undefined;

    const startupMode = options?.startupMode ?? 'blocking';
    // Resolves once the background connection pass has settled; stays undefined in
    // blocking mode, where connections are already complete by the time it matters.
    let connectionsSettled: Promise<void> | undefined;

    const legacyConfigFilePaths = toConfigPaths(options?.configFilePath);
    const configSources = (
      options?.configSources?.length ? options.configSources : toConfigSources(legacyConfigFilePaths)
    ).map((source) =>
      workspaceRoot ? { ...source, path: host.path.resolve(resolvedWorkspaceRoot, source.path) } : source,
    );
    const configFilePaths = configSources.map((source) => source.path);

    // Configuration is loaded before the client manager exists so that
    // config-declared output caps are in force for every downstream connection.
    // Kept `const` so the narrowing survives into the connection callbacks below.
    const config =
      configSources.length > 0
        ? await loadProxyConfiguration(container, configSources, options?.noCache === true, env)
        : undefined;

    const clientManager = await container.createClientManagerService(
      resolveOutputGuardOptions(config?.proxy?.outputGuard, host),
      options?.auth,
      options?.outputSchemaValidation,
      options?.clientCapabilities,
    );
    cleanup.push(() => clientManager.dispose());

    if (config) {
      configSkills = config.skills;
      configId = config.id;
      configHash = DefinitionsCacheService.generateConfigHash(config, host);
      effectiveDefinitionsCachePath =
        options?.definitionsCachePath ??
        (env === undefined ? DefinitionsCacheService.getDefaultCachePath(configFilePaths, host) : undefined);
      clientManager.registerServerConfigs(config.mcpServers);

      if (options?.clearDefinitionsCache && effectiveDefinitionsCachePath) {
        await DefinitionsCacheService.clearFile(effectiveDefinitionsCachePath, host);
        logger.debug(`[definitions-cache] Cleared ${effectiveDefinitionsCachePath}`);
      }

      if (effectiveDefinitionsCachePath) {
        const inspection = await DefinitionsCacheService.inspectFile(
          effectiveDefinitionsCachePath,
          {
            configHash,
            oneMcpVersion: packageJson.version,
          },
          host,
        );
        if (inspection.state === 'usable') {
          inspectedCacheData = inspection.cache;
          shouldStartFromCache = true;
          logger.debug('[definitions-cache] Cache is usable', {
            'definitions_cache.state': inspection.state,
            'definitions_cache.path': inspection.cachePath,
            'definitions_cache.server_count': Object.keys(inspection.cache.servers).length,
          });
        } else if (inspection.state === 'absent') {
          logger.debug('[definitions-cache] Cache is absent; using live discovery', {
            'definitions_cache.state': inspection.state,
            'definitions_cache.path': inspection.cachePath,
          });
        } else {
          logger.warn('[definitions-cache] Cache is invalid; using live discovery', {
            'definitions_cache.state': inspection.state,
            'definitions_cache.path': inspection.cachePath,
            'definitions_cache.reason': inspection.reason,
            'definitions_cache.error': inspection.error,
          });
        }
      }

      if (shouldStartFromCache) {
        logger.debug(`[definitions-cache] Using cached definitions from ${effectiveDefinitionsCachePath}`);
      }

      // A definitions cache accelerates discovery; it is not evidence that any
      // downstream is connected in this process. Background hosts need the live
      // pass even on a cache hit so their state stream reports the truth.
      if (startupMode === 'background' || startupMode === 'lazy-remote') {
        // Detached on purpose: startup must not wait on, or be failed by, a slow or
        // unreachable downstream server. Progress is observable through
        // clientManager.onServerStateChange instead.
        connectionsSettled = connectConfiguredServers(
          clientManager,
          startupMode === 'lazy-remote'
            ? Object.fromEntries(Object.entries(config.mcpServers).filter(([, server]) => server.transport === 'stdio'))
            : config.mcpServers,
          logger,
          concurrency,
          () => disposed,
        ).then(
          (failedConnections) => {
            if (failedConnections.length > 0) {
              logger.warn(`MCP server connections failed: ${failedConnections.map((f) => f.serverName).join(', ')}`);
            }
          },
          (error) => {
            logger.warn(
              `[mcp-proxy] Background connection pass failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        );
      } else if (startupMode !== 'lazy' && !shouldStartFromCache) {
        const serverCount = Object.keys(config.mcpServers).length;
        const failedConnections = await connectConfiguredServers(clientManager, config.mcpServers, logger);

        if (failedConnections.length > 0 && failedConnections.length < serverCount) {
          logger.warn(
            `Warning: Some MCP server connections failed: ${failedConnections.map((f) => f.serverName).join(', ')}`,
          );
        }

        if (failedConnections.length > 0 && failedConnections.length === serverCount) {
          throw new Error(
            `All MCP server connections failed: ${failedConnections
              .map((f) => `${f.serverName}: ${f.error.message}`)
              .join(', ')}`,
          );
        }
      }
    }

    const serverId = options?.serverId || configId || generateServerId();
    logger.info(`[mcp-proxy] Server ID: ${serverId}`);

    const skillsConfig = options?.skills || configSkills;
    const skillPaths = skillsConfig?.paths ?? [];

    const toolsRef: { describeTools: DescribeToolsTool | null } = { describeTools: null };

    const skillService =
      skillPaths.length > 0
        ? container.createSkillService(
            executionCwd ?? (workspaceRoot ? resolvedWorkspaceRoot : host.process.cwd()),
            skillPaths,
            {
              onCacheInvalidated: () => {
                toolsRef.describeTools?.clearAutoDetectedSkillsCache();
              },
            },
          )
        : undefined;

    const definitionsCacheService = container.createDefinitionsCacheService(
      clientManager,
      skillService,
      inspectedCacheData ? { cacheData: inspectedCacheData } : undefined,
    );
    if (inspectedCacheData) {
      definitionsCacheService.logCapabilitySummary(inspectedCacheData, 'cache');
    }

    const proxyMode = options?.proxyMode || 'meta';

    const describeTools = container.createDescribeToolsTool(
      clientManager,
      skillService,
      serverId,
      definitionsCacheService,
    );
    const useTool = container.createUseToolTool(clientManager, skillService, serverId, definitionsCacheService);
    const searchListTools = container.createSearchListToolsTool(clientManager, definitionsCacheService);

    toolsRef.describeTools = describeTools;

    if (skillService) {
      cleanup.push(() => skillService.dispose());
      skillService.startWatching().catch((error) => {
        logger.warn(
          `[skill-watcher] File watcher failed (non-critical): ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      });
    }

    if (
      startupMode !== 'lazy' &&
      startupMode !== 'lazy-remote' &&
      !shouldStartFromCache &&
      effectiveDefinitionsCachePath &&
      configFilePaths.length > 0
    ) {
      // In background mode the servers are still connecting, so the cache must be
      // collected only once they settle. Otherwise the first run would persist an
      // empty catalog and the next start would be just as slow.
      void (connectionsSettled ?? Promise.resolve())
        .then(() =>
          disposed
            ? undefined
            : definitionsCacheService.collectForCache({
                // Cache provenance records the primary layer; the cache filename already
                // carries a digest of the full ordered list.
                configPath: configFilePaths[0],
                configHash,
                serverNames: Object.keys(config?.mcpServers ?? {}),
                oneMcpVersion: packageJson.version,
                serverId,
              }),
        )
        .then((definitionsCache) =>
          disposed || definitionsCache === undefined
            ? undefined
            : DefinitionsCacheService.writeToFile(effectiveDefinitionsCachePath!, definitionsCache, host),
        )
        .then(() => {
          logger.debug(`[definitions-cache] Wrote ${effectiveDefinitionsCachePath}`);
        })
        .catch((error) => {
          logger.warn(
            `[definitions-cache] Failed to persist ${effectiveDefinitionsCachePath}: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
        });
    }

    acquireSharedCallbackServer(host);
    cleanup.push(() => releaseSharedCallbackServer());

    return {
      clientManager,
      definitionsCacheService,
      skillService,
      logger,
      describeTools,
      useTool,
      searchListTools,
      serverId,
      proxyMode,
      connectionsSettled: connectionsSettled ?? Promise.resolve(),
      dispose,
    };
  } catch (error) {
    try {
      await dispose();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'MCP proxy startup and cleanup failed');
    }
    throw error;
  }
}

/**
 * Create a sessionless stdio transport handler from the shared server factory.
 */
export async function createStdioTransportHandler(
  createServer: () => Promise<import('@modelcontextprotocol/server').Server>,
  host?: ProxyHostService,
): Promise<StdioTransportHandler> {
  const server = await createServer();
  return createProxyIoCContainer(undefined, undefined, undefined, undefined, host).createStdioTransportHandler(() =>
    Promise.resolve(server),
  );
}

/**
 * Create an HTTP transport handler from shared services.
 */
export function createHttpTransportHandler(
  createServer: () => Promise<import('@modelcontextprotocol/server').Server>,
  config: TransportConfig,
  adminOptions?: HttpTransportAdminOptions,
): HttpTransportHandler {
  return createProxyIoCContainer().createHttpTransportHandler(createServer, config, adminOptions);
}

/**
 * Create a stdio-http transport handler from an endpoint URL.
 */
export function createStdioHttpTransportHandler(endpoint: URL, host?: ProxyHostService): StdioHttpTransportHandler {
  return createProxyIoCContainer(undefined, undefined, undefined, undefined, host).createStdioHttpTransportHandler(
    endpoint,
  );
}

/**
 * Backward-compatible alias for the shared-service composition root.
 */
export async function initializeSharedServices(options?: ServerOptions): Promise<SharedServices> {
  return createProxyContainer(options);
}
