/**
 * ConfigFetcherService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Caching pattern for performance optimization
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import { Effect } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { type ProxyHostService, requireProxyHost } from '../host';
import type { RemoteMcpConfiguration } from '../types';
import {
  type ClaudeCodeMcpConfig,
  InternalMcpConfigSchema,
  parseMcpConfig,
  type RemoteConfigSource,
  validateRemoteConfigSource,
} from '../utils/mcpConfigSchema';
import { parseYaml } from '../utils/parseYaml';
import type { LoggerLike } from './logger';
import { RemoteConfigCacheService } from './RemoteConfigCacheService';

/**
 * How an incoming configuration layer combines with everything merged before it.
 * - `remote-priority`: the incoming layer wins on conflicts (later layers override)
 * - `local-priority`: the already-merged layers win on conflicts
 * - `merge-deep`: field-level merge of `env`/`headers`; already-merged layers win on scalars
 */
export type ConfigMergeStrategy = 'local-priority' | 'remote-priority' | 'merge-deep';

/** The schema used to parse a local configuration layer. */
export type ConfigSourceFormat = 'claude' | 'internal';

/**
 * One local configuration file in an ordered layering.
 *
 * Sources are read in array order, so a later entry sits "on top" of earlier ones.
 * Both `.json` (e.g. `.mcp.json`) and `.yaml`/`.yml` (e.g. `mcp-config.yaml`) may be
 * mixed freely in a single list; the serialization is chosen per file by extension.
 * @property path - Path to the config file
 * @property format - Input schema for the layer (default `claude`)
 * @property optional - When true a missing file is skipped instead of throwing
 * @property mergeStrategy - How this layer combines with the layers before it (default `remote-priority`)
 */
export interface ConfigSource {
  path: string;
  format?: ConfigSourceFormat;
  optional?: boolean;
  mergeStrategy?: ConfigMergeStrategy;
}

export interface ConfigFetcherOptions {
  /** Single config file. Convenience shorthand for a one-entry `configSources`. */
  configFilePath?: string;
  /** Ordered configuration layers; later entries override earlier ones by default. */
  configSources?: ConfigSource[];
  cacheTtlMs?: number;
  useCache?: boolean; // Whether to use cache (both read and write)
  remoteCacheTtlMs?: number; // TTL for remote config cache
  env?: Record<string, string | undefined>;
  /** Injected filesystem/path host service. */
  host?: ProxyHostService;
}

/**
 * Detect whether two layers of the same server point at different endpoints.
 *
 * Used to decide if URL-bound credentials (currently `headers`) may be inherited
 * across a deep merge. Stdio servers have no URL and never rebind.
 * @param previous - Server transport config from the already-merged layer
 * @param incoming - Server transport config from the layer being applied
 * @returns True when both declare a URL and the URLs differ
 */
function isCredentialRebinding(previous: unknown, incoming: unknown): boolean {
  const previousUrl = (previous as { url?: unknown } | null)?.url;
  const incomingUrl = (incoming as { url?: unknown } | null)?.url;
  return typeof previousUrl === 'string' && typeof incomingUrl === 'string' && previousUrl !== incomingUrl;
}

/**
 * Normalize the two config input shapes into a single ordered source list.
 * @param options - Caller-supplied fetcher options
 * @returns Ordered config sources, `configSources` taking precedence when both are given
 */
/**
 * Combine two optional blocks field by field, with `winner` taking precedence.
 *
 * Whole-object replacement would let a layer that sets one field blank every other
 * field the losing layer declared — e.g. a project file tuning `proxy.outputGuard`
 * would silently discard a global file's `proxy.port`.
 * @param loser - Block from the lower-precedence layer
 * @param winner - Block from the higher-precedence layer
 * @returns The merged block, or undefined when neither layer declared one
 */
function mergeOptionalBlock<T extends object>(loser: T | undefined, winner: T | undefined): T | undefined {
  if (!loser) return winner;
  if (!winner) return loser;
  return { ...loser, ...winner };
}

function normalizeConfigSources(options: ConfigFetcherOptions): ConfigSource[] {
  if (options.configSources?.length) {
    return options.configSources;
  }
  return options.configFilePath ? [{ path: options.configFilePath }] : [];
}

/**
 * Service for fetching and caching MCP server configurations from local file and remote sources
 * Supports merging multiple remote configs with local config
 */
export class ConfigFetcherService {
  private configSources: ConfigSource[];
  private cacheTtlMs: number;
  private cachedConfig: RemoteMcpConfiguration | null = null;
  private lastFetchTime = 0;
  private remoteConfigCache: RemoteConfigCacheService;
  private logger: LoggerLike;
  private readonly env: Record<string, string | undefined>;
  private readonly host?: ProxyHostService;

  constructor(options: ConfigFetcherOptions, logger: LoggerLike = console) {
    this.host = options.host;
    this.env = options.env ?? requireProxyHost(options.host).process.env;
    this.configSources = normalizeConfigSources(options);
    this.cacheTtlMs = options.cacheTtlMs || 60000; // Default 1 minute cache
    this.logger = logger;

    // Initialize remote config cache service
    const useCache = options.useCache !== undefined ? options.useCache : true;
    this.remoteConfigCache = new RemoteConfigCacheService(
      {
        ttl: options.remoteCacheTtlMs || 60 * 60 * 1000, // Default 1 hour
        readEnabled: useCache,
        host: options.host,
        writeEnabled: true, // Always write to cache (even when --no-cache is used)
      },
      logger,
    );

    if (this.configSources.length === 0) {
      throw new Error('configFilePath or configSources must be provided');
    }
  }

  /**
   * Fetch MCP configuration from local file and remote sources with caching
   * Merges remote configs with local config based on merge strategy
   * @param forceRefresh - Force reload from source, bypassing cache
   */
  async fetchConfiguration(forceRefresh = false): Promise<RemoteMcpConfiguration> {
    const now = Date.now();

    // Return cached config if still valid and not forcing refresh
    if (!forceRefresh && this.cachedConfig && now - this.lastFetchTime < this.cacheTtlMs) {
      return this.cachedConfig;
    }

    // Load every local layer in order. Later sources sit on top of earlier ones, so a
    // project file can override a global one without either knowing about the other.
    let mergedConfig: RemoteMcpConfiguration | null = null;
    const remoteConfigSources: RemoteConfigSource[] = [];
    const skippedSources: string[] = [];

    for (const source of this.configSources) {
      const rawConfigData = await this.loadRawConfigFromSource(source);
      if (rawConfigData === null) {
        skippedSources.push(source.path);
        continue;
      }

      // remoteConfigs are additive across layers rather than overridden, so a lower
      // layer cannot silently drop a remote source declared by a higher one.
      if ((source.format ?? 'claude') === 'claude') {
        const rawClaudeCodeConfig = rawConfigData as ClaudeCodeMcpConfig;
        if (rawClaudeCodeConfig.remoteConfigs) {
          remoteConfigSources.push(...rawClaudeCodeConfig.remoteConfigs);
        }
      }

      const parsedConfig = await this.parseConfig(rawConfigData, source);
      mergedConfig =
        mergedConfig === null
          ? parsedConfig
          : this.mergeConfigurations(mergedConfig, parsedConfig, source.mergeStrategy ?? 'remote-priority');
    }

    if (mergedConfig === null) {
      throw new Error(`Config file not found or empty: ${skippedSources.join(', ')}`);
    }

    // Fetch all remote configs in parallel
    const remoteConfigPromises = remoteConfigSources.map(async (remoteSource) => {
      try {
        // Validate remote source
        validateRemoteConfigSource(remoteSource, this.env);

        // Fetch remote config
        const remoteConfig = await this.loadFromUrl(remoteSource);

        // Return the config with its merge strategy
        return {
          config: remoteConfig,
          mergeStrategy: remoteSource.mergeStrategy || 'local-priority',
          url: remoteSource.url,
        };
      } catch (error) {
        this.logger.warn(`Failed to fetch remote config from ${remoteSource.url}`, error);
        return null; // Return null for failed fetches
      }
    });

    // Wait for all remote configs to be fetched
    const remoteConfigResults = await Promise.all(remoteConfigPromises);

    // Merge all successfully fetched remote configs
    for (const result of remoteConfigResults) {
      if (result !== null) {
        mergedConfig = this.mergeConfigurations(mergedConfig, result.config, result.mergeStrategy);
      }
    }

    // Validate final configuration structure
    if (!mergedConfig.mcpServers || typeof mergedConfig.mcpServers !== 'object') {
      throw new Error('Invalid MCP configuration: missing or invalid mcpServers');
    }

    // Cache the configuration
    this.cachedConfig = mergedConfig;
    this.lastFetchTime = now;

    return mergedConfig;
  }

  /**
   * Load raw configuration data from a local file (supports JSON and YAML)
   * Returns unparsed config data to allow access to remoteConfigs, or null when this
   * layer contributes nothing (absent-and-optional, or present but empty)
   */
  private async loadRawConfigFromSource(source: ConfigSource): Promise<unknown> {
    try {
      const content = await requireProxyHost(this.host).fs.readFile(source.path, 'utf-8');

      // A layer that is present but blank is a normal "adds nothing" state — a project
      // override not yet filled in. Without this it reaches the parser as a nullish
      // object and dies on a destructuring TypeError naming neither the file nor the cause.
      if (content.trim() === '') {
        return null;
      }

      // Detect file format by extension so `.mcp.json` and `mcp-config.yaml` can be layered together
      const isYaml = source.path.endsWith('.yaml') || source.path.endsWith('.yml');

      if (isYaml) {
        return parseYaml(content) ?? null;
      }
      return JSON.parse(content) ?? null;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        if (source.optional) return null;
        throw new Error(`Config file not found: ${source.path}`);
      }
      if (error instanceof Error) {
        throw new Error(`Failed to load config file ${source.path}: ${error.message}`);
      }
      throw new Error(`Failed to load config file ${source.path}: Unknown error`);
    }
  }

  /**
   * Parse raw config data using Zod schema
   * Filters out remoteConfigs to avoid including them in the final config
   */
  private async parseConfig(rawConfig: unknown, source: ConfigSource): Promise<RemoteMcpConfiguration> {
    try {
      // Internal sources are already normalized. Parsing them through the Claude
      // transformer would both reject their transport shape and interpolate ambient
      // process variables, breaking plugin-owned literal values such as `${PLUGIN_DIR}`.
      if ((source.format ?? 'claude') === 'internal') {
        return InternalMcpConfigSchema.parse(rawConfig) as RemoteMcpConfiguration;
      }

      // Remove remoteConfigs before parsing to avoid validation errors
      if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig))
        throw new Error('Expected a configuration object');
      const configWithoutRemote = { ...rawConfig };
      if ('remoteConfigs' in configWithoutRemote) delete configWithoutRemote.remoteConfigs;

      // Parse and transform using Zod schema
      return parseMcpConfig(configWithoutRemote, this.env) as RemoteMcpConfiguration;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to parse config: ${error.message}`);
      }
      throw new Error('Failed to parse config: Unknown error');
    }
  }

  /**
   * Load configuration from a remote URL with caching
   *
   * SECURITY NOTE: This method fetches remote configs based on URLs from the local config file.
   * This is intentional and safe because:
   * 1. URLs are user-controlled via their local config file (not external input)
   * 2. SSRF protection validates URLs before fetching (blocks private IPs, enforces HTTPS)
   * 3. Users explicitly opt-in to remote configs in their local configuration
   * 4. This enables centralized config management (intended feature, not a vulnerability)
   *
   * CodeQL alert "file-access-to-http" is a false positive here - we're not leaking
   * file contents to arbitrary URLs, we're fetching configs from user-specified sources.
   */
  private async loadFromUrl(source: RemoteConfigSource): Promise<RemoteMcpConfiguration> {
    try {
      // Interpolate environment variables in URL
      const interpolatedUrl = this.interpolateEnvVars(source.url);

      // Try to get from cache first
      const cachedConfig = await this.remoteConfigCache.get(interpolatedUrl);
      if (cachedConfig) {
        return cachedConfig;
      }

      // Cache miss - fetch from remote
      const interpolatedHeaders = source.headers
        ? Object.fromEntries(
            Object.entries(source.headers).map(([key, value]) => [key, this.interpolateEnvVars(value)]),
          )
        : {};

      // SSRF protection is enforced in validateRemoteConfigSource() before this is called
      // lgtm[js/file-access-to-http] - False positive: URL/headers are from user's local config file,
      // not external input. SSRF protection validates URLs before fetching. This is intentional
      // functionality for fetching remote MCP configurations from user-specified sources.
      const rawConfig = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(
            HttpClientRequest.get(interpolatedUrl).pipe(HttpClientRequest.setHeaders(interpolatedHeaders)),
          );
          if (response.status < 200 || response.status >= 300) {
            throw new Error(`Failed to fetch remote config: ${response.status}`);
          }
          return yield* response.json;
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
        { signal: AbortSignal.timeout(30_000) },
      );

      // Parse and transform using Zod schema
      const config = parseMcpConfig(rawConfig, this.env) as RemoteMcpConfiguration;

      // Cache the fetched config
      await this.remoteConfigCache.set(interpolatedUrl, config);

      return config;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Failed to fetch remote config from ${source.url}: ${error.message}`, {
          cause: error,
        });
      }
      throw new Error(`Failed to fetch remote config from ${source.url}: Unknown error`);
    }
  }

  /**
   * Interpolate environment variables in a string
   * Supports ${VAR_NAME} syntax
   */
  private interpolateEnvVars(value: string): string {
    let result = '';
    let cursor = 0;
    while (true) {
      const start = value.indexOf('${', cursor);
      if (start < 0) break;
      const end = value.indexOf('}', start + 2);
      if (end < 0) break;
      result += value.slice(cursor, start);
      cursor = end + 1;
      const varName = value.slice(start + 2, end);
      const envValue = varName ? this.env[varName] : undefined;
      if (varName && envValue === undefined) {
        this.logger.warn(`Environment variable ${varName} is not defined, keeping placeholder`);
      }
      result += envValue ?? value.slice(start, cursor);
    }
    return result + value.slice(cursor);
  }

  /**
   * Merge two MCP configurations based on the specified merge strategy
   * @param localConfig Configuration loaded from local file
   * @param remoteConfig Configuration loaded from remote URL
   * @param mergeStrategy Strategy for merging configs
   * @returns Merged configuration
   */
  private mergeConfigurations(
    localConfig: RemoteMcpConfiguration,
    remoteConfig: RemoteMcpConfiguration,
    mergeStrategy: 'local-priority' | 'remote-priority' | 'merge-deep',
  ): RemoteMcpConfiguration {
    switch (mergeStrategy) {
      case 'local-priority':
        // Local servers override remote servers with the same name
        return {
          id: localConfig.id ?? remoteConfig.id,
          proxy: mergeOptionalBlock(remoteConfig.proxy, localConfig.proxy),
          mcpServers: {
            ...remoteConfig.mcpServers,
            ...localConfig.mcpServers,
          },
          skills: mergeOptionalBlock(remoteConfig.skills, localConfig.skills),
        };

      case 'remote-priority':
        // Remote servers override local servers with the same name
        return {
          id: remoteConfig.id ?? localConfig.id,
          proxy: mergeOptionalBlock(localConfig.proxy, remoteConfig.proxy),
          mcpServers: {
            ...localConfig.mcpServers,
            ...remoteConfig.mcpServers,
          },
          skills: mergeOptionalBlock(localConfig.skills, remoteConfig.skills),
        };

      case 'merge-deep': {
        // Deep merge: combine both, local overrides on conflict
        const merged: RemoteMcpConfiguration['mcpServers'] = { ...remoteConfig.mcpServers };

        // Merge local servers, performing deep merge for servers with the same name
        for (const [serverName, localServerConfig] of Object.entries(localConfig.mcpServers)) {
          if (merged[serverName]) {
            // Server exists in both - deep merge the config
            const remoteServer = merged[serverName];
            const mergedConfig: typeof localServerConfig.config & {
              env?: Record<string, string>;
              headers?: Record<string, string>;
            } = {
              ...remoteServer.config,
              ...localServerConfig.config,
            };

            // Deep merge nested objects like env, headers
            const remoteEnv = 'env' in remoteServer.config ? remoteServer.config.env : undefined;
            const localEnv = 'env' in localServerConfig.config ? localServerConfig.config.env : undefined;
            if (remoteEnv || localEnv) {
              mergedConfig.env = {
                ...remoteEnv,
                ...localEnv,
              };
            }

            const remoteHeaders = 'headers' in remoteServer.config ? remoteServer.config.headers : undefined;
            const localHeaders = 'headers' in localServerConfig.config ? localServerConfig.config.headers : undefined;
            if (remoteHeaders || localHeaders) {
              // Credentials are bound to the endpoint they were issued for. When a layer
              // repoints a server at a different URL, inheriting the other layer's headers
              // would leak an Authorization header to a host it was never meant for, so the
              // winning layer keeps only its own headers.
              mergedConfig.headers = isCredentialRebinding(remoteServer.config, localServerConfig.config)
                ? { ...localHeaders }
                : { ...remoteHeaders, ...localHeaders };
            }

            merged[serverName] = {
              ...remoteServer,
              ...localServerConfig,
              config: mergedConfig,
            };
          } else {
            // Server only in local - add it
            merged[serverName] = localServerConfig;
          }
        }

        return {
          id: localConfig.id ?? remoteConfig.id,
          proxy: mergeOptionalBlock(remoteConfig.proxy, localConfig.proxy),
          mcpServers: merged,
          skills: mergeOptionalBlock(remoteConfig.skills, localConfig.skills),
        };
      }

      default:
        throw new Error(`Unknown merge strategy: ${String(mergeStrategy)}`);
    }
  }

  /**
   * Clear the cached configuration
   */
  clearCache(): void {
    this.cachedConfig = null;
    this.lastFetchTime = 0;
  }

  /**
   * Check if cache is valid
   */
  isCacheValid(): boolean {
    const now = Date.now();
    return this.cachedConfig !== null && now - this.lastFetchTime < this.cacheTtlMs;
  }
}
