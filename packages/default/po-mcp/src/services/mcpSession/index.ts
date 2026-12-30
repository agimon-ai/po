import type { PoHostRuntimeService } from '@agimon-ai/po-contract';
import type { ContextToolWarning } from '@agimon-ai/po-core/contextApi';
import type { McpStatusSnapshot } from '@agimon-ai/po-core/mcpStatus';
import type { PoOAuthRedirect } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { PoToolRestriction, PoToolRestrictionHandle, PoToolSurfaceService } from '@agimon-ai/po-core/toolSurface';
import type {
  McpClientManagerService,
  McpOutputSchemaWarning,
  McpServerStateChange,
  TokenStore,
} from '@agimon-ai/po-mcp-proxy';
import type { McpVault } from '@agimon-ai/po-vault';
import type { CallToolResult, ReadResourceResult } from '@modelcontextprotocol/server';
import { Cause, Effect, Exit, Logger } from 'effect';

import { PACKAGE_SOURCE } from '../../constants/piMcp';
import { McpSecretSupplyError } from '../../dataTypes/mcpSecretsErrors';
import { McpSessionStartupError } from '../../dataTypes/mcpSessionErrors';
import type { PoMcpResolvedToolSelection } from '../../schemas/mcpToolResolver';
import type { McpResourceView, McpServerView } from '../../types/mcp';
import type { McpConfigSource, McpSessionConfig } from '../../types/mcpConfig';
import type { McpSessionSignIn } from '../../types/webMcp';
import { buildMcpConfigGroups } from '../configSources';
import { readDirectToolFilter } from '../directToolsEnvironment';
import { checkedAppContent } from '../mcpApps';
import { type CatalogTool, isModelVisibleMcpTool, McpCatalog, normalizeMcpAppMetadata } from '../mcpCatalog';
import { createMcpPermit } from '../mcpConnections/permit';
import { mcpFailureKind } from '../mcpFailure';
import { publishFileParams } from '../mcpFileParams';
import type { McpFilePublisher } from '../mcpFileParams/type';
import { cachePathForHome, hubCallbackSink, type McpRuntimeOwner, readCatalogWithDiagnostics } from '../mcpRuntime';
import {
  createSecretResolver,
  isSecretName,
  isSecretValue,
  type McpSecretMiss,
  secretBindingOf,
  secretFingerprint,
  storeSecret,
} from '../mcpSecrets';
import { captureMcpAppResult, retainMcpAppResult, toHeadlessToolResult } from '../mcpTools';
import { sessionConfigFromEnvironment } from '../sessionConfig';
import type { SessionServerEntry } from '../sessionServers/type';
import { mcpToolRestriction } from '../toolVisibility';
import type { McpGrantPreview, VaultTokenStore } from '../vaultTokenStore';
import type { McpEngine } from '../workspaceEngine';
import type { McpSelection } from './selection';

/** Raised by anything needing a live container before one has been built. */
const RUNTIME_NOT_STARTED = 'The MCP runtime has not started yet.';
const NO_VAULT_DIAGNOSTIC =
  "Po's vault is not available, so MCP sign-ins last only until this session's MCP runtime restarts.";
const AUTHORIZATION_URL_NOT_READY = 'No authorization page is waiting for this MCP server.';

function canonicalJson(value: unknown): string {
  const normalize = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(normalize);
    if (typeof candidate !== 'object' || candidate === null) return candidate;
    return Object.fromEntries(
      Object.entries(candidate as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, normalize(child)]),
    );
  };
  return JSON.stringify(normalize(value));
}

export function mcpConfigurationFingerprint(configuration: McpSessionConfig): string {
  return canonicalJson({
    enabled: configuration.enabled ?? true,
    repoRoot: configuration.repoRoot,
    stagingDirectory: configuration.stagingDirectory,
    generatedConfigPath: configuration.generatedConfigPath,
    pluginConfigPaths: configuration.pluginConfigPaths ?? [],
    sources: configuration.sources ?? [],
    allowlist: {
      servers: [...(configuration.allowlist?.servers ?? [])].sort((left, right) => left.localeCompare(right)),
      proxy: [...(configuration.allowlist?.proxy ?? [])].sort((left, right) => left.localeCompare(right)),
    },
  });
}

function toolRegistrationFingerprint(tool: CatalogTool): string {
  return canonicalJson({
    serverName: tool.serverName,
    toolName: tool.toolName,
    inputSchema: tool.inputSchema,
    _meta: tool._meta,
  });
}

export interface McpSessionOptions {
  readonly engine?: McpEngine;
  readonly path: import('effect').Path.Path;
  readonly fs?: FileSystem | (() => FileSystem | undefined);
  readonly hostRuntime?: PoHostRuntimeService | (() => PoHostRuntimeService | undefined);
  readonly pool?: import('@agimon-ai/po-mcp-proxy').McpHttpPool;
  readonly proxyHost?: import('@agimon-ai/po-mcp-proxy').ProxyHostService;
  /** Automatically discover configured servers in the background when a pooled HTTP runtime starts. */
  readonly autoDiscover?: boolean;
  selection?: McpSelection;
  invocation?: PoInvocation['Service'];
  homeDirectory?: string;
  environment?: Record<string, string | undefined>;
  onStartupFailure?: (kind: string) => void;
  /** Queue detached startup for the next applied selection if the host is temporarily blocked. */
  deferBlockedStartup?: () => boolean;
  /** Surfaces an OAuth URL, opening it when an explicit authorization requested that. */
  onAuthorizationUrl?: (url: URL, serverName: string, options: { openBrowser: boolean }) => void | Promise<void>;
  /** Overrides the vault-backed store, for tests. */
  tokenStore?: TokenStore;
  /** The Po vault, when the host binds one. Read at each start so a late binding still lands. */
  vault?: () => McpVault | undefined;
  /** Publishes a file argument after consent. Without it, a tool with a file argument is refused. */
  publishFile?: McpFilePublisher;
  /** Owned by serverRuntime, so reload does not discard memory-only servers. */
  sessionServers?: () => ReadonlyMap<string, SessionServerEntry>;
  /** Reachable hub OAuth redirect surface, when remote access is active. */
  oauthRedirect?: () => PoOAuthRedirect | undefined;
  /** Optional warning logger; falls back to Effect logging through the invocation runtime. */
  logger?: { warn(message: string): void };
}

/**
 * The MCP picture for one Pi session.
 *
 * Install seeds the previous catalog before connecting, so Pi's first turn
 * already has its tools. Discovery runs under the session generation afterwards,
 * and each server folds into the active tool set as
 * it lands. Nothing on this path waits for a socket.
 */
export class McpSession {
  /** Created after session_start, never while Pi is importing extensions. */
  private runtime: McpRuntimeOwner | undefined;
  private catalog: McpCatalog;
  private groups: Awaited<ReturnType<typeof buildMcpConfigGroups>> = {
    shared: { configSources: [], serverNames: [] },
    sessionLocal: { configSources: [], serverNames: [] },
    droppedServers: [],
    diagnostics: [],
    serverScopes: {},
  };
  private readonly options: McpSessionOptions;
  /** Credential persistence used by the active runtime and explicit reauthorization. */
  private tokenStore: TokenStore | undefined;
  private vaultStore?: VaultTokenStore;
  private beforeDispatch?: (serverName: string, transport?: { readonly url: string }) => Promise<void>;
  private readonly grants = new Map<string, McpGrantPreview | null>();
  private readonly transports = new Map<string, { readonly url: string }>();

  private warn(message: string): void {
    if (this.options.logger) {
      this.options.logger.warn(message);
      return;
    }
    if (!this.options.invocation) return;
    void this.options.invocation
      .runExit(
        Effect.logWarning(message).pipe(
          Effect.updateService(
            Logger.CurrentLoggers,
            (loggers) => new Set([...loggers].filter((item) => item !== Logger.defaultLogger)),
          ),
        ),
      )
      .catch(() => undefined);
  }

  private checkGrant(name: string, latest: McpGrantPreview | null) {
    const expected = this.grants.get(name);
    if (expected !== undefined && canonicalJson(expected) !== canonicalJson(latest)) {
      this.options.selection?.invalidate();
      throw new Error('MCP sign-in changed. Start a new action.');
    }
  }

  private grantRead(generation: number) {
    return (name: string, url: string, grant: McpGrantPreview) => {
      if (generation !== this.lifecycleGeneration) throw new Error(RUNTIME_NOT_STARTED);
      // Check the SDK read too: a temporary override could vanish again before send.
      if (this.transports.get(name)?.url === url) this.checkGrant(name, grant);
    };
  }

  private grantCommitted(generation: number) {
    return (name: string, grant: McpGrantPreview, previous?: McpGrantPreview) => {
      if (generation !== this.lifecycleGeneration) return;
      // Refresh can advance only its own pin. Login requires a fresh SDK transport.
      if (previous && canonicalJson(previous) !== canonicalJson(this.grants.get(name) ?? null)) return;
      if (!previous) this.transports.delete(name);
      this.grants.set(name, grant);
      if (!previous && this.options.autoDiscover && !this.browserAuthorizationRequests.has(name)) {
        this.scheduleServerDiscovery(name, generation);
      }
    };
  }
  private readonly uncertain = new Map<string, 'refresh' | 'run'>();

  approvalTarget(serverName: string): McpSessionSignIn | undefined {
    const environmentId = this.options.selection?.environmentId();
    return environmentId ? { environmentId, grant: this.grants.get(serverName) ?? undefined } : undefined;
  }

  previewServers() {
    const manager = this.getClientManager();
    if (!manager || !this.vaultStore) return [];
    return Object.keys(this.groups.serverScopes).flatMap((name) => {
      const url = manager.getServerUrl?.(name);
      const key = this.vaultStore?.keyOf(name);
      return url && key ? [{ name, key, url }] : [];
    });
  }

  async previewSignIn(serverName: string) {
    const guard = this.beforeDispatch;
    const url = this.getClientManager()?.getServerUrl?.(serverName);
    const scope = this.groups.serverScopes[serverName];
    const store = this.vaultStore;
    if (!guard || !Object.hasOwn(this.groups.serverScopes, serverName)) return undefined;
    await guard(serverName);
    const environmentId = this.options.selection?.environmentId();
    if (!environmentId) return undefined;
    const grant = await this.previewGrant(serverName);
    const own = grant && grant.environmentId === environmentId;
    const fallback = own && url ? await store?.previewFallback(serverName, url) : undefined;
    await guard(serverName);
    const confirmation = own ? sha256(canonicalJson({ scope, serverName, url, grant, fallback })) : undefined;
    return { environmentId, grant, fallback, confirmation, uncertainty: this.uncertain.get(serverName) };
  }

  private async previewGrant(serverName: string) {
    const url = this.getClientManager()?.getServerUrl?.(serverName);
    if (!url || !this.vaultStore) return undefined;
    return this.vaultStore.preview(serverName, url);
  }
  /** Resources per server, listed on demand. Errors are never cached, so a retry re-dials. */
  private readonly resourceCache = new Map<string, readonly McpResourceView[]>();
  private readonly resourceReads = new Map<
    string,
    { read: Promise<readonly McpResourceView[]>; refresh: boolean; dialing: boolean }
  >();
  private controller?: AbortController;
  private get lifetime(): AbortController {
    return (this.controller ??= new AbortController());
  }
  private readonly fibers = new Set<Promise<void>>();
  private calls: ReturnType<typeof createMcpPermit>;
  private discovery: ReturnType<typeof createMcpPermit>;
  private retirement: Promise<void | { error: unknown }> | undefined;
  private readonly changeListeners = new Set<() => void>();
  /** Authorization URLs waiting to be opened, by server. */
  private readonly catalogsReady = new Map<string, Promise<void>>();
  private readonly serverStateRevisions = new Map<string, object>();
  private readonly authorizationUrls = new Map<string, string>();
  /** Fence delayed callbacks even if a later action has reopened the same server. */
  private readonly authorizationAttempts = new Map<string, symbol>();
  /** Servers whose explicit auth action should launch the browser when its URL arrives. */
  private readonly browserAuthorizationRequests = new Set<string>();
  /** Explicit session disconnects fence late discovery and stale tool invocations. */
  private readonly disconnectedServers = new Set<string>();
  /** `${vault:NAME}` references the last connection attempts could not resolve, by server then name. */
  private readonly secretMisses = new Map<string, Map<string, McpSecretMiss>>();
  /** Bounded, session-local diagnostics. Never tool-result values or cached credentials. */
  private outputSchemaWarnings: McpOutputSchemaWarning[] = [];
  /** Invalidates deferred startup work when a session reloads or shuts down. */
  private lifecycleGeneration = 0;
  private configurationFingerprint: string | undefined;
  private workspaceRoot: string | undefined;
  private executionCwd: string | undefined;
  /** Pi wrappers survive configuration changes because the host cannot unregister them. */
  private readonly retainedTools = new Map<string, CatalogTool>();
  private readonly registeredToolFingerprints = new Map<string, string>();
  private readonly historicallyOwnedNames = new Set<string>();
  private readonly incompatibleNames = new Set<string>();
  /** The session's slot in the tool surface, held only while a session fiber is up. */
  private toolRestriction: PoToolRestrictionHandle | undefined;
  private enabled = true;
  private startup: Promise<void> | undefined;

  private initialConfiguration(): McpSessionConfig {
    const configuration = sessionConfigFromEnvironment(this.options.environment ?? {});
    if (!configuration) throw new Error('MCP session configuration must be supplied by the host.');
    return configuration;
  }

  /** Resolved per tool call, so a registration outlives the container it was made under. */
  readonly getClientManager = (): McpClientManagerService | undefined => this.runtime?.getServices()?.clientManager;

  constructor(options: McpSessionOptions) {
    this.options = options;
    this.calls = createMcpPermit(16, options.invocation);
    this.discovery = createMcpPermit(8, options.invocation);
    this.catalog = this.createCatalog();
  }

  /**
   * Puts this session's tool visibility under the Po tool surface.
   *
   * Registering applies the current restriction immediately, which is the first
   * point the session can express that nothing has connected yet: the surface
   * only exists once a session fiber is up, while the cached tools were
   * registered back at install. Dropping the handle restores every wrapper, so
   * nothing here keeps a snapshot of the tool list.
   */
  bindToolSurface(surface: PoToolSurfaceService): () => void {
    const handle = surface.register({ source: PACKAGE_SOURCE, restrict: this.currentRestriction() });
    this.toolRestriction = handle;
    return () => {
      if (this.toolRestriction !== handle) return;
      this.toolRestriction = undefined;
      handle.dispose();
    };
  }

  private createCatalog(): McpCatalog {
    return new McpCatalog(readDirectToolFilter(this.options.environment), this.options.engine);
  }

  /**
   * Registers the cached catalog with Pi. Runs at extension install.
   *
   * Returns the servers it seeded, so a caller can report what the session started
   * with before anything connected.
   */
  async install(configuration: McpSessionConfig = this.initialConfiguration()): Promise<McpStatusSnapshot> {
    const generation = this.retire();
    // An explicitly empty projection cannot use the retiring transport. Publish
    // withdrawal immediately; start, reconfigure and dispose still join teardown.
    if (this.retirement && configuration.sources?.length !== 0) await this.drainRetirement();
    if (generation !== this.lifecycleGeneration) return this.catalog.toSnapshot();
    await this.bindConfiguration(configuration);
    if (generation !== this.lifecycleGeneration) return this.catalog.toSnapshot();
    this.executionCwd = configuration.repoRoot;
    this.emitChange();
    return this.catalog.toSnapshot();
  }

  /** Replaces the complete MCP projection and retires the previous live owner. */
  async reconfigure(
    configuration: McpSessionConfig,
    executionCwd = configuration.repoRoot,
    workspaceRoot = configuration.repoRoot,
  ): Promise<void> {
    const fingerprint = mcpConfigurationFingerprint(configuration);
    if (
      !this.retirement &&
      fingerprint === this.configurationFingerprint &&
      executionCwd === this.executionCwd &&
      workspaceRoot === this.workspaceRoot
    ) {
      if (!this.runtime?.getServices()) this.startDetached();
      return;
    }

    const generation = this.retire();
    if (this.retirement) await this.drainRetirement();
    if (generation !== this.lifecycleGeneration) return;
    await this.bindConfiguration(configuration);
    if (generation !== this.lifecycleGeneration) return;
    this.executionCwd = executionCwd;
    this.workspaceRoot = workspaceRoot;
    this.emitChange();
    this.updateToolVisibility();
    this.startDetached();
  }

  private async bindConfiguration(configuration: McpSessionConfig): Promise<void> {
    const generation = this.lifecycleGeneration;
    const fs = typeof this.options.fs === 'function' ? this.options.fs() : this.options.fs;
    const hostRuntime =
      typeof this.options.hostRuntime === 'function' ? this.options.hostRuntime() : this.options.hostRuntime;
    const groups = await buildMcpConfigGroups(
      {
        ...configuration,
        // A plugin's unset `${VAR}` keys are then read from Vault, as on the plugin's page.
        ...(this.options.environment ? { environment: this.options.environment } : {}),
      },
      this.options.path,
      fs,
    );
    if (generation !== this.lifecycleGeneration) return;
    const home =
      this.options.homeDirectory ??
      this.options.environment?.HOME ??
      this.options.environment?.USERPROFILE ??
      hostRuntime?.homeDirectory;
    const cached =
      this.options.selection || !home || !fs
        ? { servers: [] }
        : await readCatalogWithDiagnostics(
            [...groups.sessionLocal.configSources, ...groups.shared.configSources],
            cachePathForHome(home, this.options.path),
            groups.diagnostics,
            fs,
          );
    if (generation !== this.lifecycleGeneration) return;
    this.workspaceRoot = configuration.repoRoot;
    this.configurationFingerprint = mcpConfigurationFingerprint(configuration);
    this.groups = groups;
    this.enabled = configuration.enabled !== false;
    this.catalog = this.createCatalog();
    // Po embeds the client runtime, so upstreams referenced by a proxy wrapper
    // remain individual servers in the catalog rather than collapsing into it.
    const configuredServers = [
      ...new Set([...this.groups.sessionLocal.serverNames, ...this.groups.shared.serverNames]),
    ];
    this.catalog.seed(cached, configuredServers);
    this.retainDisconnectedServers();
    for (const diagnostic of this.groups.diagnostics) this.catalog.addDiagnostic(diagnostic);
    this.trackTools(this.catalog.allTools());
  }

  private trackTools(tools: readonly CatalogTool[]): void {
    for (const tool of tools) {
      const fingerprint = toolRegistrationFingerprint(tool);
      const registered = this.registeredToolFingerprints.get(tool.piName);
      this.historicallyOwnedNames.add(tool.piName);
      if (registered === undefined) {
        this.registeredToolFingerprints.set(tool.piName, fingerprint);
        this.incompatibleNames.delete(tool.piName);
        this.retainedTools.set(tool.piName, tool);
        continue;
      }
      if (registered === fingerprint) {
        this.incompatibleNames.delete(tool.piName);
        continue;
      }
      this.incompatibleNames.add(tool.piName);
      this.catalog.addDiagnostic(
        `MCP tool "${tool.piName}" changed identity, App metadata, or input schema and is hidden until Pi is relaunched.`,
      );
    }
  }

  /** Tools the session currently permits on both local and remote surfaces. */
  activeToolDefinitions(): readonly CatalogTool[] {
    const active = new Set(this.catalog.activeToolNames());
    // Retain Pi's declaration identity while publishing current remote metadata.
    return this.toolDefinitions().flatMap((tool) => {
      const current = this.catalog.findTool(tool.piName);
      return active.has(tool.piName) && current !== undefined ? [current] : [];
    });
  }

  toolDefinitions(): readonly CatalogTool[] {
    return [...this.retainedTools.values()].filter(
      (tool) =>
        this.catalog.findTool(tool.piName) !== undefined &&
        !this.incompatibleNames.has(tool.piName) &&
        !this.disconnectedServers.has(tool.serverName),
    );
  }

  isToolAvailable(registeredTool: CatalogTool): boolean {
    if (
      this.disconnectedServers.has(registeredTool.serverName) ||
      !this.catalog.activeToolNames().includes(registeredTool.piName)
    )
      return false;
    const current = this.catalog.findTool(registeredTool.piName);
    if (current === registeredTool) return true;
    return (
      current !== undefined && toolRegistrationFingerprint(current) === toolRegistrationFingerprint(registeredTool)
    );
  }

  get toolGeneration(): number {
    return this.lifecycleGeneration;
  }

  /** Capture a declaration's runtime, so retired wrappers cannot reach a same-name replacement. */
  bindToolInvocation(tool: CatalogTool) {
    const generation = this.lifecycleGeneration;
    return async (parameters: Record<string, unknown>, signal?: AbortSignal) => {
      if (generation !== this.lifecycleGeneration || !this.isToolAvailable(tool))
        throw new Error(`MCP tool ${tool.piName} is no longer available in the current session configuration.`);
      return toHeadlessToolResult(tool, await this.callTool(tool, parameters, signal));
    };
  }

  /** Executes through this session's existing manager, never a remote replacement runtime. */
  async invokeTool(
    name: string,
    parameters: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<import('@agimon-ai/po-core/headless').PoHeadlessToolResult> {
    const tool = this.activeToolDefinitions().find((candidate) => candidate.piName === name);
    if (!tool || !this.isToolAvailable(tool))
      throw new Error(`MCP tool ${name} is not available in the current session configuration.`);
    return this.bindToolInvocation(tool)(parameters, signal);
  }

  /** Shared raw execution for Pi and headless, before their distinct result conventions. */
  async callTool(
    tool: CatalogTool,
    parameters: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const name = tool.piName;
    if (!this.isToolAvailable(tool))
      throw new Error(`MCP tool ${name} is not available in the current session configuration.`);
    const runtime = this.runtime;
    const services = runtime?.getServices();
    if (!runtime || !services) throw new Error(RUNTIME_NOT_STARTED);
    const selectionGuard = this.options.selection?.capture();
    signal?.throwIfAborted();
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    return this.calls(signal, async () => {
      if (selectionGuard) await selectionGuard();
      signal?.throwIfAborted();
      if (!runtime.isCurrent(services) || !this.isToolAvailable(tool)) throw new Error(RUNTIME_NOT_STARTED);
      // Shared before dialling, so a refused or declined file never reaches the server.
      const { publishFile } = this.options;
      const files = await publishFileParams(
        tool,
        parameters,
        publishFile && ((path) => publishFile(path, tool, signal)),
      );
      try {
        signal?.throwIfAborted();
        if (selectionGuard) await selectionGuard();
        signal?.throwIfAborted();
        const connection = await services.clientManager.ensureConnected(tool.serverName);
        if (this.beforeDispatch) await this.beforeDispatch(tool.serverName);
        signal?.throwIfAborted();
        if (!runtime.isCurrent(services) || !this.isToolAvailable(tool))
          throw new Error(`MCP tool ${name} is no longer available in the current session configuration.`);
        const timeout = services.clientManager.getServerRequestTimeout(tool.serverName);
        this.clearToolWarnings(tool.serverName, 'tools/call', tool.toolName);
        let snapshot: ReturnType<typeof captureMcpAppResult>;
        const result = await connection
          .callTool(tool.toolName, files.outbound, {
            ...(timeout === undefined ? {} : { timeout }),
            signal,
            onResult: (original) => {
              snapshot = captureMcpAppResult(tool, original);
            },
          })
          .catch((error: unknown) => {
            if (runtime.isCurrent(services)) {
              this.uncertain.set(tool.serverName, 'run');
              this.emitChange();
            }
            throw error;
          });
        signal?.throwIfAborted();
        if (selectionGuard) await selectionGuard();
        signal?.throwIfAborted();
        if (!runtime.isCurrent(services) || !this.isToolAvailable(tool))
          throw new Error(`MCP tool ${name} is no longer available in the current session configuration.`);
        retainMcpAppResult(result, snapshot);
        return result;
      } finally {
        files.release();
      }
    });
  }

  /**
   * What this extension hides right now.
   *
   * Rebuilt from scratch every time, so a server that failed drops out and one
   * that reconnected comes back.
   */
  private currentRestriction(): PoToolRestriction {
    const unavailable = new Set(this.incompatibleNames);
    for (const tool of this.catalog.allTools()) {
      if (this.disconnectedServers.has(tool.serverName)) unavailable.add(tool.piName);
    }
    return mcpToolRestriction(this.catalog, this.historicallyOwnedNames, unavailable);
  }

  private updateToolVisibility(): void {
    this.toolRestriction?.update(this.currentRestriction());
  }

  private startDetached(): void {
    if (this.startup) return;
    const startup = this.startRuntime(undefined, undefined, true);
    const generation = this.lifecycleGeneration;
    const fiber = startup
      .catch((error: unknown) => {
        if (generation !== this.lifecycleGeneration) return;
        const kind = mcpFailureKind(error);
        this.catalog.addDiagnostic('Could not start the MCP runtime: ' + kind);
        this.options.onStartupFailure?.(kind);
        this.emitChange();
      })
      .finally(() => this.fibers.delete(fiber));
    this.fibers.add(fiber);
  }

  /** Mounted callbacks run in the host generation. Standalone sessions use the same bounded queues. */
  private background(tasks: Array<() => Promise<void>>): Promise<void> {
    if (!tasks.length) return Promise.resolve();
    const { signal } = this.lifetime;
    const { invocation } = this.options;
    if (invocation) {
      const program = Effect.forEach(tasks, (task) => Effect.promise(task), { concurrency: 8, discard: true });
      const fiber = invocation
        .runExit(program, { signal })
        .then((exit) => {
          if (signal.aborted || Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return;
          this.catalog.addDiagnostic('MCP background operation failed.');
          this.emitChange();
        })
        .finally(() => this.fibers.delete(fiber));
      this.fibers.add(fiber);
      return fiber;
    } else {
      return Promise.all(tasks.map((task) => task())).then(() => undefined);
    }
  }

  /**
   * Starts connecting. Never awaited on Pi's critical path.
   *
   * Resolves once the container exists, not once servers are reachable. A start
   * that a newer generation superseded resolves to nothing and registers nothing.
   */
  start(): Promise<void> {
    return this.startRuntime();
  }

  private startRuntime(attaching?: string, guard = this.options.selection?.capture(), detached = false): Promise<void> {
    if (this.startup) return this.startup;
    if (!this.enabled) return Promise.resolve();
    const generation = this.nextGeneration();
    const start = () =>
      this.startOnce(generation, attaching, guard, detached ? this.options.deferBlockedStartup : undefined);
    // Admit the work itself, not just the waiter observing an already running startup promise.
    const invocation = detached && this.options.invocation;
    const work = invocation
      ? invocation
          .runExit(Effect.tryPromise({ try: start, catch: (cause) => new McpSessionStartupError({ cause }) }), {
            signal: this.lifetime.signal,
            detached: true,
          })
          .then((exit) => {
            if (Exit.isFailure(exit)) {
              const error = Cause.squash(exit.cause);
              throw error instanceof McpSessionStartupError ? error.cause : error;
            }
          })
      : start();
    const startup = work.finally(() => {
      if (this.startup === startup) this.startup = undefined;
    });
    this.startup = startup;
    return startup;
  }

  private refreshUncertain(generation: number) {
    return (name: string) => {
      if (generation !== this.lifecycleGeneration) return;
      this.uncertain.set(name, 'refresh');
      this.emitChange();
    };
  }

  private async startOnce(
    generation: number,
    attaching?: string,
    guard?: () => Promise<void>,
    deferBlocked?: () => boolean,
  ): Promise<void> {
    if (generation !== this.lifecycleGeneration) return;
    if (this.retirement) await this.drainRetirement();
    if (generation !== this.lifecycleGeneration) return;
    this.retainDisconnectedServers();
    this.secretMisses.clear();
    this.outputSchemaWarnings = [];
    this.emitChange();
    // Explicit disabled and empty Po projections must not instantiate any
    // runtime collaborator, including the vault-backed token store.
    if (this.configuredServerNames().length === 0) return;
    const [{ MemoryTokenStore }, { McpRuntimeOwner }, { VaultTokenStore }] = await Promise.all([
      import('@agimon-ai/po-mcp-proxy'),
      import('../mcpRuntime'),
      import('../vaultTokenStore'),
    ]);
    if (generation !== this.lifecycleGeneration) return;
    this.runtime ??= new McpRuntimeOwner(this.options.invocation);
    const runtime = this.runtime;
    const configSources = this.configSources();
    const selection = this.options.selection;

    const assertActive = async () => {
      if (guard) await guard();
      if (generation !== this.lifecycleGeneration) throw new Error(RUNTIME_NOT_STARTED);
    };
    if (guard) {
      try {
        await assertActive();
      } catch (error) {
        // Only the initial environment read may defer. Never replay a connection or tool action.
        if (generation === this.lifecycleGeneration && deferBlocked?.()) return;
        throw error;
      }
    }
    const secrets = new Map<string, Map<string, string>>();
    const seen = new WeakSet<object>();
    this.beforeDispatch = guard
      ? async (name, transport) => {
          if (generation !== this.lifecycleGeneration) throw new Error(RUNTIME_NOT_STARTED);
          for (const [key, fingerprint] of secrets.get(name) ?? []) {
            const record = await this.options.vault?.()?.secrets.get(key);
            if (generation !== this.lifecycleGeneration) throw new Error(RUNTIME_NOT_STARTED);
            if (!record || secretFingerprint(record) !== fingerprint) {
              selection?.invalidate();
              throw new Error('MCP secret changed. Start a new action.');
            }
          }
          const url = transport?.url ?? this.transports.get(name)?.url;
          if (url && this.vaultStore?.keyOf(name)) {
            const latest = (await this.vaultStore.preview(name, url)) ?? null;
            await assertActive();

            if (transport && seen.has(transport) && this.transports.get(name) !== transport)
              throw new Error(RUNTIME_NOT_STARTED);
            this.checkGrant(name, latest);
            if (transport) {
              seen.add(transport);
              this.transports.set(name, transport);
              this.grants.set(name, latest);
            }
            return;
          }
          await assertActive();
        }
      : undefined;
    let tokenStore: TokenStore;
    if (configSources.length === 0) tokenStore = new MemoryTokenStore();
    else if (this.options.tokenStore) tokenStore = this.options.tokenStore;
    else {
      const vault = this.options.vault?.();
      if (vault) {
        this.vaultStore = new VaultTokenStore(vault, this.groups.serverScopes, {
          assertActive,
          invocation: this.options.invocation,
          onRead: this.grantRead(generation),
          onCommit: this.grantCommitted(generation),
          onRefreshUncertain: this.refreshUncertain(generation),
        });
        tokenStore = this.vaultStore;
      } else {
        tokenStore = new MemoryTokenStore();
        this.catalog.addDiagnostic(NO_VAULT_DIAGNOSTIC);
      }
    }
    this.tokenStore = tokenStore;
    const redirect = this.options.oauthRedirect?.();
    const hostRuntime =
      typeof this.options.hostRuntime === 'function' ? this.options.hostRuntime() : this.options.hostRuntime;
    await runtime.start({
      host: this.options.proxyHost,
      hostRuntime,
      lazy: !!this.options.pool,
      sharedHttp:
        this.options.pool &&
        this.vaultStore?.sharing(this.options.pool, selection?.environmentId(), this.groups.serverOrigins),
      allowEmpty: (this.options.sessionServers?.().size ?? 0) > 0,
      configSources,
      workspaceRoot: this.workspaceRoot,
      executionCwd: this.executionCwd,
      path: this.options.path,
      homeDirectory: this.options.homeDirectory,
      environment: this.options.environment,
      tokenStore,
      beforeDispatch: this.beforeDispatch,
      ...(redirect ? { callbackServer: hubCallbackSink(redirect) } : {}),
      resolveSecret: async (target) => {
        await assertActive();
        const value = await createSecretResolver({
          vault: () => this.options.vault?.(),
          scopeOf: (serverName) =>
            Object.hasOwn(this.groups.serverScopes, serverName) ? this.groups.serverScopes[serverName] : undefined,
          onMissing: (miss) => this.recordSecretMiss(miss, generation),
          onResolved(name, key, fingerprint) {
            const entries = secrets.get(name) ?? new Map<string, string>();
            entries.set(key, fingerprint);
            secrets.set(name, entries);
          },
        })(target);
        await assertActive();
        return value;
      },
      resolveUrlCredentials: async (target) => {
        target.signal?.throwIfAborted();
        if (generation !== this.lifecycleGeneration || this.hasConfiguredServer(target.serverName)) return undefined;
        const entry = this.options.sessionServers?.().get(target.serverName);
        const key = entry?.apiKey;
        if (
          !entry ||
          !key ||
          entry.config.transport !== target.transport ||
          !('url' in entry.config.config) ||
          entry.config.config.url !== target.url ||
          canonicalJson(key.auth) !== canonicalJson(target.auth)
        )
          return undefined;
        return key.auth.mode === 'bearer' ? { Authorization: `Bearer ${key.value}` } : { [key.auth.name]: key.value };
      },
      onAuthorizationUrl: (url, serverName) => this.onAuthorizationUrl(url, serverName, generation),
      onServerStateChange: (change) => this.onServerStateChange(change, generation),
      onOutputSchemaWarning: (warning) => {
        if (
          generation !== this.lifecycleGeneration ||
          this.disconnectedServers.has(warning.serverName) ||
          !this.configuredServerNames().includes(warning.serverName)
        )
          return;
        if (this.outputSchemaWarnings.length >= 64) return;
        if (this.outputSchemaWarnings.some((current) => canonicalJson(current) === canonicalJson(warning))) return;
        this.outputSchemaWarnings.push(warning);
        this.emitChange();
      },
    });
    // Shutdown can land while the proxy package or token store is loading. Make
    // sure that late container cannot survive and mutate a closed Pi session.
    if (generation !== this.lifecycleGeneration) {
      await runtime.dispose();
      return;
    }
    const manager = this.getClientManager();
    if (!manager) return;
    const { signal } = this.lifetime;
    const tasks: Array<() => Promise<void>> = [];
    // A server the person disconnected stays closed across reloads until they reconnect it.
    for (const name of this.disconnectedServers) {
      if (!this.hasConfiguredServer(name)) continue;
      tasks.push(async () => {
        try {
          await this.discovery(signal, () => manager.disconnectServer(name));
        } catch (error) {
          if (generation !== this.lifecycleGeneration) return;
          this.catalog.addDiagnostic(
            `Could not keep MCP server "${name}" disconnected: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.emitChange();
        }
      });
    }
    for (const [name, entry] of this.options.sessionServers?.() ?? []) {
      if (this.hasConfiguredServer(name)) {
        this.catalog.addDiagnostic(
          `Session-only MCP server "${name}" conflicts with configuration and was not replayed.`,
        );
        continue;
      }
      // OAuth may wait for the person. Replay without blocking the runtime transition.
      if (name === attaching) continue;
      tasks.push(async () => {
        try {
          await this.discovery(signal, async () => {
            if (this.options.sessionServers?.().get(name) !== entry || this.disconnectedServers.has(name)) return;
            await manager.connectToServer(name, entry.config, {
              tokenStore: entry.tokenStore,
              signal,
              ...(entry.localOnly ? { localOnly: true } : {}),
            });
          });
        } catch (error) {
          if (generation !== this.lifecycleGeneration || this.options.sessionServers?.().get(name) !== entry) return;
          this.catalog.addDiagnostic(
            'Could not replay session-only MCP server "' +
              name +
              '": ' +
              (error instanceof Error ? error.message : String(error)),
          );
          this.emitChange();
        }
      });
    }
    if (this.options.pool && this.options.autoDiscover) {
      for (const name of this.availableServers()) {
        tasks.push(() => this.discoverConfiguredServer(name, manager, signal, generation));
      }
    }
    void this.background(tasks);
  }

  /**
   * Records the URL a flow is waiting on, then passes it to the host.
   *
   * Kept here because the status panel a user starts the flow from is where the
   * link is shown; hosts do not repeat it in the transcript. Host work is
   * detached so a failed desktop browser launch never cancels a still-usable OAuth
   * callback; the overlay retains a clickable fallback and a retry action.
   */
  private onAuthorizationUrl(url: URL, serverName: string, generation: number): void {
    if (generation !== this.lifecycleGeneration || this.disconnectedServers.has(serverName)) return;
    this.authorizationUrls.set(serverName, url.toString());
    this.emitChange();
    const openBrowser = this.browserAuthorizationRequests.has(serverName);
    void this.background([
      async () => {
        try {
          await Promise.resolve();
          if (generation !== this.lifecycleGeneration || this.disconnectedServers.has(serverName)) return;
          await this.options.onAuthorizationUrl?.(url, serverName, { openBrowser });
        } catch (error) {
          if (generation !== this.lifecycleGeneration) return;
          const detail = error instanceof Error ? error.message : String(error);
          this.catalog.addDiagnostic(`Could not open authorization page for "${serverName}": ${detail}`);
          this.emitChange();
        }
      },
    ]);
  }

  private recordSecretMiss(miss: McpSecretMiss, generation: number): void {
    if (generation !== this.lifecycleGeneration) return;
    const misses = this.secretMisses.get(miss.serverName) ?? new Map<string, McpSecretMiss>();
    misses.set(miss.name, miss);
    this.secretMisses.set(miss.serverName, misses);
    this.emitChange();
  }

  /** Names of the `${vault:NAME}` secrets one server is waiting for. Names only, never values. */
  missingSecrets(serverName: string): string[] {
    return [...(this.secretMisses.get(serverName)?.keys() ?? [])].sort((left, right) => left.localeCompare(right));
  }

  /**
   * Stores a secret the session reported missing, then reconnects its server.
   *
   * Only a recorded miss is accepted, and the destination it is bound to comes from that miss, so
   * a caller can neither write an arbitrary vault entry nor point a secret at a new destination.
   */
  async supplySecret(serverName: string, name: string, value: string): Promise<void> {
    if (!isSecretName(name) || !isSecretValue(value))
      throw new McpSecretSupplyError({ status: 400, message: 'Enter the secret as one line.' });
    const miss = this.secretMisses.get(serverName)?.get(name);
    const scope = Object.hasOwn(this.groups.serverScopes, serverName)
      ? this.groups.serverScopes[serverName]
      : undefined;
    const boundTo = miss && secretBindingOf(miss);
    if (!miss || scope === undefined || !boundTo)
      throw new McpSecretSupplyError({ status: 404, message: 'This server is not waiting for that secret.' });
    const vault = this.options.vault?.();
    if (!vault)
      throw new McpSecretSupplyError({
        status: 503,
        message: "Po's vault is unavailable, so the secret cannot be saved.",
      });
    const generation = this.lifecycleGeneration;
    try {
      if (this.beforeDispatch) await this.beforeDispatch(serverName);
      await storeSecret(vault, scope, { name, value, boundTo });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'unavailable')
        throw new McpSecretSupplyError({
          status: 503,
          message: "Po's vault is unavailable, so the secret cannot be saved.",
        });
      throw new McpSecretSupplyError({ status: 400, message: 'Po could not save that secret.' });
    }
    if (generation !== this.lifecycleGeneration) return;
    this.secretMisses.get(serverName)?.delete(name);
    if (this.secretMisses.get(serverName)?.size === 0) this.secretMisses.delete(serverName);
    this.emitChange();
    const clientManager = this.getClientManager();
    if (!clientManager) return;
    this.disconnectedServers.delete(serverName);
    this.invalidateResources(serverName);
    await clientManager.disconnectServer(serverName);
    if (generation !== this.lifecycleGeneration) return;
    // The secret is saved even if reconnect fails. Do not ask the user to submit it again.
    try {
      await clientManager.ensureConnected(serverName);
    } catch (error) {
      const kind = mcpFailureKind(error);
      if (generation !== this.lifecycleGeneration || this.disconnectedServers.has(serverName)) {
        this.warn(`Could not reconnect to retired MCP server "${serverName}" after saving its secret: ${kind}`);
        return;
      }
      this.catalog.addDiagnostic(`Could not reconnect to MCP server "${serverName}" after saving its secret: ${kind}`);
      this.emitChange();
    }
  }

  /** Ordered layers for the one in-process client container. */
  private configSources(): McpConfigSource[] {
    return [...this.groups.sessionLocal.configSources, ...this.groups.shared.configSources];
  }

  availableServers(): string[] {
    return this.enabled
      ? this.configuredServerNames().filter(
          (name) => this.hasConfiguredServer(name) && !this.disconnectedServers.has(name),
        )
      : [];
  }

  private async discoverConfiguredServer(
    name: string,
    manager: McpClientManagerService,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    try {
      await this.discovery(signal, async () => {
        if (
          generation !== this.lifecycleGeneration ||
          signal.aborted ||
          manager !== this.getClientManager() ||
          this.disconnectedServers.has(name) ||
          !this.hasConfiguredServer(name)
        )
          return;
        await manager.ensureConnected(name);
      });
      // Catalog publication acquires the same permit. Release the dial slot before waiting for it.
      if (generation === this.lifecycleGeneration && !signal.aborted) await this.catalogsReady.get(name);
    } catch (error) {
      if (generation !== this.lifecycleGeneration || signal.aborted || this.disconnectedServers.has(name)) return;
      const state = this.catalog.toSnapshot().servers.find((server) => server.name === name)?.state;
      if (state === 'needs-auth' || state === 'failed' || state === 'connected') return;
      this.catalog.addDiagnostic(`Could not discover MCP server "${name}": ${mcpFailureKind(error)}.`);
      this.emitChange();
    }
  }

  private scheduleServerDiscovery(name: string, generation: number): void {
    const manager = this.getClientManager();
    if (!manager || generation !== this.lifecycleGeneration || !this.availableServers().includes(name)) return;
    const state = this.catalog.toSnapshot().servers.find((server) => server.name === name)?.state;
    if (state === 'connected' || state === 'connecting') return;
    void this.background([() => this.discoverConfiguredServer(name, manager, this.lifetime.signal, generation)]);
  }

  async discoverServer(name: string, options?: { readonly refresh?: boolean }): Promise<void> {
    const guard = this.options.selection?.capture();
    const { signal } = this.lifetime;
    await this.startup;
    await guard?.();
    signal.throwIfAborted();
    if (!this.availableServers().includes(name)) throw new Error('MCP server is unavailable in this session.');
    const manager = this.getClientManager();
    if (!manager) throw new Error(RUNTIME_NOT_STARTED);
    const generation = this.lifecycleGeneration;
    const wasConnected =
      this.catalog.toSnapshot().servers.find((server) => server.name === name)?.state === 'connected';
    const connection = await manager.ensureConnected(name);
    await this.catalogsReady.get(name);
    if (options?.refresh && wasConnected) {
      const revision = {};
      this.serverStateRevisions.set(name, revision);
      let error: string | undefined;
      const tools = await this.discovery(signal, async () => {
        if (
          generation !== this.lifecycleGeneration ||
          this.serverStateRevisions.get(name) !== revision ||
          this.disconnectedServers.has(name)
        )
          return [];
        await this.beforeDispatch?.(name);
        signal.throwIfAborted();
        if (this.serverStateRevisions.get(name) !== revision) return [];
        return connection.listTools();
      }).catch(() => {
        error = 'Could not discover tools for MCP server "' + name + '".';
        return [];
      });
      await guard?.();
      signal.throwIfAborted();
      if (
        generation !== this.lifecycleGeneration ||
        this.serverStateRevisions.get(name) !== revision ||
        manager !== this.getClientManager() ||
        !this.availableServers().includes(name)
      )
        throw new Error('MCP session changed.');
      if (error) this.catalog.addDiagnostic(error);
      this.catalog.applyStateChange(
        error ? { serverName: name, state: 'connected', error } : { serverName: name, state: 'connected' },
        tools,
      );
      this.trackTools(this.catalog.allTools());
      this.emitChange();
      this.updateToolVisibility();
      return;
    }
    await guard?.();
    signal.throwIfAborted();
    if (manager !== this.getClientManager() || !this.availableServers().includes(name))
      throw new Error('MCP session changed.');
  }

  hasConfiguredServer(name: string): boolean {
    return this.groups.sessionLocal.serverNames.includes(name) || this.groups.shared.serverNames.includes(name);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Keeps an explicit disconnect or unauthorize across reloads and restarts of the runtime.
   * Only `/mcp auth`, a supplied secret or a session-server connect clears it; a server no
   * longer configured is forgotten. Its catalog entry reports `closed` so its tools stay hidden.
   */
  private retainDisconnectedServers(): void {
    // A disabled projection, such as the empty install between reloads, configures nothing yet.
    if (!this.enabled) return;
    const configured = new Set(this.configuredServerNames());
    // Deleting the current entry while iterating a Set is safe.
    for (const name of this.disconnectedServers) {
      if (!configured.has(name)) this.disconnectedServers.delete(name);
      else this.catalog.applyStateChange({ serverName: name, state: 'closed' }, []);
    }
  }

  /** Servers the person closed in this session, so the runtime can save them with the session. */
  disconnectedServerNames(): string[] {
    return [...this.disconnectedServers].sort((left, right) => left.localeCompare(right));
  }

  /** Closes saved disconnects again after a restart, before their servers connect. */
  restoreDisconnected(names: readonly string[]): void {
    for (const name of names) this.disconnectedServers.add(name);
  }

  private configuredServerNames(): string[] {
    return [
      ...new Set([
        ...this.groups.sessionLocal.serverNames,
        ...this.groups.shared.serverNames,
        ...(this.options.sessionServers?.().keys() ?? []),
      ]),
    ];
  }

  async connectSessionServer(name: string, entry: SessionServerEntry, signal: AbortSignal): Promise<void> {
    const selectionGuard = this.options.selection?.capture();
    signal.throwIfAborted();
    if (!this.enabled) throw new Error('MCP is disabled for this session.');
    if (selectionGuard) await selectionGuard();
    signal.throwIfAborted();
    if (!this.getClientManager()) await this.startRuntime(name, selectionGuard);
    signal.throwIfAborted();
    if (this.hasConfiguredServer(name)) throw new Error(`MCP server name is already in use: ${name}`);
    const manager = this.getClientManager();
    if (!manager) throw new Error(RUNTIME_NOT_STARTED);
    this.disconnectedServers.delete(name);
    this.invalidateResources(name);
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    if (selectionGuard) await selectionGuard();
    signal.throwIfAborted();
    await manager.connectToServer(name, entry.config, {
      tokenStore: entry.tokenStore,
      signal,
      ...(entry.localOnly ? { localOnly: true } : {}),
    });
    signal.throwIfAborted();
    if (selectionGuard) await selectionGuard();
    signal.throwIfAborted();
    const connection = await manager.ensureConnected(name);
    const tools = await connection.listTools();
    signal.throwIfAborted();
    if (selectionGuard) await selectionGuard();
    signal.throwIfAborted();
    if (manager !== this.getClientManager() || this.options.sessionServers?.().get(name) !== entry)
      throw new Error('This MCP session connection has been retired.');
    this.catalog.applyStateChange({ serverName: name, state: 'connected' }, tools);
    this.trackTools(this.catalog.allTools());
    this.emitChange();
    this.updateToolVisibility();
  }

  async removeSessionServer(name: string): Promise<void> {
    // A reload may have admitted a configured server under the same name.
    if (this.hasConfiguredServer(name)) return;
    this.disconnectedServers.add(name);
    this.authorizationUrls.delete(name);
    this.invalidateResources(name);
    this.catalog.remove(name);
    this.emitChange();
    this.updateToolVisibility();
    await this.getClientManager()?.removeServer(name);
  }

  /** Closes only this session's connection. Saved OAuth credentials are untouched. */
  async disconnect(serverName: string): Promise<void> {
    if (!this.configuredServerNames().includes(serverName)) throw new Error(`Unknown MCP server: ${serverName}`);
    this.authorizationAttempts.delete(serverName);
    const clientManager = this.getClientManager();
    if (!clientManager && !this.startup) throw new Error(RUNTIME_NOT_STARTED);
    const generation = this.lifecycleGeneration;
    this.disconnectedServers.add(serverName);
    this.invalidateResources(serverName);
    try {
      if (clientManager) await clientManager.disconnectServer(serverName);
    } catch (error) {
      if (generation === this.lifecycleGeneration) this.disconnectedServers.delete(serverName);
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    if (generation !== this.lifecycleGeneration) return;
    this.transports.delete(serverName);
    this.grants.delete(serverName);
    this.clearToolWarnings(serverName);
    this.invalidateResources(serverName);
    this.authorizationUrls.delete(serverName);
    this.browserAuthorizationRequests.delete(serverName);
    this.catalog.applyStateChange({ serverName, state: 'closed' }, []);
    this.emitChange();
    this.updateToolVisibility();
  }

  /** Disconnects only this session, then clears the scoped OAuth entry without removing configuration. */
  async unauthorize(serverName: string, confirmation?: string): Promise<void> {
    if (!this.getClientManager()) throw new Error(RUNTIME_NOT_STARTED);
    const generation = this.lifecycleGeneration;
    const tokenStore =
      (!this.hasConfiguredServer(serverName) && this.options.sessionServers?.().get(serverName)?.tokenStore) ||
      this.tokenStore;
    const store = this.vaultStore;
    const url = store && this.getClientManager()?.getServerUrl?.(serverName);
    const scoped = store && Object.hasOwn(this.groups.serverScopes, serverName);
    const preview = scoped && confirmation ? await this.previewSignIn(serverName) : undefined;
    if ((scoped || confirmation !== undefined) && (!preview?.confirmation || preview.confirmation !== confirmation))
      throw new Error('Review this sign-in before removing it.');
    if (generation !== this.lifecycleGeneration) throw new Error(RUNTIME_NOT_STARTED);
    await this.disconnect(serverName);
    const checkCurrent = () => {
      if (generation !== this.lifecycleGeneration || !this.disconnectedServers.has(serverName))
        throw new Error('This MCP unauthorization belongs to a retired session connection.');
    };
    checkCurrent();
    if (!tokenStore) throw new Error('The MCP credential store is not available.');
    if (scoped && store && url && preview?.grant) {
      const latest = await this.previewSignIn(serverName);
      checkCurrent();
      if (latest?.confirmation !== confirmation) throw new Error('Sign-in changed.');
      await store.remove(serverName, url, preview.grant, { fallback: preview.fallback });
    } else {
      const { withTokenStoreLock } = await import('@agimon-ai/po-mcp-proxy');
      await withTokenStoreLock(tokenStore, serverName, async () => {
        checkCurrent();
        await tokenStore.clear(serverName);
      });
    }
    checkCurrent();
  }

  /**
   * Reconnects one server with a fresh OAuth registration.
   *
   * A forced scoped login hides the active grant without removing it before callback.
   */
  async reauthorize(serverName: string): Promise<void> {
    const attempt = Symbol(serverName);
    this.authorizationAttempts.set(serverName, attempt);
    const current = () => this.authorizationAttempts.get(serverName) === attempt;
    const selection = this.options.selection?.capture();
    // Join detached startup first. Only retry container creation, never a sign-in.
    if (this.startup) {
      try {
        await this.startup;
      } catch {
        // Detached startup reports its own diagnostics. Recovery below is bounded.
      }
    }
    if (!current()) return;
    if (!this.getClientManager() && this.enabled && this.configuredServerNames().includes(serverName)) {
      if (selection) await selection();
      if (!current()) return;
      await this.startRuntime(undefined, selection);
    }
    if (selection) await selection();
    if (!current()) return;
    const clientManager = this.getClientManager();
    if (!clientManager) throw new Error(RUNTIME_NOT_STARTED);
    const generation = this.lifecycleGeneration;
    const active = () =>
      current() && generation === this.lifecycleGeneration && !this.disconnectedServers.has(serverName);
    const tokenStore =
      (!this.hasConfiguredServer(serverName) && this.options.sessionServers?.().get(serverName)?.tokenStore) ||
      this.tokenStore;
    const wasDisconnected = this.disconnectedServers.delete(serverName);
    // What this server offers is exactly what the reconnect is about to settle.
    this.invalidateResources(serverName);
    // Announce a cleared disconnect too, so the session stops saving it.
    if (this.authorizationUrls.delete(serverName) || wasDisconnected) this.emitChange();
    this.browserAuthorizationRequests.add(serverName);
    try {
      await clientManager.disconnectServer(serverName);
      if (!active()) return;
      if (this.beforeDispatch) await this.beforeDispatch(serverName);
      if (!active()) return;
      if (this.vaultStore && tokenStore === this.vaultStore && Object.hasOwn(this.groups.serverScopes, serverName)) {
        const vault = this.options.vault?.();
        if (!vault) throw new Error('The MCP credential store is not available.');
        const { VaultTokenStore } = await import('../vaultTokenStore');
        const guard = this.beforeDispatch;
        const assertActive = async () => {
          if (guard) await guard(serverName);
          if (!active()) throw new Error(RUNTIME_NOT_STARTED);
        };
        await assertActive();
        await clientManager.ensureConnected(serverName, {
          tokenStore: new VaultTokenStore(vault, this.groups.serverScopes, {
            forceLogin: true,
            assertActive,
            invocation: this.options.invocation,
            onRead: this.grantRead(generation),
            onCommit: this.grantCommitted(generation),
            onRefreshUncertain: this.refreshUncertain(generation),
          }),
        });
        if (active()) await this.catalogsReady.get(serverName);
        return;
      }
      if (tokenStore) {
        const { withTokenStoreLock } = await import('@agimon-ai/po-mcp-proxy');
        await withTokenStoreLock(tokenStore, serverName, async () => {
          if (active()) await tokenStore.clear(serverName);
        });
      }
      if (!active()) return;
      await clientManager.ensureConnected(serverName);
      if (active()) await this.catalogsReady.get(serverName);
    } finally {
      if (current()) this.browserAuthorizationRequests.delete(serverName);
    }
  }

  /** Reopens the URL already reserved for a flow without restarting that flow. */
  async openAuthorizationPage(serverName: string): Promise<void> {
    const authorizationUrl = this.authorizationUrls.get(serverName);
    if (!authorizationUrl) throw new Error(AUTHORIZATION_URL_NOT_READY);
    const onAuthorizationUrl = this.options.onAuthorizationUrl;
    if (!onAuthorizationUrl) throw new Error('This host cannot open authorization pages.');
    await onAuthorizationUrl(new URL(authorizationUrl), serverName, { openBrowser: true });
  }

  getSnapshot(): McpStatusSnapshot {
    return this.catalog.toSnapshot();
  }

  resolveToolSelectors(selectors: readonly string[]): readonly PoMcpResolvedToolSelection[] {
    return this.catalog.resolveToolSelectors(selectors);
  }

  /** The fuller picture the overlay renders, with tool names and descriptions. */
  getServers(): readonly McpServerView[] {
    return this.catalog.toView().map((server) => {
      const authorizationUrl = this.authorizationUrls.get(server.name);
      const origin =
        this.hasConfiguredServer(server.name) && Object.hasOwn(this.groups.serverOrigins ?? {}, server.name)
          ? this.groups.serverOrigins?.[server.name]
          : undefined;
      const owner = origin?.owner === 'user' ? 'host' : origin?.owner === 'repository' ? 'repository' : 'read-only';
      return {
        ...server,
        ...(server.oauthEligible === undefined && origin?.oauthEligible ? { oauthEligible: true } : {}),
        ...(authorizationUrl ? { authorizationUrl } : {}),
        management: {
          owner,
          // A source owner is provenance, not mutation authority. Session slots do
          // not carry an admitted settings target or step-up transport.
          canEdit: false,
          canRemove: false,
          ...(owner !== 'read-only' && origin ? { revision: origin.revision } : {}),
        },
      };
    });
  }

  /** Both the proxy tool and direct tools point to the same live warning origins. */
  getToolWarnings(): Readonly<Record<string, readonly ContextToolWarning[]>> {
    const tools = this.activeToolDefinitions().filter(isModelVisibleMcpTool);
    const entries = tools.flatMap((tool): [string, ContextToolWarning[]][] => {
      const warnings = this.outputSchemaWarnings
        .filter((warning) => warning.serverName === tool.serverName && warning.toolName === tool.toolName)
        .map((warning) => ({
          source: `${warning.serverName}/${warning.toolName} (${warning.method})`,
          path: warning.path,
          message: warning.message,
        }));
      return warnings.length === 0 ? [] : [[tool.piName, warnings]];
    });
    if (entries.length === 0) return {};
    return Object.fromEntries([...entries, ['mcp_use', entries.flatMap(([, warnings]) => warnings)]]);
  }

  private clearToolWarnings(serverName: string, method?: McpOutputSchemaWarning['method'], toolName?: string): void {
    const remaining = this.outputSchemaWarnings.filter(
      (warning) =>
        warning.serverName !== serverName ||
        (method !== undefined && warning.method !== method) ||
        (toolName !== undefined && warning.toolName !== toolName),
    );
    if (remaining.length === this.outputSchemaWarnings.length) return;
    this.outputSchemaWarnings = remaining;
    this.emitChange();
  }

  /**
   * Hides or restores a server's tools for the rest of this session.
   *
   * Deliberately does not disconnect: this is a session visibility control, so a
   * later enable is instant and does not discard an authenticated live connection.
   * Because each catalog row is now an actual downstream server, the control acts
   * on only that server's tools rather than on an aggregate proxy group.
   *
   * Nothing is re-registered on the way back: Pi 0.84 cannot unregister a tool, so
   * every tool stays registered and only the restriction moves.
   */
  setEnabled(serverName: string, enabled: boolean): void {
    this.invalidateResources(serverName);
    this.catalog.setDisabled(serverName, !enabled);
    this.emitChange();
    this.updateToolVisibility();
  }

  /**
   * Lists one server's resources, from cache unless asked for a fresh call.
   *
   * The cache lives here rather than in the overlay so closing and reopening the
   * panel does not re-dial. A rejection is never cached, so a server that has no
   * `resources/list` capability, or one that was briefly unreachable, is retried by
   * the next request rather than remembered as empty.
   */
  async listResources(serverName: string, options: { refresh?: boolean } = {}): Promise<readonly McpResourceView[]> {
    const selectionGuard = this.options.selection?.capture();
    if (this.disconnectedServers.has(serverName)) throw new Error(`MCP server is disconnected: ${serverName}`);
    if (this.beforeDispatch) await this.beforeDispatch(serverName);
    else if (selectionGuard) await selectionGuard();
    if (!options.refresh) {
      const cached = this.resourceCache.get(serverName);
      if (cached) return cached;
    }
    const runtime = this.runtime;
    const services = runtime?.getServices();
    if (!runtime || !services) throw new Error(RUNTIME_NOT_STARTED);
    const pending = this.resourceReads.get(serverName);
    if (pending && (!options.refresh || pending.refresh)) return pending.read;
    this.invalidateResources(serverName);
    const read = this.calls(this.lifetime.signal, async () => {
      // Publish the pending read before validating ownership, even with a free permit.
      await Promise.resolve();
      const check = () => {
        if (!runtime.isCurrent(services) || this.resourceReads.get(serverName)?.read !== read)
          throw new Error('Resource list belongs to a retired MCP connection.');
      };
      if (selectionGuard) await selectionGuard();
      check();
      request.dialing = true;
      const connection = await services.clientManager.ensureConnected(serverName);
      request.dialing = false;
      if (this.beforeDispatch) await this.beforeDispatch(serverName);
      check();
      const resources = await connection.listResources();
      if (selectionGuard) await selectionGuard();
      check();
      this.resourceCache.set(serverName, resources);
      this.catalog.setResourceCount(serverName, resources.length);
      this.emitChange();
      return resources;
    });
    const request = { read, refresh: options.refresh === true, dialing: false };
    this.resourceReads.set(serverName, request);
    try {
      return await read;
    } finally {
      if (this.resourceReads.get(serverName)?.read === read) this.resourceReads.delete(serverName);
    }
  }

  private invalidateResources(name: string): void {
    this.resourceCache.delete(name);
    this.resourceReads.delete(name);
    this.catalog.setResourceCount(name, 0);
  }

  /** Reads only the resource advertised by a currently admitted tool, on its existing server. */
  async readAppResource(
    server: string,
    tool: string,
    resourceUri: string,
    signal?: AbortSignal,
  ): Promise<ReadResourceResult> {
    const declaration = this.activeToolDefinitions().find(
      (candidate) => candidate.serverName === server && candidate.toolName === tool,
    );
    if (!declaration || normalizeMcpAppMetadata(declaration._meta).resourceUri !== resourceUri)
      throw new Error('This App resource is not available in the current session.');
    const runtime = this.runtime;
    const services = runtime?.getServices();
    const generation = this.lifecycleGeneration;
    if (!runtime || !services) throw new Error(RUNTIME_NOT_STARTED);
    const selectionGuard = this.options.selection?.capture();
    signal?.throwIfAborted();
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    return this.calls(signal, async () => {
      const check = () => {
        signal?.throwIfAborted();
        if (
          generation !== this.lifecycleGeneration ||
          !runtime.isCurrent(services) ||
          !this.isToolAvailable(declaration)
        )
          throw new Error('This App resource belongs to a retired MCP runtime.');
      };
      if (selectionGuard) await selectionGuard();
      check();
      const connection = await services.clientManager.ensureConnected(server);
      if (this.beforeDispatch) await this.beforeDispatch(server);
      check();
      const options = { timeout: services.clientManager.getServerRequestTimeout(server), signal };
      const result = await connection.readResource(resourceUri, options);
      signal?.throwIfAborted();
      if (selectionGuard) await selectionGuard();
      check();
      checkedAppContent(result, resourceUri);
      return result;
    });
  }

  /** Fires whenever the server picture changes. Returns its own disposer. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Announces a change to whoever is watching.
   *
   * Listener failures are contained rather than propagated: this runs inside the
   * continuation that folds a server into Pi's tool set, and a throw escaping here
   * would abandon that fold, leaving the session silently short of tools because
   * something failed to repaint.
   */
  private emitChange(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (error) {
        // Recorded rather than rethrown: a watcher that cannot render is a defect
        // worth seeing, but not one worth abandoning the tool set over.
        this.catalog.addDiagnostic(
          `An MCP change listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  getDiagnostics(): readonly string[] {
    return this.catalog.getDiagnostics();
  }

  private nextGeneration(): number {
    const generation = ++this.lifecycleGeneration;
    if (this.controller) {
      this.controller.abort(new Error('Operation belongs to a retired MCP runtime.'));
      this.controller = undefined;
      this.discovery = createMcpPermit(8, this.options.invocation);
      this.calls = createMcpPermit(16, this.options.invocation);
    }
    this.serverStateRevisions.clear();
    this.catalogsReady.clear();
    this.resourceReads.clear();
    for (const name of this.resourceCache.keys()) this.invalidateResources(name);
    return generation;
  }

  /** Fence callbacks synchronously, even when the projection rebuild is queued. */
  invalidate(): void {
    this.retire();
  }

  private retire(): number {
    const generation = this.nextGeneration();
    this.enabled = false;
    this.tokenStore = undefined;
    this.vaultStore = undefined;
    this.beforeDispatch = undefined;
    this.grants.clear();
    this.transports.clear();
    this.uncertain.clear();
    this.startup = undefined;
    this.authorizationAttempts.clear();
    this.browserAuthorizationRequests.clear();
    this.authorizationUrls.clear();
    this.secretMisses.clear();
    this.outputSchemaWarnings = [];
    const retiredRuntime = this.runtime;
    this.runtime = undefined;
    if (retiredRuntime) {
      this.retirement = retiredRuntime.dispose().catch((error: unknown) => ({ error }));
    }
    if (this.configurationFingerprint !== undefined || retiredRuntime) {
      this.catalog = this.createCatalog();
      this.emitChange();
      this.updateToolVisibility();
    }
    this.configurationFingerprint = undefined;
    return generation;
  }

  private async drainRetirement(): Promise<void> {
    const closing = this.retirement;
    const failure = await closing;
    if (closing === this.retirement) this.retirement = undefined;
    if (failure) throw failure.error instanceof Error ? failure.error : new Error(String(failure.error));
  }

  async dispose(): Promise<void> {
    this.retire();
    await Promise.all([this.drainRetirement(), ...this.fibers]);
  }

  /**
   * Folds one server transition into Pi's tool set.
   *
   * The tool list is read from the live connection rather than the state event,
   * which carries no tools; a server that is not readable contributes none and its
   * cached tools simply stay inactive.
   *
   * `ensureConnected` rather than `getClient`: the manager announces `connected`
   * before it registers the client, so a listener that looks the client up
   * synchronously finds nothing and the server lands with an empty tool list.
   * This handler runs detached from the connect, so awaiting it cannot deadlock.
   */
  private onServerStateChange(change: McpServerStateChange, generation: number): void {
    if (
      generation !== this.lifecycleGeneration ||
      this.disconnectedServers.has(change.serverName) ||
      !this.configuredServerNames().includes(change.serverName)
    )
      return;
    if (!this.resourceReads.get(change.serverName)?.dialing || !['connecting', 'connected'].includes(change.state))
      this.invalidateResources(change.serverName);
    if (change.state === 'closed') {
      this.grants.delete(change.serverName);
      this.transports.delete(change.serverName);
    }
    if (change.state === 'connecting') this.clearToolWarnings(change.serverName);
    // The flow this URL belonged to is over, one way or the other: a server that
    // reached a terminal state is not still waiting on a redirect.
    if (change.state !== 'connecting' && change.state !== 'needs-auth') {
      this.authorizationUrls.delete(change.serverName);
    }
    // Invalidate older asynchronous discovery before it can restore stale evidence.
    const revision = {};
    this.serverStateRevisions.set(change.serverName, revision);
    this.catalog.applyStateChange(change);
    this.emitChange();
    const runtime = this.runtime;
    const services = runtime?.getServices();
    const entry = this.options.sessionServers?.().get(change.serverName);
    const { signal } = this.lifetime;
    const selectionGuard = this.options.selection?.capture();
    const publish = async () => {
      let error: string | undefined;
      const tools =
        change.state === 'connected' && services
          ? await this.discovery(signal, async () => {
              if (
                this.serverStateRevisions.get(change.serverName) !== revision ||
                this.disconnectedServers.has(change.serverName)
              )
                return [];
              const connection = await services.clientManager.ensureConnected(change.serverName);
              await this.beforeDispatch?.(change.serverName);
              signal.throwIfAborted();
              if (this.serverStateRevisions.get(change.serverName) !== revision) return [];
              return connection.listTools();
            }).catch(() => {
              error = 'Could not discover tools for MCP server "' + change.serverName + '".';
              return [];
            })
          : [];
      if (
        generation !== this.lifecycleGeneration ||
        this.serverStateRevisions.get(change.serverName) !== revision ||
        !runtime?.isCurrent(services) ||
        this.disconnectedServers.has(change.serverName) ||
        this.options.sessionServers?.().get(change.serverName) !== entry
      )
        return;
      if (selectionGuard) {
        try {
          await selectionGuard();
        } catch (error) {
          this.warn(`MCP selection guard failed for "${change.serverName}": ${mcpFailureKind(error)}`);
          return;
        }
      }
      if (error) this.catalog.addDiagnostic(error);
      this.catalog.applyStateChange(error ? { ...change, error } : change, tools);
      this.trackTools(this.catalog.allTools());
      this.emitChange();
      this.updateToolVisibility();
    };
    this.catalogsReady.set(change.serverName, this.background([publish]));
  }
}
