/**
 * MCP Serve Command
 *
 * DESIGN PATTERNS:
 * - Command pattern with Commander for CLI argument parsing
 * - Transport abstraction pattern for flexible deployment (stdio, HTTP, SSE)
 * - Factory pattern for creating transport handlers
 * - Graceful shutdown pattern with signal handling
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Implement proper error handling with try-catch blocks
 * - Handle process signals for graceful shutdown
 * - Provide clear CLI options and help messages
 *
 * AVOID:
 * - Hardcoded configuration values (use CLI options or environment variables)
 * - Missing error handling for transport startup
 * - Not cleaning up resources on shutdown
 */

import { RegistryClientError } from '@agimon-ai/po-registry-client';
import { Command } from 'commander';
import * as Effect from 'effect/Effect';

import {
  createServer,
  createSessionServer,
  generateServerId,
  type HttpTransportAdminOptions,
  HttpTransportHandler,
  initializeSharedServices,
  type ProxyMode,
  type RuntimeLifecycle,
  type RuntimeStateRecord,
  RuntimeStateService,
  type ServerOptions,
  StdioHttpTransportHandler,
  StdioTransportHandler,
  StopServerService,
  TRANSPORT_MODE,
  type TransportConfig,
  type TransportHandler,
} from '..';
import { createProxyIoCContainer } from '../container';
import { type ProxyHostService, requireProxyHost } from '../host';
import {
  acquireRuntime,
  httpKey,
  resource,
  coordinate,
  registerProcess,
  bridgeKey,
  hasBridges,
  type ProcessLease,
} from '../services/registry';
import { collectConfigPath, toConfigPaths, toConfigSources } from '../utils';
import { parseYaml } from '../utils/parseYaml';
import {
  DEFAULT_HTTP_RUNTIME_TIMEOUT_MS,
  findHealthyExistingRuntime,
  prestartHttpRuntime,
  resolveWorkspaceRoot,
  writePrestartHttpResult,
} from './http-runtime';

const CONFIG_FILE_NAMES = ['mcp-config.yaml', 'mcp-config.yml', 'mcp-config.json'] as const;
const MCP_ENDPOINT_PATH = '/mcp';
const DEFAULT_HOST = 'localhost';
const TRANSPORT_TYPE_STDIO = 'stdio';
const TRANSPORT_TYPE_HTTP = 'http';
const TRANSPORT_TYPE_STDIO_HTTP = 'stdio-http';
const RUNTIME_TRANSPORT: RuntimeStateRecord['transport'] = TRANSPORT_TYPE_HTTP;
async function getWorkspaceRoot(host?: ProxyHostService): Promise<string> {
  return resolveWorkspaceRoot(undefined, host);
}

const STDIO_HTTP_MANAGED_LIFECYCLE: RuntimeLifecycle = 'stdio-http-managed';
const MANUAL_RUNTIME_LIFECYCLE: RuntimeLifecycle = 'manual';
const LAST_BRIDGE_SHUTDOWN_GRACE_MS = 500;
const IDLE_SHUTDOWN_MINUTES_ENV = 'MCP_PROXY_IDLE_SHUTDOWN_MINUTES';
const MS_PER_MINUTE = 60_000;
async function getRegistryRepositoryPath(host?: ProxyHostService): Promise<string> {
  return getWorkspaceRoot(host);
}

type ValidTransportType = 'stdio' | 'http' | 'stdio-http';

/** Transport config before port resolution — port may be absent until resolved via port-registry. */
interface UnresolvedTransportConfig {
  mode: TransportConfig['mode'];
  port?: number;
  host?: string;
}

/**
 * Options for the mcp-serve command
 */
interface McpServeOptions {
  type?: string;
  port?: number;
  host?: string;
  config?: string | string[];
  cache: boolean;
  id?: string;
  definitionsCache?: string;
  clearDefinitionsCache: boolean;
  proxyMode: ProxyMode;
  prestartHttp?: boolean;
  timeoutMs?: string;
  autoDisconnect?: boolean;
  idleShutdownMinutes?: number;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof RegistryClientError) return error.code + ': ' + error.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve the idle TTL for an HTTP runtime, in milliseconds.
 *
 * The CLI flag wins over `MCP_PROXY_IDLE_SHUTDOWN_MINUTES` so a host that exports the env
 * var for its whole tree can still pin one runtime to a different TTL. Anything absent,
 * unparseable, or non-positive disables idle shutdown, which is the long-standing behavior
 * every existing consumer relies on.
 * @param optionMinutes - Value of `--idle-shutdown-minutes`, when supplied
 * @returns Idle TTL in milliseconds, or 0 when idle shutdown is disabled
 */
function resolveIdleShutdownMs(optionMinutes?: number, host?: ProxyHostService): number {
  const envValue = requireProxyHost(host).process.env[IDLE_SHUTDOWN_MINUTES_ENV];
  const minutes = optionMinutes ?? (envValue ? Number.parseFloat(envValue) : undefined);

  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) {
    return 0;
  }

  return Math.round(minutes * MS_PER_MINUTE);
}

function isValidTransportType(type: string): type is ValidTransportType {
  return type === TRANSPORT_TYPE_STDIO || type === TRANSPORT_TYPE_HTTP || type === TRANSPORT_TYPE_STDIO_HTTP;
}

function isValidProxyMode(mode: string): mode is McpServeOptions['proxyMode'] {
  return mode === 'meta' || mode === 'flat' || mode === 'search' || mode === 'group';
}

async function pathExists(filePath: string, host: ProxyHostService): Promise<boolean> {
  try {
    await host.fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function findConfigFileAsync(host?: ProxyHostService): Promise<string | null> {
  try {
    const resolvedHost = requireProxyHost(host);
    const projectPath = resolvedHost.process.env.PROJECT_PATH;
    if (projectPath) {
      for (const fileName of CONFIG_FILE_NAMES) {
        const configPath = resolvedHost.path.resolve(projectPath, fileName);
        if (await pathExists(configPath, resolvedHost)) {
          return configPath;
        }
      }
    }

    // Walk current working directory, then up to 3 parent directories
    const MAX_PARENT_LEVELS = 3;
    let searchDir = resolvedHost.process.cwd();
    for (let level = 0; level <= MAX_PARENT_LEVELS; level++) {
      for (const fileName of CONFIG_FILE_NAMES) {
        const configPath = resolvedHost.path.join(searchDir, fileName);
        if (await pathExists(configPath, resolvedHost)) {
          return configPath;
        }
      }
      const parentDir = resolvedHost.path.dirname(searchDir);
      if (parentDir === searchDir) break; // reached filesystem root
      searchDir = parentDir;
    }

    return null;
  } catch (error) {
    throw new Error(`Failed to discover MCP config file: ${toErrorMessage(error)}`);
  }
}

interface ProxyDefaults {
  type?: string;
  port?: number;
  host?: string;
  keepAlive?: boolean;
}

/**
 * Read the `proxy` block from one configuration layer.
 *
 * Deliberately never throws: transport selection happens before the configuration is
 * validated, so an unreadable or malformed layer must degrade to "no defaults" rather
 * than abort startup with a parse error.
 * @param configPath - Path to a single config layer
 * @returns The defaults declared by that layer
 */
async function loadProxyDefaultsFromFile(configPath: string, host: ProxyHostService): Promise<ProxyDefaults> {
  try {
    const content = await host.fs.readFile(configPath, 'utf-8');
    const isYaml = configPath.endsWith('.yaml') || configPath.endsWith('.yml');
    const raw = isYaml ? (parseYaml(content) as Record<string, unknown>) : JSON.parse(content);
    const proxy = raw?.proxy;
    if (!proxy || typeof proxy !== 'object') return {};
    const p = proxy as Record<string, unknown>;
    return {
      type: typeof p.type === 'string' ? p.type : undefined,
      port: typeof p.port === 'number' && Number.isInteger(p.port) && p.port > 0 ? p.port : undefined,
      host: typeof p.host === 'string' ? p.host : undefined,
      keepAlive: typeof p.keepAlive === 'boolean' ? p.keepAlive : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Resolve proxy defaults across every configuration layer.
 *
 * Layers are applied in order and merged per field, so a project layer that sets only
 * `proxy.keepAlive` keeps the transport type declared by a global layer instead of
 * blanking it. Only locally readable layers participate: this runs before the async
 * config fetch, so `remoteConfigs` cannot contribute transport selection.
 * @param configPaths - Ordered config layers, lowest precedence first
 * @returns Merged defaults, empty when no layer declares a `proxy` block
 */
async function loadProxyDefaults(configPaths: string[], host?: ProxyHostService): Promise<ProxyDefaults> {
  const merged: ProxyDefaults = {};

  for (const configPath of configPaths) {
    const layer = await loadProxyDefaultsFromFile(configPath, requireProxyHost(host));
    if (layer.type !== undefined) merged.type = layer.type;
    if (layer.port !== undefined) merged.port = layer.port;
    if (layer.host !== undefined) merged.host = layer.host;
    if (layer.keepAlive !== undefined) merged.keepAlive = layer.keepAlive;
  }

  return merged;
}

async function resolveServerId(
  options: McpServeOptions,
  resolvedConfigPaths: string[],
  host?: ProxyHostService,
): Promise<string> {
  const container = createProxyIoCContainer(undefined, undefined, undefined, undefined, host);
  if (options.id) {
    return options.id;
  }

  if (resolvedConfigPaths.length > 0) {
    try {
      const configFetcherService = container.createConfigFetcherService({
        configSources: toConfigSources(resolvedConfigPaths),
        useCache: options.cache !== false,
      });
      const config = await configFetcherService.fetchConfiguration(options.cache === false);
      if (config.id) {
        return config.id;
      }
    } catch (error) {
      throw new Error(
        `Failed to resolve server ID from config '${resolvedConfigPaths.join(', ')}': ${toErrorMessage(error)}`,
      );
    }
  }

  return generateServerId();
}

function validateTransportType(type: string): ValidTransportType {
  if (!isValidTransportType(type)) {
    throw new Error(
      `Unknown transport type: '${type}'. Valid options: ${TRANSPORT_TYPE_STDIO}, ${TRANSPORT_TYPE_HTTP}, ${TRANSPORT_TYPE_STDIO_HTTP}`,
    );
  }

  return type;
}

function validateProxyMode(mode: McpServeOptions['proxyMode']): void {
  if (!isValidProxyMode(mode)) {
    throw new Error(`Unknown proxy mode: '${String(mode)}'. Valid options: meta, flat, search, group`);
  }
}

function parseRuntimeLifecycle(value: unknown): RuntimeLifecycle {
  return value === STDIO_HTTP_MANAGED_LIFECYCLE ? STDIO_HTTP_MANAGED_LIFECYCLE : MANUAL_RUNTIME_LIFECYCLE;
}

function createTransportConfig(
  options: McpServeOptions,
  mode: TransportConfig['mode'],
  proxyDefaults?: ProxyDefaults,
  host?: ProxyHostService,
): UnresolvedTransportConfig {
  const proc = requireProxyHost(host).process;
  const envPort = proc.env.MCP_PORT ? Number(proc.env.MCP_PORT) : undefined;
  return {
    mode,
    port: options.port ?? (Number.isFinite(envPort) ? envPort : undefined) ?? proxyDefaults?.port,
    host: options.host ?? proc.env.MCP_HOST ?? proxyDefaults?.host ?? DEFAULT_HOST,
  };
}

function createServerOptions(
  options: McpServeOptions,
  resolvedConfigPaths: string[],
  serverId: string,
  host?: ProxyHostService,
): ServerOptions {
  return {
    host,
    // Every layer is handed to the container; collapsing to one here is what previously
    // made repeated `--config` silently load only the first file.
    configFilePath: resolvedConfigPaths.length > 0 ? resolvedConfigPaths : undefined,
    noCache: options.cache === false,
    serverId,
    definitionsCachePath: options.definitionsCache,
    clearDefinitionsCache: options.clearDefinitionsCache,
    proxyMode: options.proxyMode,
  };
}

function formatStartError(type: ValidTransportType, host: string, port: number | undefined, error: unknown): string {
  const startErrorMessage = toErrorMessage(error);
  if (type === TRANSPORT_TYPE_STDIO) {
    return `Failed to start MCP server with transport '${type}': ${startErrorMessage}`;
  }

  const location = port === undefined ? `${host} (dynamic port)` : `${host}:${port}`;
  return `Failed to start MCP server with transport '${type}' on ${location}: ${startErrorMessage}`;
}

function createRuntimeRecord(
  serverId: string,
  config: UnresolvedTransportConfig,
  port: number,
  shutdownToken: string,
  configPath?: string,
  runtimeLifecycle: RuntimeLifecycle = MANUAL_RUNTIME_LIFECYCLE,
  host?: ProxyHostService,
): RuntimeStateRecord {
  return {
    serverId,
    host: config.host ?? DEFAULT_HOST,
    port,
    transport: RUNTIME_TRANSPORT,
    shutdownToken,
    startedAt: new Date().toISOString(),
    pid: requireProxyHost(host).process.pid,
    configPath,
    runtimeLifecycle,
  };
}

function createHttpAdminOptions(
  serverId: string,
  shutdownToken: string,
  onShutdownRequested: () => Promise<void>,
  runtimeLifecycle: RuntimeLifecycle,
  idleShutdownMs: number,
): HttpTransportAdminOptions {
  return {
    serverId,
    shutdownToken,
    onShutdownRequested,
    runtimeLifecycle,
    idleShutdownMs,
  };
}

async function removeRuntimeRecord(runtimeStateService: RuntimeStateService, serverId: string): Promise<void> {
  try {
    await runtimeStateService.remove(serverId);
  } catch (error) {
    throw new Error(`Failed to remove runtime state for '${serverId}': ${toErrorMessage(error)}`);
  }
}

async function writeRuntimeRecord(runtimeStateService: RuntimeStateService, record: RuntimeStateRecord): Promise<void> {
  try {
    await runtimeStateService.write(record);
  } catch (error) {
    throw new Error(`Failed to persist runtime state for '${record.serverId}': ${toErrorMessage(error)}`);
  }
}

async function stopOwnedHttpTransport(
  handler: HttpTransportHandler,
  runtimeStateService: RuntimeStateService,
  serverId: string,
): Promise<void> {
  try {
    try {
      await handler.stop();
    } catch (error) {
      throw new Error(`Failed to stop owned HTTP transport '${serverId}': ${toErrorMessage(error)}`);
    }
  } finally {
    await removeRuntimeRecord(runtimeStateService, serverId);
  }
}

interface StartServerOptions {
  shutdownOnStdinClose?: boolean;
  host?: ProxyHostService;
}

/**
 * Start MCP server with given transport handler
 * @param handler - The transport handler to start
 * @param onStopped - Optional cleanup callback run after signal-based shutdown
 * @param options - Runtime shutdown behavior
 */
async function startServer(
  handler: TransportHandler,
  onStopped?: () => Promise<void>,
  options: StartServerOptions = {},
): Promise<void> {
  try {
    await handler.start();
  } catch (error) {
    throw new Error(`Failed to start transport handler: ${toErrorMessage(error)}`);
  }

  let isShuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    console.error(`\nReceived ${signal}, shutting down gracefully...`);
    try {
      try {
        await handler.stop();
      } finally {
        await onStopped?.();
      }
      requireProxyHost(options.host).process.exit(0);
    } catch (error) {
      console.error(`Failed to gracefully stop transport during ${signal}: ${toErrorMessage(error)}`);
      requireProxyHost(options.host).process.exit(1);
    }
  };

  const proc = requireProxyHost(options.host).process;
  proc.on('SIGINT', async (): Promise<void> => await shutdown('SIGINT'));
  proc.on('SIGTERM', async (): Promise<void> => await shutdown('SIGTERM'));
  if (options.shutdownOnStdinClose) {
    proc.stdin.on('end', async (): Promise<void> => await shutdown('stdin end'));
    proc.stdin.on('close', async (): Promise<void> => await shutdown('stdin close'));
  }
}

async function createAndStartHttpRuntime(
  serverOptions: ServerOptions,
  config: UnresolvedTransportConfig,
  resolvedConfigPaths: string[],
  idleShutdownMs: number,
): Promise<void> {
  const resolvedConfigPath = resolvedConfigPaths[0];
  const sharedServices = await initializeSharedServices(serverOptions);

  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await startOwnedHttpRuntime(sharedServices, serverOptions, config, resolvedConfigPath, idleShutdownMs);
        return;
      } catch (error) {
        if (config.port !== undefined || attempt >= 2 || !toErrorMessage(error).includes('EADDRINUSE')) throw error;
      }
    }
  } catch (error) {
    // Includes failures before transport ownership is established (e.g. port lease acquisition).
    try {
      await sharedServices.dispose();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'HTTP runtime startup and cleanup failed');
    }
    throw error;
  }
}

async function startOwnedHttpRuntime(
  sharedServices: Awaited<ReturnType<typeof initializeSharedServices>>,
  serverOptions: ServerOptions,
  config: UnresolvedTransportConfig,
  resolvedConfigPath: string | undefined,
  idleShutdownMs: number,
): Promise<void> {
  const runtimeStateService = new RuntimeStateService(undefined, undefined, serverOptions.host);
  const shutdownToken = crypto.randomUUID();
  const runtimeServerId = serverOptions.serverId ?? generateServerId();
  const proc = requireProxyHost(serverOptions.host).process;
  const runtimeLifecycle = parseRuntimeLifecycle(proc.env.MCP_PROXY_RUNTIME_LIFECYCLE);
  const host = requireProxyHost(serverOptions.host);
  const runtime = await acquireRuntime(host, await getWorkspaceRoot(host), config.port);
  const runtimePort = runtime.port;
  const runtimeConfig: TransportConfig = { ...config, port: runtimePort };
  const releaseHttpResources = async (): Promise<void> => {
    try {
      await runtime.release();
    } finally {
      await sharedServices.dispose();
    }
  };
  const runtimeRecord = createRuntimeRecord(
    runtimeServerId,
    runtimeConfig,
    runtimePort,
    shutdownToken,
    resolvedConfigPath,
    runtimeLifecycle,
    serverOptions.host,
  );

  let handler: HttpTransportHandler;
  let isStopping = false;

  const stopHandler = async (): Promise<void> => {
    if (isStopping) {
      return;
    }

    isStopping = true;

    try {
      try {
        await stopOwnedHttpTransport(handler, runtimeStateService, runtimeRecord.serverId);
      } finally {
        await releaseHttpResources();
      }
      proc.exit(0);
    } catch (error) {
      throw new Error(
        `Failed to stop HTTP runtime '${runtimeRecord.serverId}' from admin shutdown: ${toErrorMessage(error)}`,
      );
    }
  };

  try {
    const adminOptions = createHttpAdminOptions(
      runtimeRecord.serverId,
      shutdownToken,
      stopHandler,
      runtimeLifecycle,
      idleShutdownMs,
    );
    handler = new HttpTransportHandler(
      () => createSessionServer(sharedServices),
      runtimeConfig,
      adminOptions,
      sharedServices.logger,
      serverOptions.host,
    );
  } catch (error) {
    await runtime.release();
    throw new Error(`Failed to create HTTP runtime server: ${toErrorMessage(error)}`);
  }

  try {
    // onStopped runs after startServer()'s signal handler has already called handler.stop(),
    // so only run post-stop cleanup here (port release, dispose, state removal) — no double-stop.
    await startServer(
      handler,
      async (): Promise<void> => {
        try {
          await removeRuntimeRecord(runtimeStateService, runtimeRecord.serverId);
        } finally {
          await releaseHttpResources();
        }
      },
      { host: serverOptions.host },
    );
    await runtime.confirm();
    await writeRuntimeRecord(runtimeStateService, {
      ...runtimeRecord,
      resourceKey: runtime.resourceKey,
      processLeaseId: runtime.leaseId,
    });
  } catch (error) {
    try {
      // Nothing was published. Never delete state belonging to another generation.
      await handler.stop();
    } finally {
      await runtime.release();
    }
    throw new Error(`Failed to start HTTP runtime '${runtimeRecord.serverId}': ${toErrorMessage(error)}`);
  }

  console.error(`Runtime state: http://${runtimeRecord.host}:${runtimeRecord.port} (${runtimeRecord.serverId})`);
}

async function startStdioTransport(serverOptions: ServerOptions): Promise<void> {
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    const host = requireProxyHost(serverOptions.host);
    await host.registry.request('lease/lookup', resource(httpKey(host, await getWorkspaceRoot(host))));
    server = await createServer(serverOptions);
    const handler = new StdioTransportHandler(server, server.logger, serverOptions.host);
    await startServer(
      handler,
      async (): Promise<void> => {
        await server?.dispose?.();
      },
      { shutdownOnStdinClose: true, host: serverOptions.host },
    );
  } catch (error) {
    await server?.dispose?.();
    throw new Error(`Failed to start stdio transport: ${toErrorMessage(error)}`);
  }
}

interface StdioHttpResolvedRuntime {
  endpoint: URL;
  runtimeServerId?: string;
  runtimeLifecycle: RuntimeLifecycle;
}

async function readRuntimeLifecycleFromState(
  serverId: string | undefined,
  host?: ProxyHostService,
): Promise<RuntimeLifecycle | undefined> {
  if (!serverId) {
    return undefined;
  }

  try {
    const record = await new RuntimeStateService(undefined, undefined, host).read(serverId);
    return record?.runtimeLifecycle;
  } catch {
    return undefined;
  }
}

function parseStdioHttpTimeoutMs(value: string | undefined): number {
  if (!value) {
    return DEFAULT_HTTP_RUNTIME_TIMEOUT_MS;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_HTTP_RUNTIME_TIMEOUT_MS;
}

async function resolveStdioHttpEndpoint(
  config: UnresolvedTransportConfig,
  options: McpServeOptions,
  resolvedConfigPaths: string[],
  host?: ProxyHostService,
): Promise<StdioHttpResolvedRuntime> {
  if (config.port !== undefined) {
    return {
      endpoint: new URL(`http://${config.host ?? DEFAULT_HOST}:${config.port}${MCP_ENDPOINT_PATH}`),
      runtimeLifecycle: MANUAL_RUNTIME_LIFECYCLE,
    };
  }

  const resolvedHost = requireProxyHost(host);
  const repositoryPath = await getRegistryRepositoryPath(resolvedHost);
  return resolveOrStartManagedRuntime(repositoryPath, config, options, resolvedConfigPaths, resolvedHost);
}

async function resolveOrStartManagedRuntime(
  repositoryPath: string,
  config: UnresolvedTransportConfig,
  options: McpServeOptions,
  resolvedConfigPaths: string[],
  proxyHost?: ProxyHostService,
): Promise<StdioHttpResolvedRuntime> {
  const existing = await findHealthyExistingRuntime(repositoryPath, proxyHost);
  if (existing) {
    const host = config.host ?? existing.host;
    const runtimeServerId = existing.serverId === 'unknown' ? undefined : existing.serverId;
    return {
      endpoint: new URL(`http://${host}:${existing.port}${MCP_ENDPOINT_PATH}`),
      runtimeServerId,
      runtimeLifecycle:
        existing.runtimeLifecycle ??
        (await readRuntimeLifecycleFromState(runtimeServerId, proxyHost)) ??
        MANUAL_RUNTIME_LIFECYCLE,
    };
  }

  const runtime = await prestartHttpRuntime({
    proxyHost,
    host: config.host ?? DEFAULT_HOST,
    // Already reflects explicit `--config` occurrences or discovery, in order.
    config: resolvedConfigPaths,
    cache: options.cache,
    definitionsCache: options.definitionsCache,
    clearDefinitionsCache: options.clearDefinitionsCache,
    proxyMode: options.proxyMode,
    runtimeLifecycle: STDIO_HTTP_MANAGED_LIFECYCLE,
    idleShutdownMinutes: options.idleShutdownMinutes,
  });

  return {
    endpoint: new URL(`http://${runtime.host}:${runtime.port}${MCP_ENDPOINT_PATH}`),
    runtimeServerId: runtime.serverId,
    runtimeLifecycle: runtime.runtimeLifecycle ?? MANUAL_RUNTIME_LIFECYCLE,
  };
}

async function stopManagedRuntimeIfLastBridge(
  runtime: StdioHttpResolvedRuntime,
  host?: ProxyHostService,
): Promise<void> {
  if (runtime.runtimeLifecycle !== STDIO_HTTP_MANAGED_LIFECYCLE || !runtime.runtimeServerId) {
    return;
  }

  const runtimeServerId = runtime.runtimeServerId;
  const resolvedHost = requireProxyHost(host);
  // Run the last-bridge check and the stop under the SAME lock that guards
  // discover-or-start, so a bridge that is concurrently starting (and registering)
  // cannot have its runtime torn down between the check and the stop.
  try {
    await coordinate(resolvedHost, await getWorkspaceRoot(resolvedHost), DEFAULT_HTTP_RUNTIME_TIMEOUT_MS, async () => {
      if (await hasBridges(resolvedHost, runtimeServerId)) return;
      await Effect.runPromise(Effect.sleep(LAST_BRIDGE_SHUTDOWN_GRACE_MS));
      if (await hasBridges(resolvedHost, runtimeServerId)) return;
      const stopServerService = new StopServerService(new RuntimeStateService(undefined, undefined, resolvedHost));
      await stopServerService.stop({ serverId: runtimeServerId, force: true });
    });
  } catch (error) {
    console.error(`Failed to stop managed stdio-http runtime; leaving it alive: ${toErrorMessage(error)}`);
  }
}

async function startStdioHttpTransport(
  config: UnresolvedTransportConfig,
  options: McpServeOptions,
  resolvedConfigPaths: string[],
  proxyDefaults?: ProxyDefaults,
  proxyHost?: ProxyHostService,
): Promise<void> {
  // CLI flag > explicit config keepAlive > default (keep runtime alive for reuse)
  const autoDisconnect = options.autoDisconnect
    ? true
    : proxyDefaults?.keepAlive !== undefined
      ? !proxyDefaults.keepAlive
      : false;
  let resolvedRuntime: StdioHttpResolvedRuntime | undefined;
  let bridgeLease: ProcessLease | undefined;

  const host = requireProxyHost(proxyHost);
  async function attach(): Promise<URL> {
    if (config.port !== undefined)
      return (await resolveStdioHttpEndpoint(config, options, resolvedConfigPaths, host)).endpoint;
    return coordinate(host, await getWorkspaceRoot(host), parseStdioHttpTimeoutMs(options.timeoutMs), async () => {
      const next = await resolveStdioHttpEndpoint(config, options, resolvedConfigPaths, host);
      if (!resolvedRuntime || resolvedRuntime.runtimeServerId !== next.runtimeServerId) {
        const previous = bridgeLease;
        bridgeLease =
          next.runtimeLifecycle === STDIO_HTTP_MANAGED_LIFECYCLE && next.runtimeServerId
            ? await registerProcess({
                host,
                resourceKey: bridgeKey(host, next.runtimeServerId) + ':' + crypto.randomUUID(),
                pid: host.process.pid,
              })
            : undefined;
        resolvedRuntime = next;
        await previous?.release();
      }
      return next.endpoint;
    });
  }
  try {
    const endpoint = await attach();
    // This process relays frames only. The serving HTTP runtime owns telemetry.
    const stdioHttpHandler = new StdioHttpTransportHandler({
      endpoint,
      resolveEndpoint: attach,
      host: proxyHost,
    });

    await startServer(
      stdioHttpHandler,
      async (): Promise<void> => {
        try {
          await bridgeLease?.release();
        } catch (error) {
          console.error(`Failed to release stdio-http bridge lease; leaving runtime alive: ${toErrorMessage(error)}`);
          return;
        }
        if (autoDisconnect && resolvedRuntime) {
          await stopManagedRuntimeIfLastBridge(resolvedRuntime, proxyHost);
        }
      },
      { shutdownOnStdinClose: true, host: proxyHost },
    );
  } catch (error) {
    try {
      await bridgeLease?.release();
    } catch (cleanupError) {
      throw new Error(
        `Failed to start stdio-http transport: ${toErrorMessage(error)}; also failed to release bridge lease: ${toErrorMessage(cleanupError)}`,
      );
    }
    throw new Error(`Failed to start stdio-http transport: ${toErrorMessage(error)}`);
  }
}

async function startTransport(
  transportType: ValidTransportType,
  options: McpServeOptions,
  resolvedConfigPaths: string[],
  serverOptions: ServerOptions,
  proxyDefaults?: ProxyDefaults,
): Promise<void> {
  try {
    if (transportType === TRANSPORT_TYPE_STDIO) {
      await startStdioTransport(serverOptions);
      return;
    }

    if (transportType === TRANSPORT_TYPE_HTTP) {
      const config = createTransportConfig(options, TRANSPORT_MODE.HTTP, proxyDefaults, serverOptions.host);
      await createAndStartHttpRuntime(
        serverOptions,
        config,
        resolvedConfigPaths,
        resolveIdleShutdownMs(options.idleShutdownMinutes, serverOptions.host),
      );
      return;
    }

    const config = createTransportConfig(options, TRANSPORT_MODE.HTTP, proxyDefaults, serverOptions.host);
    await startStdioHttpTransport(config, options, resolvedConfigPaths, proxyDefaults, serverOptions.host);
  } catch (error) {
    throw new Error(`Failed to start transport '${transportType}': ${toErrorMessage(error)}`);
  }
}

async function prestartHttpRuntimeCommand(
  options: McpServeOptions,
  resolvedConfigPaths: string[],
  host?: ProxyHostService,
): Promise<void> {
  try {
    const result = await prestartHttpRuntime({
      proxyHost: host,
      id: options.id,
      host: options.host ?? DEFAULT_HOST,
      port: options.port,
      config: resolvedConfigPaths,
      cache: options.cache,
      definitionsCache: options.definitionsCache,
      clearDefinitionsCache: options.clearDefinitionsCache,
      proxyMode: options.proxyMode,
      timeoutMs: options.timeoutMs,
      idleShutdownMinutes: options.idleShutdownMinutes,
    });
    writePrestartHttpResult(result, host);
  } catch (error) {
    console.error(`Failed to prestart HTTP runtime '${options.id || 'generated-server-id'}': ${toErrorMessage(error)}`);
    requireProxyHost(host).process.exit(1);
  }
}

/**
 * MCP Serve command
 */
export function createMcpServeCommand(host?: ProxyHostService): Command {
  return new Command('mcp-serve')
    .description('Start MCP server with specified transport or prestart the HTTP runtime in the background')
    .option(
      '-t, --type <type>',
      `Transport type: ${TRANSPORT_TYPE_STDIO}, ${TRANSPORT_TYPE_HTTP}, or ${TRANSPORT_TYPE_STDIO_HTTP}`,
    )
    .option('-p, --port <port>', 'Port to listen on (http) or backend port for stdio-http', (val: string): number =>
      Number.parseInt(val, 10),
    )
    .option('--host <host>', 'Host to bind to (http) or backend host for stdio-http')
    .option(
      '-c, --config <path>',
      'Path to MCP server configuration file (repeatable; later files override earlier ones)',
      collectConfigPath,
    )
    .option('--no-cache', 'Disable configuration caching, always reload from config file')
    .option('--definitions-cache <path>', 'Path to prefetched tool/prompt/skill definitions cache file')
    .option('--clear-definitions-cache', 'Delete definitions cache before startup', false)
    .option('--proxy-mode <mode>', 'How mcp-proxy exposes downstream tools: meta, flat, search, or group', 'meta')
    .option('--id <id>', 'Unique server identifier (overrides config file id, auto-generated if not provided)')
    .option(
      '--auto-disconnect',
      'Stop the managed HTTP runtime when the last stdio-http bridge exits (default: keep runtime alive for reuse)',
      false,
    )
    .option(
      '--idle-shutdown-minutes <minutes>',
      `Stop the HTTP runtime after N minutes with no MCP session and no request (0 disables; overrides ${IDLE_SHUTDOWN_MINUTES_ENV})`,
      (val: string): number => Number.parseFloat(val),
    )
    .option('--prestart-http', 'Prestart the HTTP runtime in the background and exit after it becomes healthy', false)
    .option(
      '--timeout-ms <ms>',
      'How long to wait for the HTTP runtime to become healthy',
      String(DEFAULT_HTTP_RUNTIME_TIMEOUT_MS),
    )
    .action(async (options: McpServeOptions): Promise<void> => {
      try {
        // Explicit --config wins (possibly repeated); otherwise fall back to discovery.
        const explicitConfigPaths = toConfigPaths(options.config);
        const discoveredConfigPath = explicitConfigPaths.length > 0 ? null : await findConfigFileAsync(host);
        const resolvedConfigPaths = discoveredConfigPath ? [discoveredConfigPath] : explicitConfigPaths;

        if (options.prestartHttp) {
          await prestartHttpRuntimeCommand(options, resolvedConfigPaths, host);
          return;
        }

        // Load proxy defaults from every config layer (CLI args > env vars > config > hardcoded defaults)
        const proxyDefaults = await loadProxyDefaults(resolvedConfigPaths, host);
        const effectiveType = options.type ?? proxyDefaults.type ?? TRANSPORT_TYPE_STDIO;

        const transportType = validateTransportType(effectiveType.toLowerCase());
        validateProxyMode(options.proxyMode);

        const resolvedServerId = await resolveServerId(options, resolvedConfigPaths, host);
        const serverOptions = createServerOptions(options, resolvedConfigPaths, resolvedServerId, host);

        await startTransport(transportType, options, resolvedConfigPaths, serverOptions, proxyDefaults);
      } catch (error) {
        const rawTransportType = (options.type ?? TRANSPORT_TYPE_STDIO).toLowerCase();
        const transportType: ValidTransportType = isValidTransportType(rawTransportType)
          ? rawTransportType
          : TRANSPORT_TYPE_STDIO;
        const envPort = requireProxyHost(host).process.env.MCP_PORT
          ? Number(requireProxyHost(host).process.env.MCP_PORT)
          : undefined;
        const requestedPort = options.port ?? (Number.isFinite(envPort) ? envPort : undefined);
        console.error(formatStartError(transportType, options.host ?? DEFAULT_HOST, requestedPort, error));
        requireProxyHost(host).process.exit(1);
      }
    });
}

export const mcpServeCommand = createMcpServeCommand();
