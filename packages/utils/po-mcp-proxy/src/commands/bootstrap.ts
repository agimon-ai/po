import { Effect } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import type { ProxyContainer } from '../container';
import { createProxyIoCContainer } from '../container';
import type { ProxyHostService } from '../host';
import type { ConfigFetcherService } from '../services/ConfigFetcherService';
import { createStdioSafeLogger, type LoggerLike } from '../services/logger';
import type { RemoteMcpConfiguration } from '../types';
import { findConfigFile, toConfigPaths, toConfigSources } from '../utils';
import { prestartHttpRuntime } from './http-runtime';

export interface ConnectedCommandContext {
  container: ProxyContainer;
  /** Ordered config layers backing this run; a single `--config` yields one entry. */
  configFilePaths: string[];
  config: Awaited<ReturnType<ConfigFetcherService['fetchConfiguration']>>;
  clientManager: Awaited<ReturnType<ProxyContainer['createClientManagerService']>>;
}

export interface ConnectedCommandOptions {
  /** One path, or several when `--config` is repeated. */
  config?: string | string[];
  json?: boolean;
  useCache?: boolean;
  /** Injected filesystem/path host service. */
  host?: ProxyHostService;
  /** Optional logger for status and connection diagnostics. */
  logger?: LoggerLike;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function checkHealth(host: string, port: number): Promise<boolean> {
  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.execute(HttpClientRequest.get(`http://${host}:${port}/health`));
        return res.status >= 200 && res.status < 300;
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(HttpClient.TracerPropagationEnabled, false)),
      { signal: AbortSignal.timeout(3000) },
    );
  } catch {
    return false;
  }
}

/**
 * Proxy mode: connect to a running HTTP server instead of downstream servers directly.
 * Auto-starts the server if not running.
 */
async function withProxiedContext<T>(
  container: ProxyContainer,
  config: RemoteMcpConfiguration,
  configFilePaths: string[],
  options: ConnectedCommandOptions,
  logger: LoggerLike,
  run: (context: ConnectedCommandContext) => Promise<T>,
): Promise<T> {
  const host = config.proxy?.host ?? 'localhost';
  const port = config.proxy?.port as number; // caller guarantees proxy.port is set
  const endpoint = `http://${host}:${port}/mcp`;

  // Ensure HTTP server is running
  const isHealthy = await checkHealth(host, port);
  if (!isHealthy) {
    if (!options.json) {
      logger.error('Starting HTTP proxy server in background...');
    }
    await prestartHttpRuntime({
      proxyHost: options.host,
      host,
      port,
      config: configFilePaths,
      cache: options.useCache !== false,
      clearDefinitionsCache: false,
      proxyMode: 'flat',
    });
  }

  // Connect as MCP HTTP client to the proxy server
  const clientManager = await container.createClientManagerService();
  try {
    await clientManager.connectToServer('proxy', {
      name: 'proxy',
      transport: 'http' as const,
      config: { url: endpoint },
    });

    if (!options.json) {
      logger.error(`✓ Connected to proxy at ${endpoint}`);
    }
  } catch (error) {
    throw new Error(`Failed to connect to proxy server at ${endpoint}: ${toErrorMessage(error)}`);
  }

  try {
    return await run({
      container,
      configFilePaths,
      config,
      clientManager,
    });
  } finally {
    await clientManager.disconnectAll();
  }
}

/**
 * Direct mode: connect to all downstream MCP servers individually.
 */
async function withDirectContext<T>(
  container: ProxyContainer,
  config: RemoteMcpConfiguration,
  configFilePaths: string[],
  options: ConnectedCommandOptions,
  logger: LoggerLike,
  run: (context: ConnectedCommandContext) => Promise<T>,
): Promise<T> {
  const clientManager = await container.createClientManagerService();

  await Promise.all(
    Object.entries(config.mcpServers).map(async ([serverName, serverConfig]) => {
      try {
        await clientManager.connectToServer(serverName, serverConfig);
        if (!options.json) {
          logger.error(`✓ Connected to ${serverName}`);
        }
      } catch (error) {
        if (!options.json) {
          logger.error(`✗ Failed to connect to ${serverName}: ${toErrorMessage(error)}`);
        }
      }
    }),
  );

  if (clientManager.getAllClients().length === 0) {
    throw new Error('No MCP servers connected');
  }

  try {
    return await run({
      container,
      configFilePaths,
      config,
      clientManager,
    });
  } finally {
    await clientManager.disconnectAll();
  }
}

export async function withConnectedCommandContext<T>(
  options: ConnectedCommandOptions,
  run: (context: ConnectedCommandContext) => Promise<T>,
): Promise<T> {
  // JSON commands reserve stdout for one machine-readable result. Discovery and
  // connection diagnostics must not prepend console.info output to that result.
  const logger: LoggerLike = options.logger ?? (options.json ? createStdioSafeLogger() : console);
  const container = createProxyIoCContainer(logger, undefined, undefined, undefined, options.host);
  const explicitConfigPaths = toConfigPaths(options.config);
  const discoveredConfigPath = explicitConfigPaths.length > 0 ? null : await findConfigFile(options.host);
  const configFilePaths = discoveredConfigPath ? [discoveredConfigPath] : explicitConfigPaths;

  if (configFilePaths.length === 0) {
    throw new Error('No config file found. Use --config or create mcp-config.yaml');
  }

  const configFetcher = container.createConfigFetcherService({
    configSources: toConfigSources(configFilePaths),
    useCache: options.useCache,
  });
  const config = await configFetcher.fetchConfiguration();

  // Proxy mode: if proxy.port is set, connect through HTTP proxy server
  if (config.proxy?.port) {
    return await withProxiedContext(container, config, configFilePaths, options, logger, run);
  }

  // Direct mode: connect to downstream servers individually
  return await withDirectContext(container, config, configFilePaths, options, logger, run);
}
