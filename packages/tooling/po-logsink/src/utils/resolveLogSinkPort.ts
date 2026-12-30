import type { RegistryClient } from '@agimon-ai/po-registry-client';
import { createNodeRegistryClient } from '@agimon-ai/po-registry-client/node';
import { FetchHttpClient } from 'effect/http';

import { collectorKey, fingerprint, resource, registryError } from './collectorRegistry.js';
import { type LogSinkConfigHost, resolveLogSinkInstance, type ResolvedLogSinkInstance } from './logSinkConfig.js';

const HEALTH_TIMEOUT_MS = 2_000;
const LOG_SINK_SERVICE_NAME = 'log-sink-mcp-http';
export const LOG_SINK_PORT_CACHE_TTL_MS = 1_000;

interface LogSinkPortCacheEntry {
  expiresAt: number;
  resolution: Promise<LogSinkPortResult | undefined>;
}

const logSinkPortCache = new Map<string, LogSinkPortCacheEntry>();

export interface LogSinkPortResult {
  port: number;
  host: string;
  endpoint: string;
}

export interface LogSinkPath {
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
  isAbsolute(filePath: string): boolean;
}

export interface ResolveLogSinkPortOptions {
  configPath?: string;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  packageName?: string;
  serviceName?: string;
  workspaceRoot?: string;
  registryClient?: RegistryClient;
  throwOnRegistryError?: boolean;
  healthCheck?: boolean;
  host?: LogSinkConfigHost;
  path?: LogSinkPath;
  logger?: { debug(message: string, detail?: string): void };
}

export interface ResolveGlobalLogSinkPortOptions {
  homeDirectory: string;
  env?: Readonly<Record<string, string | undefined>>;
  registryClient?: RegistryClient;
  throwOnRegistryError?: boolean;
  healthCheck?: boolean;
  /** When supplied, only accept a registered collector whose normalized database path hash matches this path. */
  expectedDbPath?: string;
  /** Native Path implementation (e.g., node:path, node:path.win32, node:path.posix, or Effect Path). Required at runtime. */
  path?: LogSinkPath;
  logger?: { debug(message: string, detail?: string): void };
}

async function lookup(
  client: RegistryClient,
  key: string,
  healthCheck: boolean,
  expectedDbPath?: string,
): Promise<LogSinkPortResult | undefined> {
  const { lease } = await client.request('lease/lookup', resource(key));
  if (!lease) return undefined;
  const host = '127.0.0.1';
  const { port } = lease;
  const endpoint = 'http://' + host + ':' + port;
  if (healthCheck || expectedDbPath !== undefined) {
    const response = await FetchHttpClient.Fetch.defaultValue()(endpoint + '/health', {
      redirect: 'error',
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as {
      status?: string;
      serviceName?: string;
      service?: string;
      dbPathHash?: string;
    };
    if (data.status !== 'healthy' || (data.serviceName ?? data.service) !== LOG_SINK_SERVICE_NAME) return undefined;
    if (expectedDbPath !== undefined && data.dbPathHash !== (await fingerprint(expectedDbPath))) return undefined;
  }
  return { port, host, endpoint };
}
export function clearLogSinkPortCache() {
  logSinkPortCache.clear();
}
function discover(options: ResolveGlobalLogSinkPortOptions, key: string) {
  const { env: environment = {}, homeDirectory } = options;
  const health = options.healthCheck ?? true;
  const expected = options.expectedDbPath === undefined ? undefined : options.path?.resolve(options.expectedDbPath);
  const cacheKey = JSON.stringify([homeDirectory, environment.PI_CODING_AGENT_DIR, environment.PO_HOME, key, expected]);
  const run = () =>
    lookup(
      options.registryClient ?? createNodeRegistryClient({ environment, homeDirectory }),
      key,
      health,
      expected,
    ).catch((error: unknown) => {
      if (options.throwOnRegistryError && error instanceof Error && 'code' in error)
        throw new Error(registryError(error), { cause: error });
      options.logger?.debug('Log sink registry lookup failed:', error instanceof Error ? error.name : 'unknown');
      return undefined;
    });
  if (!health || options.registryClient || options.throwOnRegistryError) return run();
  const cached = logSinkPortCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.resolution;
  const entry: LogSinkPortCacheEntry = {
    expiresAt: Infinity,
    resolution: run().then((result) => {
      if (result) entry.expiresAt = Date.now() + LOG_SINK_PORT_CACHE_TTL_MS;
      else if (logSinkPortCache.get(cacheKey) === entry) logSinkPortCache.delete(cacheKey);
      return result;
    }),
  };
  logSinkPortCache.set(cacheKey, entry);
  return entry.resolution;
}
export async function resolveLogSinkPort(options: ResolveLogSinkPortOptions): Promise<LogSinkPortResult | undefined> {
  if (!options.host) throw new Error('LogSinkConfigHost must be provided via options.host.');
  const env = options.env ?? options.host.env;
  const instance: ResolvedLogSinkInstance = resolveLogSinkInstance({ ...options, env });
  return discover({ ...options, homeDirectory: options.host.homedir(), env }, await collectorKey(instance));
}
export async function resolveGlobalLogSinkPort(
  options: ResolveGlobalLogSinkPortOptions,
): Promise<LogSinkPortResult | undefined> {
  if (!options.path) throw new Error('Log sink path implementation must be provided via options.path.');
  if (!options.path.isAbsolute(options.homeDirectory))
    throw new Error('Log sink homeDirectory must be an absolute path.');
  return discover(options, 'global');
}
export async function resolveLogSinkOtelEndpoint(options: ResolveLogSinkPortOptions): Promise<string | undefined> {
  const result = await resolveLogSinkPort(options);
  return result?.endpoint;
}
