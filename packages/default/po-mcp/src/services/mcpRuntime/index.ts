import type { PoHostRuntimeService } from '@agimon-ai/po-contract';
import type { PoOAuthRedirect } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type {
  ConfigSource,
  McpClientManagerAuthOptions,
  McpOutputSchemaWarning,
  McpSecretTarget,
  McpServerStateChange,
  McpToolInfo,
  OAuthCallbackSink,
  ProxyHostService,
  SharedServices,
  TokenStore,
} from '@agimon-ai/po-mcp-proxy';
import mcpProxyPackage from '@agimon-ai/po-mcp-proxy/package.json' with { type: 'json' };
import { Cause, type Path, Effect, Exit } from 'effect';

import { MCP_APP_CLIENT_CAPABILITIES } from '../../constants/mcp';
import { ContainerStartupError } from '../../dataTypes/mcpRuntimeErrors';
import type { McpConfigSource } from '../../types/mcpConfig';
import type { CachedCatalog } from '../../types/mcpRuntime';
import { type McpConfigFiles, toConfigFiles } from '../nodeHost';

/**
 * Presents the hub's redirect surface as the proxy's callback collaborator.
 *
 * `listen` binds nothing: the hub already serves the address this advertises,
 * so opening a loopback port would only create one nobody redirects to.
 */
export function hubCallbackSink(redirect: PoOAuthRedirect): OAuthCallbackSink {
  return {
    redirectUri: () => redirect.redirectUri,
    getPort: () => undefined,
    listen: (preferredPort) => Promise.resolve(preferredPort),
    reserve: (state, timeoutMs) => redirect.reserve(state, timeoutMs),
    waitForCallback: (state, timeoutMs) => redirect.wait(state, timeoutMs),
    cancel: (state) => redirect.cancel(state),
  };
}

export interface McpRuntimeOptions {
  path: Path.Path;
  /** Injected filesystem/path host service forwarded to the embedded proxy container. */
  host?: ProxyHostService;
  /** Admitted host runtime providing home/tmp directories when not explicitly supplied. */
  hostRuntime?: PoHostRuntimeService;
  lazy?: boolean;
  sharedHttp?: McpClientManagerAuthOptions['sharedHttp'];
  /** Ordered config layers. Later layers override earlier ones. */
  configSources: McpConfigSource[];
  homeDirectory?: string;
  workspaceRoot?: string;
  /** Only an explicit session-only server add may start without file sources. */
  allowEmpty?: boolean;
  /** Exact session directory, independent of the checkout used for configuration. */
  executionCwd?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  /**
   * Required: without one the proxy would fall back to its own file store under
   * `~/.mcp-proxy`, and Po keeps credentials only in the vault or in memory.
   */
  tokenStore: TokenStore;
  beforeDispatch?: (serverName: string, transport?: { readonly url: string }) => Promise<void>;
  /**
   * Where OAuth redirects are received. Omitted, the proxy binds its own
   * loopback listener, which only a browser on this machine can reach.
   */
  callbackServer?: OAuthCallbackSink;
  /** Resolves `${vault:NAME}` references at connect time. Without it, every reference fails its connection. */
  resolveSecret?: (target: McpSecretTarget) => Promise<string | undefined>;
  resolveUrlCredentials?: McpClientManagerAuthOptions['resolveUrlCredentials'];
  onAuthorizationUrl?: (url: URL, serverName: string) => void;
  onServerStateChange?: (change: McpServerStateChange) => void;
  onOutputSchemaWarning?: (warning: McpOutputSchemaWarning) => void;
}

export interface McpRuntimeHandle {
  generation: number;
  services: SharedServices;
  /** Resolves once the first connection pass settles. Never rejects. */
  connectionsSettled: Promise<void>;
}

interface DefinitionsCacheFile {
  oneMcpVersion?: string;
  servers?: Record<string, { serverName: string; tools?: McpToolInfo[] }>;
}

/**
 * Definitions cache path shared by Po's synchronous warm reader and mcp-proxy.
 *
 * Generated staging paths are deliberately absent: projected source content must
 * invalidate a reused path, while identical portable content must survive a new
 * private staging directory. Stable source origins are carried inside each cache
 * key; format and merge behavior remain part of the ordered identity.
 */
export function definitionsCachePath(
  configSources: readonly McpConfigSource[],
  path: Path.Path,
  homeDirectory?: string,
): string {
  return cachePathForHome(homeDirectory, path)(configSources);
}

/** Keep the standalone API separate from host-admitted session and settings caches. */
export function cachePathForHome(home: string | undefined, path: Path.Path) {
  return (configSources: readonly McpConfigSource[]): string => {
    if (configSources.length === 0) throw new Error('definitionsCachePath requires at least one config source');
    if (!home) throw new Error('definitionsCachePath requires an admitted home directory');
    const identity = configSources.map((source) => ({
      cacheKey: source.cacheKey,
      format: source.format,
      optional: source.optional ?? false,
      mergeStrategy: source.mergeStrategy ?? 'remote-priority',
    }));
    const digest = sha256(
      [JSON.stringify(identity), mcpProxyPackage.version, JSON.stringify(MCP_APP_CLIENT_CAPABILITIES)].join('\0'),
    );
    return path.join(home, '.mcp-proxy', `po-${digest}.definitions-cache.json`);
  };
}

const MAX_PARSED_CATALOG_CACHE_ENTRIES = 64;

interface ParsedCatalogCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly catalog: CachedCatalog;
}

class CatalogReadCache {
  private readonly entries = new Map<string, ParsedCatalogCacheEntry>();
  // Only share reads with the same freshness stamp. A late read must not replace a newer snapshot.
  private readonly inflight = new Map<string, { mtimeMs: number; size: number; result: Promise<CachedCatalog> }>();

  get(cachePath: string, mtimeMs: number, size: number): CachedCatalog | undefined {
    const cached = this.entries.get(cachePath);
    return cached && cached.mtimeMs === mtimeMs && cached.size === size ? cached.catalog : undefined;
  }

  getInflight(cachePath: string, mtimeMs: number, size: number): Promise<CachedCatalog> | undefined {
    const reading = this.inflight.get(cachePath);
    return reading && reading.mtimeMs === mtimeMs && reading.size === size ? reading.result : undefined;
  }

  track(cachePath: string, mtimeMs: number, size: number, result: Promise<CachedCatalog>): void {
    this.inflight.set(cachePath, { mtimeMs, size, result });
  }

  commit(
    cachePath: string,
    mtimeMs: number,
    size: number,
    result: Promise<CachedCatalog>,
    catalog: CachedCatalog,
  ): void {
    if (this.inflight.get(cachePath)?.result !== result) return;
    if (!this.entries.has(cachePath) && this.entries.size >= MAX_PARSED_CATALOG_CACHE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(cachePath, { mtimeMs, size, catalog });
  }

  release(cachePath: string, result: Promise<CachedCatalog>): void {
    if (this.inflight.get(cachePath)?.result === result) this.inflight.delete(cachePath);
  }
}

const catalogReadCache = new CatalogReadCache();

function freezeCatalog(catalog: CachedCatalog): CachedCatalog {
  for (const server of catalog.servers) {
    Object.freeze(server.tools);
    Object.freeze(server);
  }
  Object.freeze(catalog.servers);
  return Object.freeze(catalog);
}

/**
 * Reads the catalog the previous run left behind.
 *
 * Callers await the cache before registering tools. A miss is normal on a first
 * run and resolves to an empty catalog rather than an error.
 *
 * The file path is content-addressed from the current ordered layers, and its proxy
 * version is checked before any schema is registered. Servers filtered out of the
 * current configuration are also excluded later by `McpCatalog.seed`.
 *
 * Immutable parsed definitions are shared in-process across sessions that resolve
 * to the same definitionsCachePath and file stat signature.
 */
export async function readCachedCatalog(
  configSources: readonly McpConfigSource[],
  cachePathFor: (sources: readonly McpConfigSource[]) => string,
  fileSystem?: FileSystem | McpConfigFiles,
): Promise<CachedCatalog> {
  // The standalone API returns only tools. Session and settings callers also collect diagnostics.
  return readCatalogWithDiagnostics(configSources, cachePathFor, [], fileSystem);
}

export async function readCatalogWithDiagnostics(
  configSources: readonly McpConfigSource[],
  cachePathFor: (sources: readonly McpConfigSource[]) => string,
  diagnostics: string[],
  fileSystem?: FileSystem | McpConfigFiles,
): Promise<CachedCatalog> {
  if (configSources.length === 0 || !fileSystem) return { servers: [] };
  const files = toConfigFiles(fileSystem);
  try {
    const cachePath = cachePathFor(configSources);
    const fileStat = await files.stat(cachePath);
    const cached = catalogReadCache.get(cachePath, fileStat.mtimeMs, fileStat.size);
    if (cached) return cached;
    const reading = catalogReadCache.getInflight(cachePath, fileStat.mtimeMs, fileStat.size);
    if (reading) return await reading;
    const read = async (): Promise<CachedCatalog> => {
      const cache = JSON.parse(await files.readFile(cachePath, 'utf8')) as Partial<DefinitionsCacheFile>;
      if (cache.oneMcpVersion !== mcpProxyPackage.version) return { servers: [] };
      const servers = Object.values(cache.servers ?? {}).map((server) => ({
        name: server.serverName,
        tools: server.tools ?? [],
      }));
      const catalog = freezeCatalog({ servers });
      catalogReadCache.commit(cachePath, fileStat.mtimeMs, fileStat.size, result, catalog);
      return catalog;
    };
    const result = read();
    catalogReadCache.track(cachePath, fileStat.mtimeMs, fileStat.size, result);
    try {
      return await result;
    } finally {
      catalogReadCache.release(cachePath, result);
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { servers: [] };
    // Never log cache contents or local paths. Live discovery can rebuild a broken cache.
    const reason = error instanceof SyntaxError ? 'invalid JSON' : 'unreadable cache';
    const warning = `MCP catalog unavailable (${reason}). Starting without cached tools.`;
    if (!diagnostics.includes(warning)) diagnostics.push(warning);
    return { servers: [] };
  }
}

function toProxyConfigSource(source: McpConfigSource): ConfigSource {
  return {
    path: source.path,
    format: source.format,
    ...(source.optional === undefined ? {} : { optional: source.optional }),
    ...(source.mergeStrategy === undefined ? {} : { mergeStrategy: source.mergeStrategy }),
  };
}

/**
 * Owns the one live mcp-proxy container for this extension.
 *
 * Pi reloads extensions in process, so a connect that lands after a session restart
 * or a `/domains` switch would otherwise fold tools into a dead context. Every start
 * takes the next generation; anything an older generation produces is dropped and its
 * container disposed.
 */
export class McpRuntimeOwner {
  constructor(private readonly invocation?: PoInvocation['Service']) {}
  private generation = 0;
  private retiring?: Promise<void>;
  private starting?: { options: McpRuntimeOptions; result: Promise<McpRuntimeHandle | undefined> };
  private active: SharedServices | undefined;
  private unsubscribe: (() => void) | undefined;

  get currentGeneration(): number {
    return this.generation;
  }

  /** The live container, or undefined before the first start and after dispose. */
  getServices(): SharedServices | undefined {
    return this.active;
  }

  /**
   * Whether a container a caller captured earlier is still the live one.
   *
   * An async continuation that started under one container has to check this
   * before writing its result, or a `/domains` switch would fold stale tools into
   * the new session.
   */
  isCurrent(services: SharedServices | undefined): boolean {
    return services !== undefined && services === this.active;
  }

  /**
   * Starts a container for the current configuration, replacing any predecessor.
   *
   * Returns undefined when a newer generation started while this one was building,
   * which is the signal for the caller to abandon its half-finished work.
   */
  async start(options: McpRuntimeOptions): Promise<McpRuntimeHandle | undefined> {
    if (!options.tokenStore) throw new Error('The MCP runtime needs a token store.');
    const pending = this.starting;
    // Capabilities are identity-sensitive. Never share across owners or across a changed callback.
    if (
      pending &&
      pending.options.tokenStore === options.tokenStore &&
      pending.options.lazy === options.lazy &&
      pending.options.sharedHttp === options.sharedHttp &&
      pending.options.beforeDispatch === options.beforeDispatch &&
      pending.options.environment === options.environment &&
      pending.options.callbackServer === options.callbackServer &&
      pending.options.resolveSecret === options.resolveSecret &&
      pending.options.resolveUrlCredentials === options.resolveUrlCredentials &&
      pending.options.onAuthorizationUrl === options.onAuthorizationUrl &&
      pending.options.onServerStateChange === options.onServerStateChange &&
      pending.options.onOutputSchemaWarning === options.onOutputSchemaWarning &&
      pending.options.workspaceRoot === options.workspaceRoot &&
      pending.options.path === options.path &&
      pending.options.host === options.host &&
      pending.options.homeDirectory === options.homeDirectory &&
      pending.options.executionCwd === options.executionCwd &&
      pending.options.allowEmpty === options.allowEmpty &&
      JSON.stringify(pending.options.configSources) === JSON.stringify(options.configSources)
    )
      return pending.result;
    const snapshot = { ...options, configSources: options.configSources.map((source) => ({ ...source })) };
    const generation = ++this.generation;
    const result = this.invocation
      ? this.startMounted(this.invocation, snapshot, generation)
      : this.build(snapshot, generation);
    this.starting = { options: snapshot, result };
    try {
      return await result;
    } finally {
      if (this.starting?.result === result) this.starting = undefined;
    }
  }

  // Acquisition cannot be abandoned halfway: the proxy has no cancellation token.
  // On host interruption finish the handoff and release it unless a successor owns it.
  private async startMounted(invocation: PoInvocation['Service'], options: McpRuntimeOptions, generation: number) {
    const acquire = Effect.tryPromise({
      try: () => this.build(options, generation),
      catch: (cause) => new ContainerStartupError({ cause }),
    });
    const exit = await invocation.runExit(
      Effect.uninterruptible(acquire).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            if (this.generation === generation) await this.dispose();
          }),
        ),
      ),
    );
    if (Exit.isSuccess(exit)) return exit.value;
    if (Cause.hasInterruptsOnly(exit.cause)) return undefined;
    const failure = Cause.squash(exit.cause);
    const cause = failure instanceof ContainerStartupError ? failure.cause : failure;
    throw cause instanceof Error ? cause : new Error(String(cause), { cause });
  }

  private async build(options: McpRuntimeOptions, generation: number): Promise<McpRuntimeHandle | undefined> {
    // Retired before the replacement is built so two containers never hold the same
    // stdio children open at once.
    await this.retire();
    if (generation !== this.generation || (options.configSources.length === 0 && !options.allowEmpty)) return undefined;

    // The proxy container pulls in transports, OAuth, schema conversion, and
    // server implementations. Cached tool registration needs none of those, so
    // load the runtime only after session_start has yielded control to Pi.
    const { createProxyContainer, requireProxyHost } = await import('@agimon-ai/po-mcp-proxy');
    if (generation !== this.generation) return undefined;
    const home =
      options.homeDirectory ??
      options.environment?.HOME ??
      options.environment?.USERPROFILE ??
      options.hostRuntime?.homeDirectory;
    const cachePath =
      !options.beforeDispatch && options.configSources.length > 0 && home
        ? cachePathForHome(home, options.path)(options.configSources)
        : undefined;
    const containerOptions = {
      host: requireProxyHost(options.host),
      configSources: options.configSources.map(toProxyConfigSource),
      workspaceRoot: options.workspaceRoot,
      executionCwd: options.executionCwd,
      environment: options.environment,
      definitionsCachePath: cachePath,
      ...(options.beforeDispatch ? { noCache: true } : {}),
      // Never blocking: an unreachable server must not delay Pi's first prompt.
      startupMode: options.lazy ? ('lazy-remote' as const) : ('background' as const),
      backgroundConcurrency: 16,
      clientCapabilities: MCP_APP_CLIENT_CAPABILITIES,
      outputSchemaValidation: {
        mode: 'warn' as const,
        onWarning: (warning: McpOutputSchemaWarning) => {
          if (generation === this.generation) options.onOutputSchemaWarning?.(warning);
        },
      },
      auth: {
        tokenStore: options.tokenStore,
        ...(options.sharedHttp ? { sharedHttp: options.sharedHttp } : {}),
        ...(options.beforeDispatch ? { beforeDispatch: options.beforeDispatch } : {}),
        onAuthorizationUrl: options.onAuthorizationUrl,
        ...(options.callbackServer ? { callbackServer: options.callbackServer } : {}),
        ...(options.resolveSecret ? { resolveSecret: options.resolveSecret } : {}),
        ...(options.resolveUrlCredentials ? { resolveUrlCredentials: options.resolveUrlCredentials } : {}),
      },
    };
    const services = await createProxyContainer(containerOptions);

    if (generation !== this.generation) {
      await services.dispose();
      return undefined;
    }

    this.active = services;
    const forward = options.onServerStateChange;
    if (forward) {
      try {
        this.unsubscribe = services.clientManager.onServerStateChange((change) => {
          if (generation === this.generation) forward(change);
        });
      } catch (error) {
        await this.retire();
        throw error;
      }
    }

    return { generation, services, connectionsSettled: services.connectionsSettled };
  }

  /** Tears the container down and invalidates every generation still in flight. */
  async dispose(): Promise<void> {
    this.starting = undefined;
    ++this.generation;
    await this.retire();
  }

  private async retire(): Promise<void> {
    if (this.retiring) return this.retiring;
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = undefined;
    const services = this.active;
    this.active = undefined;
    // A failed teardown must not leave the owner believing a dead container is live.
    if (!services) return;
    const closing = (async () => {
      try {
        unsubscribe?.();
      } finally {
        await services.dispose();
      }
    })();
    this.retiring = closing;
    try {
      await closing;
    } finally {
      this.retiring = undefined;
    }
  }
}
