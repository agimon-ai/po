import { loadTokenCounter } from '@agimon-ai/po-agent/tokenCount';
import {
  loadHarnessStateAsync,
  type HarnessStoreHost,
  type LoadedHarnessState,
} from '@agimon-ai/po-config/harnessStore';
import { CONTEXT_TOOL_WARNINGS_STATUS_KEY } from '@agimon-ai/po-core/contextApi';
import type {
  PoHeadlessActivity,
  PoHeadlessCommand,
  PoHeadlessExecutionContext,
  PoHeadlessSelection,
  PoHeadlessSelectionApplied,
  PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { isPoMcpProjection, type PoMcpProjectionResolverService } from '@agimon-ai/po-core/mcpProjection';
import type { PoMcpSessionConfig } from '@agimon-ai/po-core/mcpSession';
import type { PoOAuthRedirect } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  type PoMcpDiagnosticCode,
  type PoMcpInspectorService,
  type PoMcpOutboundServerSummary,
  type PoMcpServerSource,
  type PoMcpServerState,
  sanitizeMcpIdentifier,
} from '@agimon-ai/po-session/mcpOutbound';
import type { McpVault } from '@agimon-ai/po-vault';
import { Cause, type Context, Effect, Exit, Logger, type Path, Semaphore } from 'effect';

import { COMMAND_NAME, SERVER_COMMAND_DESCRIPTION } from '../../constants/mcp';
import { MCP_STATUS_KEY } from '../../constants/piMcp';
import { McpOperationError } from '../../dataTypes/serverRuntimeErrors';
import { McpHeadlessToolParameters } from '../../schemas/mcpHeadlessTool';
import {
  formatMcpSessionApprovalStatus,
  formatMcpSessionAuthStatus,
  MCP_SESSION_APPROVAL_STATUS_KEY,
  MCP_SESSION_AUTH_STATUS_KEY,
} from '../../types/webMcp';
import { createMcpApprovalState, describeMcpToolCall, isDestructiveMcpTool } from '../mcpApproval';
import { isModelVisibleMcpTool } from '../mcpCatalog';
import { formatStatus } from '../mcpCommand';
import { mcpFailureKind } from '../mcpFailure';
import type { McpFilePublisher } from '../mcpFileParams/type';
import { translateMcp, type McpLocaleScope } from '../mcpLocale';
import { type McpRunner, resolveMcpRunner } from '../mcpRunner';
import { McpSession } from '../mcpSession';
import type { McpSelection } from '../mcpSession/selection';
import { createMcpSessionApi } from '../mcpSessionApi';
import { createMcpChildTool, createMcpSessionToolsService } from '../mcpSessionTools';
import { type CountTokens, createMcpToolCostCache } from '../mcpToolCost';
import { mcpSessionConfigFromProjection } from '../projection';
import { readSessionConfig } from '../sessionConfig';
import { createSessionServers } from '../sessionServers';
import type { SessionServerEntry } from '../sessionServers/type';
import { createMcpEngine } from '../workspaceEngine';
import type { McpRuntimeHostSettings } from './type';

/** The person's per-session choices: closed servers and the destructive-tool toggle, kept across restarts. */
const SESSION_STATE_ENTRY = 'mcp.session.state';
interface SessionState {
  disconnected: string[];
  autoApprove: boolean;
  selectionKey?: string;
}

/**
 * Plugins turned on for this session only; their MCP servers join the selected domains'. `plugins` is po-domain's
 * session state key, spelled out so this runs on hosts with an older po-core.
 */
const sessionPlugins = (selection?: PoHeadlessSelection): readonly string[] => selection?.state?.['plugins'] ?? [];

async function readSessionState(execution: PoHeadlessExecutionContext): Promise<SessionState | undefined> {
  for await (const entry of execution.session.entriesNewestFirst({
    type: 'custom',
    customType: SESSION_STATE_ENTRY,
    limit: 1,
  })) {
    const data = entry.data as Partial<SessionState> | null | undefined;
    if (typeof data !== 'object' || data === null) return undefined;
    return {
      disconnected: Array.isArray(data.disconnected)
        ? data.disconnected.filter((name): name is string => typeof name === 'string')
        : [],
      autoApprove: data.autoApprove === true,
      selectionKey: data.selectionKey,
    };
  }
  return undefined;
}
async function sessionConfiguration(
  path: Path.Path,
  execution: PoHeadlessExecutionContext,
  workspaceRoot?: string,
  loaded?: LoadedHarnessState,
  fs?: FileSystem,
): Promise<PoMcpSessionConfig> {
  if (workspaceRoot !== undefined) {
    const projection = loaded?.state.mcpProjection;
    if (
      loaded?.filePath &&
      loaded.state.root === workspaceRoot &&
      execution.repoRoot === workspaceRoot &&
      loaded.state.mcp &&
      loaded.state.preset === execution.selection.preset &&
      JSON.stringify(loaded.state.domains) === JSON.stringify(execution.selection.domains) &&
      JSON.stringify(loaded.state.layers) === JSON.stringify(execution.selection.activeLayers) &&
      isPoMcpProjection(projection) &&
      projection.repoRoot === workspaceRoot
    )
      return mcpSessionConfigFromProjection(projection, execution.cwd, undefined, path, fs);
    return {
      enabled: false,
      repoRoot: execution.cwd,
      stagingDirectory: path.join(execution.cwd, '.po', 'mcp-disabled'),
      sources: [],
    };
  }
  return readSessionConfig(execution.environment, execution.cwd, path.join(execution.cwd, '.po', 'mcp'));
}

function operationError(error: unknown): Error {
  if (error instanceof McpOperationError) return operationError(error.cause);
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}

/** The projection provider has no signal parameter. Release its staging directory even if it arrives after retirement. */
async function resolveProjection(
  resolve: () => ReturnType<PoMcpProjectionResolverService['resolve']>,
  signal: AbortSignal,
  report: (error: unknown) => void,
  runner?: McpRunner,
) {
  // A reloading generation can refuse the effect without running it. Only start the provider once admitted.
  let pending: ReturnType<typeof resolve> | undefined;
  const exit = await resolveMcpRunner(runner).runExit(
    Effect.tryPromise({
      try: () => {
        pending = resolve();
        return pending;
      },
      catch: (cause) => new McpOperationError({ cause }),
    }),
    { signal },
  );
  if (Exit.isSuccess(exit)) return exit.value;
  // Retirement can turn an interruption into a reload defect while the provider is still running.
  if (pending && !Cause.hasFails(exit.cause)) void pending.then((late) => late.cleanup()).catch(report);
  if (Cause.hasInterruptsOnly(exit.cause)) return undefined;
  throw operationError(Cause.squash(exit.cause));
}

export function createMcpServerRuntime(
  path: Path.Path,
  environment: Readonly<Record<string, string | undefined>> = {},
  workspaceRoot?: string,
  getResolver?: () => PoMcpProjectionResolverService | undefined,
  publishFile?: McpFilePublisher,
  assertPackageActive?: (afterConnect?: boolean) => void,
  getVault?: () => McpVault | undefined,
  getFs?: () => FileSystem | undefined,
  /** The host auto-approve setting, read per call so a settings change applies at once. */
  hostSettings?: McpRuntimeHostSettings,
  context?: McpLocaleScope,
  getOAuthRedirect?: () => PoOAuthRedirect | undefined,
  homeDirectory?: string,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
  environmentSelection?: McpSelection,
  onFailure?: (message: string) => void,
  /**
   * Whether the host finished applying the session selection. Until it has, the environment stays blocked, so startup
   * waits for the next selection change. Omitted means ready, as for standalone callers.
   */
  isHostReady?: () => boolean,
  injectedLogger?: { warn(message: string): void },
  getHarnessHost?: () => HarnessStoreHost | undefined,
  engine = createMcpEngine(),
) {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translateMcp(context, key, fallback, vars);
  const checkSettings = () => t('mcp.notice.checkSettings', 'Check your MCP settings and try again.');
  const settingsNotice = { key: 'mcp.notice.checkSettings', fallback: 'Check your MCP settings and try again.' };
  const notifyUnavailable = async (execution: PoHeadlessExecutionContext) =>
    execution.client.notify({
      title: t('mcp.notice.unavailable', 'Po MCP unavailable'),
      localization: {
        title: { key: 'mcp.notice.unavailable', fallback: 'Po MCP unavailable' },
        body: settingsNotice,
      },
      body: checkSettings(),
      level: 'warning',
    });
  const logger: { warn(message: string): void } = injectedLogger ?? {
    warn(message: string) {
      if (!invocation) return;
      void invocation
        .runExit(
          Effect.logWarning(message).pipe(
            Effect.updateService(
              Logger.CurrentLoggers,
              (loggers) => new Set([...loggers].filter((item) => item !== Logger.defaultLogger)),
            ),
          ),
        )
        .catch(() => undefined);
    },
  };
  const reportFailure = onFailure ?? ((message: string) => logger.warn(message));
  let active: PoHeadlessExecutionContext | undefined;
  let stopActive: (() => Promise<void>) | undefined;
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let currentSelection: PoHeadlessSelection | undefined;
  let staleSelection = false;
  let cleanup: (() => Promise<void>) | undefined;
  const hostReady = () => isHostReady?.() !== false;
  // Startup that waits for the host to finish applying the selection, run by the next selection change.
  let pendingStartup: { execution: PoHeadlessExecutionContext; run: () => Promise<void> } | undefined;
  // The execution whose saved choices were restored. Nothing is saved before then, so a deferred start cannot
  // overwrite the person's choices with defaults.
  let restored: PoHeadlessExecutionContext | undefined;
  // An environment change seen before the host was ready, applied by the next selection change.
  let pendingEnvironmentRefresh = false;
  const transitions = Semaphore.makeUnsafe(1);
  let transition: Promise<void> = Promise.resolve();
  const pendingTransitions = new Set<Promise<void>>();
  let refreshController: AbortController | undefined;
  // A running commit owns mutable session state until it finishes. Cancellation may
  // skip a waiter but must never release a permit in the middle of a commit.
  const serialize = async (work: () => Promise<void>, signal: AbortSignal) => {
    if (!invocation) {
      // Standalone Promise consumers have no mounted host runtime.
      await transition.catch(() => logger.warn('Previous MCP transition failed'));
      if (!signal.aborted) await work();
      return;
    }
    const exit = await invocation.runExit(
      transitions.withPermits(1)(
        Effect.uninterruptible(Effect.tryPromise({ try: work, catch: (cause) => new McpOperationError({ cause }) })),
      ),
      { signal },
    );
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw operationError(Cause.squash(exit.cause));
  };
  const authorizing = new Map<string, symbol>();
  const sessionServers = new Map<string, SessionServerEntry>();
  const helpListeners = new Set<() => void>();
  let helpActive = false;
  let lifetime = new AbortController();
  // Each callback borrows the mounted generation. Retirement interrupts its fiber;
  // the standalone adapter still observes rejections without owning a runtime.
  const background = (work: () => Promise<unknown>) => {
    const signal = lifetime.signal;
    const run = async () => {
      if (signal.aborted) return;
      if (!invocation) {
        await work();
        return;
      }
      const exit = await invocation.runExit(
        Effect.tryPromise({ try: work, catch: (cause) => new McpOperationError({ cause }) }),
        { signal },
      );
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw operationError(Cause.squash(exit.cause));
    };
    void run().catch(() => logger.warn('MCP background operation failed'));
  };
  const setHelp = (selection?: PoHeadlessSelection) => {
    const enabled = (selection?.state?.['mode'] ?? []).includes('help');
    if (enabled === helpActive) return;
    helpActive = enabled;
    for (const listener of helpListeners) listener();
  };
  // Authorization URLs reach clients through the MCP status snapshot, not the transcript.
  let pendingStartupFailure: string | undefined;
  const session = new McpSession({
    engine,
    path,
    ...(getFs === undefined ? {} : { fs: getFs }),
    ...(hostSettings?.hostRuntime === undefined ? {} : { hostRuntime: hostSettings.hostRuntime }),
    pool: hostSettings?.pool,
    proxyHost: hostSettings?.proxyHost,
    autoDiscover: true,
    homeDirectory,
    selection: environmentSelection,
    ...(invocation ? { invocation } : {}),
    environment: { ...environment },
    ...(publishFile === undefined ? {} : { publishFile }),
    ...(getVault === undefined ? {} : { vault: getVault }),
    ...(getOAuthRedirect === undefined ? {} : { oauthRedirect: getOAuthRedirect }),
    deferBlockedStartup: () => {
      if (!active || !currentSelection || hostReady()) return false;
      pendingEnvironmentRefresh = true;
      return true;
    },
    onStartupFailure: (kind) => {
      // Publish through the catalog once, even when the failure precedes the refresh commit.
      pendingStartupFailure = kind;
    },
    sessionServers: () => sessionServers,
  });
  let inspectorRevision = 1;
  const stopInspectorChange = session.onChange(() => {
    inspectorRevision++;
  });
  const mapServerState = (state: ReturnType<McpSession['getServers']>[number]['state']): PoMcpServerState => {
    switch (state) {
      case 'connected':
      case 'connecting':
      case 'needs-auth':
      case 'failed':
      case 'degraded':
      case 'closed':
        return state;
      case 'not-connected':
      case 'disabled':
        return 'closed';
    }
  };
  const mapServerSource = (server: ReturnType<McpSession['getServers']>[number]): PoMcpServerSource => {
    if (sessionServers.has(server.name)) return 'session';
    if (server.management?.owner === 'repository') return 'workspace';
    return 'personal';
  };
  const mapServerDiagnostic = (
    server: ReturnType<McpSession['getServers']>[number],
  ): PoMcpDiagnosticCode | undefined => {
    if (!server.enabled || server.state === 'disabled') return 'DISABLED';
    if (server.state === 'needs-auth') return 'AUTH_REQUIRED';
    if (server.state === 'failed') {
      const msg = server.error ?? '';
      if (/timeout|timed out/i.test(msg)) return 'TIMEOUT';
      if (/econnrefused|connection refused|enotfound|econnreset/i.test(msg)) return 'CONNECTION_REFUSED';
      return 'PROTOCOL_ERROR';
    }
    return undefined;
  };
  const inspector: PoMcpInspectorService = {
    readOutboundSnapshot() {
      const servers: PoMcpOutboundServerSummary[] = session.getServers().map((server) => {
        const disabled = !server.enabled || server.state === 'disabled';
        const diagnosticCode = mapServerDiagnostic(server);
        return {
          name: sanitizeMcpIdentifier(server.name),
          source: mapServerSource(server),
          state: mapServerState(server.state),
          ...(disabled ? { disabled: true } : {}),
          ...(diagnosticCode ? { diagnosticCode } : {}),
          tools: server.tools.map((t) => ({
            ...engine.describe(server.name, t.toolName).inspector,
            inContext: t.active,
          })),
        };
      });
      const diagnostics: PoMcpDiagnosticCode[] = staleSelection ? ['REBUILDING'] : [];
      return {
        revision: inspectorRevision,
        ready: !staleSelection,
        servers,
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
      };
    },
    readOutboundToolDetail(serverName, toolName, revision) {
      if (revision !== inspectorRevision) {
        return { status: 'stale', currentRevision: inspectorRevision };
      }
      const server = session
        .getServers()
        .find((candidate) => candidate.name === serverName || sanitizeMcpIdentifier(candidate.name) === serverName);
      if (!server) return { status: 'not_found', currentRevision: inspectorRevision };
      const tool = server.tools.find(
        (candidate) => candidate.toolName === toolName || sanitizeMcpIdentifier(candidate.toolName) === toolName,
      );
      if (!tool) return { status: 'not_found', currentRevision: inspectorRevision };
      const catalogTool = session
        .activeToolDefinitions()
        .find((candidate) => candidate.serverName === server.name && candidate.toolName === tool.toolName);
      const safeServer = sanitizeMcpIdentifier(server.name);
      const safeTool = sanitizeMcpIdentifier(tool.toolName);
      const diagnosticCode = mapServerDiagnostic(server);
      const paramSummary = engine.extractMcpParameterSummaries(catalogTool?.inputSchema);
      return {
        status: 'ok',
        detail: {
          kind: 'outbound-mcp-tool',
          nodeId: `outbound-mcp-tool:${safeServer}/${safeTool}`,
          revision: inspectorRevision,
          serverName: safeServer,
          toolName: safeTool,
          piName: sanitizeMcpIdentifier(tool.piName),
          source: mapServerSource(server),
          serverState: mapServerState(server.state),
          inContext: tool.active,
          ...(diagnosticCode ? { diagnosticCode } : {}),
          ...paramSummary,
        },
      };
    },
  };
  const assertAvailable = () => {
    if (disposed) throw new Error('The MCP runtime has been disposed.');
    if (!active) throw new Error('The MCP runtime has not started yet.');
    if (staleSelection) throw new Error('The MCP projection is stale for the current selection.');
  };
  const approval = createMcpApprovalState({
    target: (server) => session.approvalTarget(server),
    context,
    hostAutoApprove: () => hostSettings?.settings.autoApprove() ?? false,
    ...(hostSettings === undefined
      ? {}
      : { onHostChange: (listener: () => void) => hostSettings.settings.onChange(listener) }),
  });
  const sessionTools = createMcpSessionToolsService(session, crypto.randomUUID(), assertAvailable, approval);
  const testServers = createSessionServers({
    session,
    entries: sessionServers,
    environment,
    invoke: (server, tool, args, signal) => invoke({ server, tool, arguments: args }, signal),
    assertAdmitted(sessionId, signal, afterConnect) {
      assertPackageActive?.(afterConnect);
      assertAvailable();
      if (sessionId !== active?.sessionId) throw new Error('MCP test servers belong to another session.');
      if (!helpActive) throw new Error('Help mode is not active.');
      if (!session.isEnabled()) throw new Error('MCP is disabled for this session.');
      const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
      combined.throwIfAborted();
      return combined;
    },
    assertLocalAdmitted(signal, afterConnect) {
      assertPackageActive?.(afterConnect);
      assertAvailable();
      if (!session.isEnabled()) throw new Error('MCP is disabled for this session.');
      const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
      combined.throwIfAborted();
      return combined;
    },
  });

  let publishChange: (() => void) | undefined;
  const retireActive = (execution: PoHeadlessExecutionContext, signal?: AbortSignal) => {
    staleSelection = true;
    approval.invalidate();
    session.invalidate();
    pendingStartupFailure = undefined;
    inspectorRevision++;
    execution.client.setStatus(MCP_STATUS_KEY, undefined);
    execution.client.setStatus(MCP_SESSION_AUTH_STATUS_KEY, undefined);
    execution.client.setStatus(CONTEXT_TOOL_WARNINGS_STATUS_KEY, undefined);
    sessionTools.refresh();
    authorizing.clear();
    const previousCleanup = cleanup;
    cleanup = undefined;
    return async () => {
      try {
        await session.dispose();
      } finally {
        try {
          if (!signal?.aborted) {
            await session.install({ enabled: false, repoRoot: execution.cwd, stagingDirectory: execution.cwd });
          }
        } finally {
          await previousCleanup?.();
        }
      }
    };
  };
  const refresh = (execution: PoHeadlessExecutionContext, selection: PoHeadlessSelection, notifyOnFailure = false) => {
    refreshController?.abort();
    refreshController = new AbortController();
    const signal = AbortSignal.any([refreshController.signal, lifetime.signal]);
    const current = () => !signal.aborted && active === execution && selection === currentSelection;
    const finishRetire = retireActive(execution, signal);
    const rebuild = async () => {
      if (!current()) return;
      await finishRetire();
      if (!current()) return;
      const resolver = getResolver?.();
      const fs = getFs?.();
      if (workspaceRoot && (!fs || !path))
        throw new Error('MCP session configuration requires the host filesystem and path.');
      const loaded =
        workspaceRoot && fs && path
          ? await loadHarnessStateAsync(
              fs,
              { ...execution.environment },
              withAbortSignal(signal, BACKGROUND_CONTEXT),
              undefined,
              path,
              getHarnessHost?.(),
            )
          : undefined;
      if (!current()) return;
      const authorized =
        workspaceRoot &&
        loaded?.filePath &&
        loaded.state.root === workspaceRoot &&
        execution.repoRoot === workspaceRoot &&
        loaded.state.mcp &&
        isPoMcpProjection(loaded.state.mcpProjection) &&
        loaded.state.mcpProjection.repoRoot === workspaceRoot &&
        loaded.state.mcpProjection.enabled;
      if (!resolver || !authorized) {
        // A missing or disabled saved projection never grants implicit repository access.
        if (current()) {
          if (
            workspaceRoot === undefined ||
            JSON.stringify(execution.selection.domains) === JSON.stringify(selection.domains)
          ) {
            await session.reconfigure(
              await sessionConfiguration(path, execution, workspaceRoot, loaded, getFs?.()),
              execution.cwd,
              execution.repoRoot,
            );
          }
          if (!current()) return;
          staleSelection =
            workspaceRoot !== undefined &&
            JSON.stringify(execution.selection.domains) !== JSON.stringify(selection.domains);
        }
        return;
      }
      const plugins = sessionPlugins(selection);
      const candidate = await resolveProjection(
        () =>
          plugins.length === 0 ? resolver.resolve(selection.domains) : resolver.resolve(selection.domains, plugins),
        signal,
        () => logger.warn('MCP retired projection failed'),
        invocation,
      );
      if (!candidate) return;
      if (!current()) {
        await candidate.cleanup();
        return;
      }
      try {
        if (
          !isPoMcpProjection(candidate.projection) ||
          candidate.projection.repoRoot !== workspaceRoot ||
          !candidate.projection.enabled
        ) {
          throw new Error('The selected domains returned an invalid MCP projection.');
        }
        await session.reconfigure(
          await mcpSessionConfigFromProjection(candidate.projection, execution.cwd, undefined, path, getFs?.()),
          execution.cwd,
          execution.repoRoot,
        );
        cleanup = () => candidate.cleanup();
        if (current()) staleSelection = false;
      } catch (error) {
        await candidate.cleanup();
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    };
    transition = serialize(async () => {
      await rebuild();
      if (!current()) return;
      for (const [name, entry] of sessionServers) {
        if (!session.hasConfiguredServer(name)) continue;
        sessionServers.delete(name);
        delete entry.apiKey;
        await entry.tokenStore.clear(name);
      }
      if (current()) {
        sessionTools.refresh();
        publishChange?.();
      }
    }, signal).catch(async (error: unknown) => {
      if (!current()) {
        if (signal.aborted) return;
        logger.warn('MCP refresh failed after execution or selection changed');
        return;
      }
      reportFailure(`MCP refresh failed: ${mcpFailureKind(error)}.`);
      if (notifyOnFailure) await notifyUnavailable(execution);
    });
    const task = transition;
    pendingTransitions.add(task);
    const release = () => pendingTransitions.delete(task);
    void task.then(release, release);
    return task;
  };

  // The tokenizer loads on first use rather than at startup; the status republishes once it has.
  let countTokens: CountTokens | undefined;
  let tokenizer: Promise<CountTokens> | undefined;
  const loadTokenizer = (): Promise<CountTokens> => {
    tokenizer ??= loadTokenCounter()
      .catch((error: unknown) => {
        tokenizer = undefined;
        throw error;
      })
      .then((counter) => {
        countTokens = counter;
        return counter;
      });
    return tokenizer;
  };
  const toolTokens = createMcpToolCostCache();
  const reachableTokens = () => toolTokens.reachable(session.activeToolDefinitions(), countTokens);
  // A tab can be the first observer after readiness changes without another selection event.
  // Claim deferred work synchronously so concurrent readers share one startup or refresh.
  const resumeDeferred = (execution: PoHeadlessExecutionContext) => {
    if (pendingStartup?.execution === execution) {
      const pending = pendingStartup;
      pendingStartup = undefined;
      return pending.run();
    }
    if (pendingEnvironmentRefresh && currentSelection) {
      pendingEnvironmentRefresh = false;
      return refresh(execution, currentSelection);
    }
    return undefined;
  };
  const api = createMcpSessionApi(
    session,
    loadTokenizer,
    (initial) => {
      if (!active || disposed || !hostReady()) return undefined;
      if (pendingStartup || pendingEnvironmentRefresh) {
        const execution = active;
        background(async () => {
          if (active === execution && hostReady()) await resumeDeferred(execution);
        });
        return undefined;
      }
      if (restored !== active || pendingTransitions.size) return undefined;
      // A saved projection may predate plugin configuration. Re-resolve an empty inventory
      // once per opening, never on the wait loop or over a live/disconnected server.
      if (
        initial &&
        currentSelection &&
        !session.getServers().length &&
        !session.availableServers().length &&
        (staleSelection || session.isEnabled() || workspaceRoot !== undefined)
      ) {
        void refresh(active, currentSelection);
        return undefined;
      }
      if (staleSelection) return undefined;
      const tools = sessionTools.snapshot().filter(isModelVisibleMcpTool);
      const servers: import('../../types/webMcp').McpSessionServerList['servers'] = session
        .getServers()
        .map(({ name, state, oauthEligible }) => ({
          name,
          state,
          oauthEligible,
          tools: tools
            .filter((tool) => tool.serverName === name)
            .map(({ toolName, piName }) => ({ name: toolName, piName })),
        }));
      const known = new Set(servers.map(({ name }) => name));
      for (const name of session.availableServers()) {
        if (!known.has(name)) servers.push({ name, state: 'not-connected' });
      }
      return {
        servers,
        enabled: session.isEnabled(),
        environmentId: environmentSelection?.environmentId(),
        environmentLabel: environmentSelection?.environmentLabel?.(),
      };
    },
    invocation,
  );

  const activity: PoHeadlessActivity = {
    name: 'po-mcp-runtime',
    async start(execution) {
      if (disposed) throw new Error('The MCP runtime has been disposed.');
      if (active) throw new Error('An MCP activity is already running.');
      active = execution;
      lifetime = new AbortController();
      currentSelection = execution.selection;
      staleSelection = false;
      setHelp(execution.selection);
      const startSignal = lifetime.signal;
      const live = () => !disposed && !startSignal.aborted && active === execution;
      let savedState = '';
      // Append only when a choice changed, so frequent server events do not grow the transcript.
      const persist = () => {
        if (restored !== execution) return;
        const state: SessionState = {
          disconnected: session.disconnectedServerNames(),
          autoApprove: approval.sessionAutoApprove(),
          ...(environmentSelection?.currentKey() ? { selectionKey: environmentSelection.currentKey() } : {}),
        };
        const encoded = JSON.stringify(state);
        if (encoded === savedState) return;
        savedState = encoded;
        background(() =>
          execution.session.appendCustomEntry(SESSION_STATE_ENTRY, state).catch((error: unknown) => {
            reportFailure(`MCP session state save failed: ${mcpFailureKind(error)}.`);
          }),
        );
      };
      let lastDiagnostics = '';
      let lastFailures = '';
      const publishDiagnostics = (servers: ReturnType<McpSession['getServers']>) => {
        // Catalog diagnostics are strings, not server states. Never forward their text or server identifiers.
        const counts = new Map<string, number>();
        const failures = new Set<string>();
        const record = (code: string, actionable = false) => {
          counts.set(code, (counts.get(code) ?? 0) + 1);
          if (actionable) failures.add(code);
        };
        for (const server of servers) {
          const code = mapServerDiagnostic(server);
          if (code) record(code, server.enabled && server.state === 'failed');
        }
        for (const message of session.getDiagnostics()) {
          if (message.startsWith('Could not start the MCP runtime:')) record('STARTUP_FAILED', true);
          else if (message.startsWith('Native MCP source ')) record('CONFIG_INVALID', true);
          else if (message.startsWith('Could not replay session-only MCP server ')) record('REPLAY_FAILED', true);
          else if (message.startsWith('Session-only MCP server ')) record('CONFIG_CONFLICT', true);
          else if (message.startsWith('MCP catalog unavailable')) record('CATALOG_UNAVAILABLE');
          else if (message.startsWith("Po's vault is not available")) record('VAULT_UNAVAILABLE');
          else if (message.startsWith('MCP tool ')) record('TOOL_HIDDEN');
          else if (message.startsWith('Could not open authorization page')) record('AUTH_REQUIRED');
          else record('OTHER');
        }
        const categories = [...counts.keys()].sort();
        const fingerprint = categories.map((code) => code + ':' + counts.get(code)).join(',');
        const kind = failures.has('STARTUP_FAILED') ? pendingStartupFailure : undefined;
        if (!kind && fingerprint === lastDiagnostics) return;
        pendingStartupFailure = undefined;
        lastDiagnostics = fingerprint;
        const actionable = [...failures]
          .sort()
          .map((code) => code + ':' + counts.get(code))
          .join(', ');
        const notify = kind || (actionable && actionable !== lastFailures);
        lastFailures = actionable;
        const warning = categories.some((code) => code !== 'DISABLED' && code !== 'AUTH_REQUIRED');
        const level = actionable ? 'Error' : warning ? 'Warn' : 'Info';
        const attributes = {
          'service.name': 'po-mcp',
          scope: 'session',
          sessionId: execution.sessionId,
          state: fingerprint ? 'changed' : 'cleared',
          ...Object.fromEntries(categories.map((code) => ['mcp.count.' + code, counts.get(code)])),
        };
        void invocation
          ?.runExit(
            Effect.logWithLevel(level)('mcp.startup.diagnostics').pipe(
              Effect.updateService(
                Logger.CurrentLoggers,
                (loggers) => new Set([...loggers].filter((item) => item !== Logger.defaultLogger)),
              ),
              Effect.annotateLogs(attributes),
            ),
            { signal: startSignal },
          )
          .catch(() => logger.warn('MCP diagnostic telemetry failed.'));
        if (notify)
          reportFailure('MCP startup failed (' + actionable + ')' + (kind ? ': ' + kind : '') + '. Check /mcp status.');
      };
      const notifiedBlockers = new Set<string>();
      const publish = () => {
        if (staleSelection || active !== execution) return;
        execution.client.setStatus(
          MCP_STATUS_KEY,
          session
            .getServers()
            .map((server) => server.name)
            .join(','),
        );
        if (!tokenizer && session.activeToolDefinitions().length > 0)
          background(async () => {
            await loadTokenizer();
            if (active === execution && !staleSelection) publish();
          });
        const tokens = reachableTokens();
        const currentServers = session.getServers();
        const activeBlockers = new Set<string>();
        execution.client.setStatus(
          MCP_SESSION_AUTH_STATUS_KEY,
          formatMcpSessionAuthStatus(
            currentServers.map((server) => {
              const missingSecrets = session.missingSecrets(server.name);
              const waitsForSecret = missingSecrets.length > 0 && server.state !== 'connected';
              if (waitsForSecret) {
                const key = `secret:${server.name}`;
                activeBlockers.add(key);
                if (!notifiedBlockers.has(key)) {
                  notifiedBlockers.add(key);
                  background(async () =>
                    execution.client.notify({
                      title: 'Po MCP', // no-untranslated-surface-copy: ignore - Po MCP is a product name.
                      body: 'An MCP server needs a secret before it can connect.', // no-untranslated-surface-copy: ignore - Device-localized by localization.body below.
                      localization: {
                        body: {
                          key: 'mcp.notice.needsSecretGeneric',
                          fallback: 'An MCP server needs a secret before it can connect.',
                        },
                      },
                      level: 'warning',
                      attention: true,
                      ref: { kind: 'mcp-secret', id: server.name },
                    }),
                  );
                }
              }
              return {
                ...server,
                ...(server.oauthEligible || server.state === 'needs-auth' || server.authorizationUrl
                  ? { callbackMode: getOAuthRedirect?.() ? ('hub' as const) : ('loopback' as const) }
                  : {}),
                missingSecrets,
                tools: server.tools.map((tool) => {
                  const cost = tokens.get(tool.piName);
                  return cost === undefined ? tool : { ...tool, tokens: cost };
                }),
              };
            }),
          ),
        );
        for (const key of notifiedBlockers) {
          if (!activeBlockers.has(key)) notifiedBlockers.delete(key);
        }
        execution.client.setStatus(
          MCP_SESSION_APPROVAL_STATUS_KEY,
          formatMcpSessionApprovalStatus({
            host: approval.hostAutoApprove(),
            session: approval.sessionAutoApprove(),
          }),
        );
        const warnings = session.getToolWarnings();
        execution.client.setStatus(
          CONTEXT_TOOL_WARNINGS_STATUS_KEY,
          Object.keys(warnings).length === 0 ? undefined : JSON.stringify(warnings),
        );
        publishDiagnostics(currentServers);
      };
      publishChange = publish;
      const stopSessionPublishing = session.onChange(() => {
        if (staleSelection) toolTokens.clear();
        publish();
        persist();
      });
      const stopApprovalPublishing = approval.onChange(() => {
        publish();
        persist();
      });
      // A server removed in settings leaves this session only when this session's copy came from that file.
      const stopRemovals = hostSettings?.settings.onServerRemoved((removal) => {
        if (active !== execution) return;
        const owner = session.getServers().find((server) => server.name === removal.name)?.management?.owner;
        if (owner !== (removal.scope === 'host' ? 'host' : 'repository')) return;
        if (removal.scope === 'repository' && removal.repositoryRoot !== execution.repoRoot) return;
        background(() =>
          session.disconnect(removal.name).catch((error: unknown) => {
            reportFailure(`MCP removed server disconnect failed: ${mcpFailureKind(error)}.`);
          }),
        );
      });
      const stopEnvironment = environmentSelection?.subscribe(() => {
        if (active !== execution || !currentSelection) return;
        // Deferred startup captures the environment itself once the host is ready.
        if (pendingStartup?.execution === execution) return;
        approval.setSessionAutoApprove(false);
        testServers.clear();
        if (!hostReady()) {
          pendingEnvironmentRefresh = true;
          refreshController?.abort();
          refreshController = new AbortController();
          const signal = AbortSignal.any([refreshController.signal, lifetime.signal]);
          const finishRetire = retireActive(execution, signal);
          const task = serialize(async () => {
            await finishRetire();
          }, signal).catch(() => {
            logger.warn('MCP retirement failed while refresh was deferred');
          });
          pendingTransitions.add(task);
          const release = () => pendingTransitions.delete(task);
          void task.then(release, release);
          return;
        }
        void refresh(execution, currentSelection);
      });
      const stopPublishing = () => {
        stopEnvironment?.();
        approval.invalidate();
        if (publishChange === publish) publishChange = undefined;
        stopSessionPublishing();
        stopApprovalPublishing();
        stopRemovals?.();
      };

      let stopping: Promise<void> | undefined;
      const stop = () => {
        stopping ??= (async () => {
          stopPublishing();
          if (pendingStartup?.execution === execution) pendingStartup = undefined;
          if (restored === execution) restored = undefined;
          if (active !== execution) return;
          pendingEnvironmentRefresh = false;
          lifetime.abort();
          setHelp();
          testServers.clear();
          active = undefined;
          currentSelection = undefined;
          staleSelection = true;
          sessionTools.refresh();
          authorizing.clear();
          await Promise.allSettled(pendingTransitions);
          const retiredCleanup = cleanup;
          cleanup = undefined;
          try {
            await session.dispose();
          } finally {
            // Withdraw tools and UI state even when a connection fails to close.
            try {
              await session.install({ enabled: false, repoRoot: execution.cwd, stagingDirectory: execution.cwd });
            } finally {
              await retiredCleanup?.();
            }
            execution.client.setStatus(MCP_STATUS_KEY, undefined);
            execution.client.setStatus(MCP_SESSION_AUTH_STATUS_KEY, undefined);
            execution.client.setStatus(CONTEXT_TOOL_WARNINGS_STATUS_KEY, undefined);
            execution.client.setStatus(MCP_SESSION_APPROVAL_STATUS_KEY, undefined);
          }
        })().finally(async () => {
          if (stopActive === stop) stopActive = undefined;
          await testServers.settleRemovals();
        });
        return stopping;
      };
      stopActive = stop;
      const settingsPath = hostSettings?.filePath(execution.environment);
      if (hostSettings && settingsPath !== undefined) {
        // Until the file is read the host setting counts as off, so a failed read only means more prompts.
        await hostSettings.settings.load(settingsPath).catch((error: unknown) => {
          reportFailure(`MCP settings read failed: ${mcpFailureKind(error)}.`);
        });
      }
      const completeStartup = async () => {
        if (!live()) return;
        const startSelection = currentSelection;
        try {
          const saved = await readSessionState(execution);
          if (!live()) return;
          try {
            await environmentSelection?.capture()();
          } catch (error) {
            // Selection may block after the initial readiness check. Do not persist defaults or start discovery.
            if (!live()) return;
            if (hostReady() || currentSelection !== startSelection) throw error;
            pendingStartup = { execution, run: completeStartup };
            return;
          }
          if (saved && !disposed && active === execution) {
            session.restoreDisconnected(saved.disconnected);
            approval.setSessionAutoApprove(
              saved.autoApprove && saved.selectionKey === environmentSelection?.currentKey(),
            );
          }
        } catch (error) {
          reportFailure(`MCP session state restoration failed: ${mcpFailureKind(error)}.`);
        }
        if (!live()) return;
        restored = execution;
        savedState = JSON.stringify({
          disconnected: session.disconnectedServerNames(),
          autoApprove: approval.sessionAutoApprove(),
          ...(environmentSelection?.currentKey() ? { selectionKey: environmentSelection.currentKey() } : {}),
        });
        try {
          if (currentSelection === startSelection) await refresh(execution, currentSelection ?? execution.selection);
        } catch (error) {
          if (live()) reportFailure(`MCP startup failed: ${mcpFailureKind(error)}.`);
          else logger.warn('MCP startup failed after execution became inactive');
        }
      };
      if (!live()) return stop;
      if (!hostReady()) {
        // The environment stays blocked until the host applies the selection; the next selection change runs startup.
        pendingStartup = { execution, run: completeStartup };
        return stop;
      }
      await completeStartup();
      return stop;
    },
  };

  const findTarget = (parameters: { server: string; tool: string }) =>
    sessionTools
      .snapshot()
      .filter(isModelVisibleMcpTool)
      .find((candidate) => candidate.serverName === parameters.server && candidate.toolName === parameters.tool);
  const invoke: Parameters<typeof createMcpChildTool>[0] = async (parameters, signal) => {
    assertAvailable();
    const selected = findTarget(parameters);
    if (!selected)
      throw new Error(`MCP tool ${parameters.server}/${parameters.tool} is not available in this session.`);
    return sessionTools.invoke(selected.piName, parameters.arguments ?? {}, signal);
  };
  const childTool = createMcpChildTool(invoke, {
    snapshot: () => sessionTools.project().filter(isModelVisibleMcpTool),
    resolveSelectors: (selectors) => sessionTools.resolveSelectors(selectors),
    subscribe: (listener) => sessionTools.onChange(listener),
  });

  // web-plugin-tool-renderers: ignore mcp_use, headless-only generic MCP dispatch
  const tool: PoHeadlessTool<typeof McpHeadlessToolParameters> = {
    name: 'mcp_use',
    label: 'MCP use',
    description: 'Call a tool exposed by a connected MCP server.',
    parameters: McpHeadlessToolParameters,
    executionMode: 'serial',
    // The target varies per call, so the check runs per call; an unknown target fails normally in execute.
    approval: {
      requirement: 'ask',
      resolve: approval.resolve,
      applies(input) {
        const parameters = input as { server: string; tool: string; arguments?: Record<string, unknown> };
        const target = findTarget(parameters);
        if (!target || !isDestructiveMcpTool(target.annotations) || approval.autoApproved()) return false;
        return !approval.consume(target.piName, parameters.arguments ?? {});
      },
      describe(input) {
        const parameters = input as { server: string; tool: string; arguments?: Record<string, unknown> };
        const target = findTarget(parameters);
        return describeMcpToolCall(
          target ?? { serverName: parameters.server, toolName: parameters.tool },
          parameters.arguments ?? {},
          context,
          approval.target?.(parameters.server),
        );
      },
    },
    async execute(_toolCallId, parameters, signal) {
      try {
        return await invoke(approval.unwrap(parameters) as typeof parameters, signal);
      } catch (error) {
        reportFailure(`MCP tool invocation failed: ${mcpFailureKind(error)}.`);
        return {
          content: [
            {
              type: 'text',
              text: !active
                ? t('mcp.command.notStarted', 'The MCP runtime has not started yet.')
                : staleSelection
                  ? t('mcp.command.staleProjection', 'The MCP projection is stale for the current selection.')
                  : checkSettings(),
            },
          ],
          isError: true,
        };
      }
    },
  };

  const command: PoHeadlessCommand = {
    name: COMMAND_NAME,
    description: SERVER_COMMAND_DESCRIPTION,
    async execute(args, execution) {
      const [subcommand = 'status', ...rest] = args.trim().split(/\s+/u).filter(Boolean);
      const serverName = rest.join(' ');
      const notify = (
        body: string,
        level: 'info' | 'warning' = 'info',
        localization?: { key: string; fallback: string; vars?: Record<string, string> },
      ) =>
        execution.client.notify({
          title: 'Po MCP', // no-untranslated-surface-copy: ignore - Po MCP is a product name.
          body,
          level,
          ...(localization ? { localization: { body: localization } } : {}),
        });
      const warn = (body: string) => notify(body, 'warning');
      try {
        if (subcommand === 'status') {
          await notify(formatStatus(session, t));
          return;
        }
        if (!active) return warn(t('mcp.command.notStarted', 'The MCP runtime has not started yet.'));
        if (staleSelection)
          return warn(t('mcp.command.staleProjection', 'The MCP projection is stale for the current selection.'));
        if (subcommand === 'connect') {
          if (!session.availableServers().includes(serverName))
            return warn(t('mcp.command.unavailableServer', 'Choose an available server from /mcp status.'));
          await session.discoverServer(serverName, { refresh: true });
          await notify(formatStatus(session, t));
          return;
        }
        if (subcommand === 'auth' || subcommand === 'disconnect' || subcommand === 'unauthorize') {
          if (!serverName)
            return warn(
              t('mcp.command.nameServer', 'Name the server, for example /mcp {subcommand} <server>.', { subcommand }),
            );
          const server = session.getServers().find((candidate) => candidate.name === serverName);
          if (!server)
            return warn(t('mcp.command.unknownServer', 'Unknown MCP server: {server}', { server: serverName }));
          approval.invalidate();
          if (subcommand === 'unauthorize') {
            authorizing.delete(serverName);
            await session.unauthorize(serverName);
            await notify(
              t(
                'mcp.notice.unauthorized',
                "{server} is disconnected from this session. Saved OAuth credentials were cleared; configuration and other sessions' connections were kept.",
                { server: serverName },
              ),
              'info',
              {
                key: 'mcp.notice.unauthorized',
                fallback:
                  "{server} is disconnected from this session. Saved OAuth credentials were cleared; configuration and other sessions' connections were kept.",
                vars: { server: serverName },
              },
            );
            return;
          }
          if (subcommand === 'disconnect') {
            authorizing.delete(serverName);
            await session.disconnect(serverName);
            await notify(
              t('mcp.notice.disconnected', '{server} is disconnected from this session. Saved credentials were kept.', {
                server: serverName,
              }),
              'info',
              {
                key: 'mcp.notice.disconnected',
                fallback: '{server} is disconnected from this session. Saved credentials were kept.',
                vars: { server: serverName },
              },
            );
            return;
          }
          if (server.authorizationUrl) {
            await notify(
              t('mcp.notice.waitingSignIn', '{server} is waiting for sign-in. Open it from the MCP servers panel.', {
                server: serverName,
              }),
              'info',
              {
                key: 'mcp.notice.waitingSignIn',
                fallback: '{server} is waiting for sign-in. Open it from the MCP servers panel.',
                vars: { server: serverName },
              },
            );
            return;
          }
          if (authorizing.has(serverName)) return;
          const request = Symbol(serverName);
          authorizing.set(serverName, request);
          const owner = active;
          // OAuth waits for the browser. Do not hold the session command queue while it does.
          background(async () => {
            if (active !== owner || authorizing.get(serverName) !== request) return;
            await session.reauthorize(serverName).then(
              async () => {
                if (active !== owner || authorizing.get(serverName) !== request) return;
                authorizing.delete(serverName);
                await notify(t('mcp.notice.authorized', '{server} is authorized.', { server: serverName }), 'info', {
                  key: 'mcp.notice.authorized',
                  fallback: '{server} is authorized.',
                  vars: { server: serverName },
                });
              },
              async () => {
                if (active !== owner || authorizing.get(serverName) !== request) {
                  logger.warn(`MCP OAuth authorization failed for ${serverName} after request became stale`);
                  return;
                }
                authorizing.delete(serverName);
                const vars = {
                  server: serverName,
                  error: session.getClientManager()
                    ? t('mcp.notice.retrySignIn', 'Try signing in again from the MCP servers panel.')
                    : checkSettings(),
                };
                await notify(
                  t('mcp.notice.authorizeFailed', 'Could not authorize {server}: {error}', vars),
                  'warning',
                  {
                    key: 'mcp.notice.authorizeFailed',
                    fallback: 'Could not authorize {server}: {error}',
                    vars,
                  },
                );
              },
            );
          });
          return;
        }
        if (subcommand === 'approve') {
          const choice = rest[0] ?? 'status';
          if (choice === 'on' || choice === 'off') approval.setSessionAutoApprove(choice === 'on');
          else if (choice !== 'status')
            return warn(t('mcp.command.approveUsage', 'Use /mcp approve on, off or status.'));
          const hostOn = approval.hostAutoApprove();
          const sessionOn = approval.sessionAutoApprove();
          await notify(
            sessionOn || hostOn
              ? t('mcp.command.autoApproved', 'Destructive MCP tools run without asking in this session ({setting}).', {
                  setting: sessionOn
                    ? t('mcp.command.sessionToggle', 'session toggle')
                    : t('mcp.command.hostSetting', 'host setting'),
                })
              : t('mcp.command.askApproval', 'Destructive MCP tools ask for your approval in this session.'),
          );
          return;
        }
        if (subcommand === 'reload') {
          if (!currentSelection) return warn(t('mcp.command.notStarted', 'The MCP runtime has not started yet.'));
          await refresh(active, currentSelection, true);
          if (!staleSelection)
            await notify(t('mcp.notice.reconnecting', 'Reconnecting MCP servers.'), 'info', {
              key: 'mcp.notice.reconnecting',
              fallback: 'Reconnecting MCP servers.',
            });
          return;
        }
        return warn(
          t(
            'mcp.command.unknownCommand',
            'Unknown /{command} subcommand "{subcommand}". Use status, connect, auth, disconnect, unauthorize, approve, reload.',
            { command: COMMAND_NAME, subcommand },
          ),
        );
      } catch (error) {
        reportFailure(`MCP command failed: ${mcpFailureKind(error)}.`);
        if (subcommand === 'unauthorize') {
          await notify(
            t('mcp.notice.reviewSignIn', 'Review this sign-in in the MCP servers panel before removing it.'),
            'warning',
            {
              key: 'mcp.notice.reviewSignIn',
              fallback: 'Review this sign-in in the MCP servers panel before removing it.',
            },
          );
        } else await notify(checkSettings(), 'warning', settingsNotice);
      }
    },
  };
  return {
    session,
    sessionTools,
    configuredServers: {
      availableServers() {
        assertPackageActive?.();
        assertAvailable();
        return session.availableServers();
      },
      async discoverServer(name: string) {
        assertPackageActive?.();
        assertAvailable();
        await session.discoverServer(name);
        assertPackageActive?.(true);
        assertAvailable();
      },
    },
    approval,
    api: [api],
    activity,
    activities: [activity],
    commands: [command],
    tools: [tool],
    childTool,
    testServerTool: testServers.tool,
    testServerNamespace: testServers.namespace,
    localServers: testServers.localServers,
    sessionServers: testServers.sessionServers,
    mcp: testServers.mcp,
    inspector,
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      stopInspectorChange();
      lifetime.abort();
      testServers.retire();
      const stop = stopActive;
      disposal = (async () => {
        try {
          if (stop) await stop();
          else {
            await Promise.allSettled(pendingTransitions);
            await session.dispose();
          }
        } finally {
          sessionTools.dispose();
          await testServers.settleRemovals();
        }
      })();
      return disposal;
    },
    isHelpActive: () => helpActive,
    onHelpChange(listener: () => void) {
      helpListeners.add(listener);
      return () => {
        helpListeners.delete(listener);
      };
    },
    onResolverAvailable() {
      // Startup reads the current binding after restoring the environment and session choices.
      if (!workspaceRoot || !active || restored !== active || !currentSelection || disposed) return;
      if (!hostReady()) {
        pendingEnvironmentRefresh = true;
        return;
      }
      pendingEnvironmentRefresh = false;
      void refresh(active, currentSelection);
    },
    async onSelectionChange(selection: PoHeadlessSelection, applied?: PoHeadlessSelectionApplied) {
      if (!active) return;
      setHelp(selection);
      if (pendingStartup?.execution === active || (pendingEnvironmentRefresh && hostReady())) {
        if (workspaceRoot !== undefined) currentSelection = selection;
        if (hostReady()) await resumeDeferred(active);
        return;
      }
      // A domains refresh re-resolves the same domains after their MCP config was edited on disk.
      if (
        applied?.refresh?.includes('domains') !== true &&
        JSON.stringify(currentSelection?.domains) === JSON.stringify(selection.domains) &&
        JSON.stringify(sessionPlugins(currentSelection)) === JSON.stringify(sessionPlugins(selection))
      )
        return transition;
      if (workspaceRoot === undefined) return;
      currentSelection = selection;
      await refresh(active, selection);
    },
  };
}
