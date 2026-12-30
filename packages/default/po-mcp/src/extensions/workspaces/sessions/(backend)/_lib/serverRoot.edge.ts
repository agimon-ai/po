// Edge build of the session root: same names as serverRoot.ts, no filesystem config, local process spawning or OAuth.
// Servers and the saved approval come only from the host's `po/mcp-remote-servers` binding; without it the session
// has no MCP tools. A host that reports a change makes the session ask again, drop its connection and read both anew.
// `${vault:NAME}` in their header values reads the session's vault, as the Node session does.

import { PO_CODEMODE_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  type PoHeadlessActivity,
  type PoHeadlessCommand,
  type PoHeadlessHostService,
  type PoHeadlessRegistration,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_MCP_CONTRACT } from '@agimon-ai/po-vault';
import { Effect, FiberSet } from 'effect';

import { COMMAND_NAME, SERVER_COMMAND_DESCRIPTION } from '../../../../../constants/mcp';
import { McpTestServerParameters } from '../../../../../schemas/mcpTestServer';
import { buildEdgeMcpSessionServerList, createEdgeMcpSessionApi } from '../../../../../services/edgeSessionInventory';
import { createMcpApprovalState } from '../../../../../services/mcpApproval';
import { createMcpAppsService } from '../../../../../services/mcpApps';
import { createMcpConnectionsService } from '../../../../../services/mcpConnections';
import { translateMcp } from '../../../../../services/mcpLocale';
import { createMcpNamespace, mcpToolsCoveredByNamespace } from '../../../../../services/mcpNamespace';
import { createMcpSelection } from '../../../../../services/mcpSession/selection';
import type { McpSessionToolsService } from '../../../../../services/mcpSessionTools';
import {
  connectRemoteWith,
  PO_MCP_REMOTE_SERVERS_CONTRACT,
  type RemoteMcpConnection,
} from '../../../../../services/remoteMcp';
import type { PoMcpRemoteServersService } from '../../../../../services/remoteMcp/type';
import type { McpEngine } from '../../../../../services/workspaceEngine';
import {
  formatMcpSessionApprovalStatus,
  formatMcpSessionAuthStatus,
  MCP_SESSION_APPROVAL_STATUS_KEY,
  MCP_SESSION_AUTH_STATUS_KEY,
} from '../../../../../types/webMcp';
import { type McpInvocation, mountSession } from './sessionCapabilities';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

// The remote edge host supplies its own catalog. Only private connections are common to both hosts.
export const sessionPublications = [] as const;

const NODE_ONLY = 'Session-only MCP test servers need a Node host.';
const MAX_NOTICE_SAFETY_LENGTH = 300;

const describeError = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, MAX_NOTICE_SAFETY_LENGTH);

/** What the session root borrows from its level; every field is optional so tests can build a bare root. */
export interface McpServerRootContext {
  readonly engine?: McpEngine;
  /** Aborts when the root closes. */
  readonly signal?: AbortSignal;
  readonly invocation?: McpInvocation;
  readonly mountRunner?: McpInvocation;
  readonly host?: { readonly context: PoApiContext };
  /** The session's headless host; absent where a session runs without an agent. */
  readonly agent?: PoHeadlessHostService;
  /** The plugin scope, read per use for the vault, the remote server policy and locale. */
  readonly scope?: PoServerScopeService;
}

/** The edge has no runtime to start, so its activity only holds the slot the Node root fills. */
const idleActivity: PoHeadlessActivity = { name: 'po-mcp-runtime', start: () => () => undefined };

export const createMcpServerRoot = (context?: McpServerRootContext) => {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    translateMcp(context?.scope, key, fallback, vars);
  let connection: RemoteMcpConnection | undefined;
  let disposed = false;
  let pendingSelection = false;
  const privateScope = context?.scope;
  const selection = createMcpSelection();
  let appHost = context?.agent;
  const api = createEdgeMcpSessionApi(() => buildEdgeMcpSessionServerList({ disposed, pendingSelection, connection }));
  const privateConnections = createMcpConnectionsService({
    selection,
    vault: () => privateScope?.resolve(PO_ENVIRONMENT_MCP_CONTRACT),
    policy: () => privateScope?.resolve(PO_MCP_REMOTE_SERVERS_CONTRACT),
    invocation: context?.invocation,
  });
  let serversStatus = t('mcp.remote.off', 'Remote MCP is off on this host.');
  // Why the saved approval could not be read. Destructive tools ask meanwhile, and this says so.
  let approvalStatus: string | undefined;
  const statusText = () => (approvalStatus ? `${serversStatus}\n${approvalStatus}` : serversStatus);
  let revision = 0;
  const listeners = new Set<() => void>();
  const publishStatuses = () => {
    const client = appHost?.context?.client;
    if (!client?.setStatus) return;
    const toolsByServer = new Map<string, { toolName: string; piName: string; active: boolean }[]>();
    for (const tool of connection?.sessionTools.snapshot() ?? []) {
      const list = toolsByServer.get(tool.serverName) ?? [];
      list.push({ toolName: tool.toolName, piName: tool.piName, active: true });
      toolsByServer.set(tool.serverName, list);
    }
    const connectedNames = new Set([...(connection?.connectedServers ?? []), ...toolsByServer.keys()]);
    const serverEntries = [
      ...[...connectedNames].map((name) => ({
        name,
        state: 'connected' as const,
        tools: toolsByServer.get(name) ?? [],
      })),
      ...(connection?.failures ?? []).map((failure) => ({
        name: failure.name,
        state: 'failed' as const,
        tools: [],
      })),
    ];
    client.setStatus(MCP_SESSION_AUTH_STATUS_KEY, formatMcpSessionAuthStatus(serverEntries));
    client.setStatus(
      MCP_SESSION_APPROVAL_STATUS_KEY,
      formatMcpSessionApprovalStatus({
        host: approval.hostAutoApprove(),
        session: approval.sessionAutoApprove(),
      }),
    );
  };
  const changed = () => {
    publishStatuses();
    for (const listener of listeners) listener();
  };
  // The approval the host saved, as its last read answered. False until a read succeeds, and false again whenever a
  // read starts or fails, so a revoked or unreadable setting never leaves destructive tools running unasked.
  let savedAutoApprove = false;
  const approvalListeners = new Set<() => void>();
  const setSavedAutoApprove = (enabled: boolean) => {
    if (savedAutoApprove === enabled) return;
    savedAutoApprove = enabled;
    publishStatuses();
    for (const listener of approvalListeners) listener();
  };
  const approval = createMcpApprovalState({
    ...(privateScope === undefined ? {} : { context: privateScope }),
    hostAutoApprove: () => savedAutoApprove,
    onHostChange: (listener) => {
      approvalListeners.add(listener);
      return () => {
        approvalListeners.delete(listener);
      };
    },
  });
  // Forwards to the live connection, so the skill, namespace and tools follow it as it connects and closes.
  const sessionTools: McpSessionToolsService = {
    get generation() {
      return connection?.sessionTools.generation ?? 'remote:none';
    },
    approval,
    runtimeRevision: () => revision,
    readAppResource: async (...args) => {
      const guard = selection.capture();
      await guard();
      const active = connection;
      if (!active) throw new Error('MCP App connection is unavailable.');
      const result = await active.sessionTools.readAppResource(...args);
      await guard();
      if (connection !== active) throw new Error('MCP App connection is unavailable.');
      return result;
    },
    snapshot: () => connection?.sessionTools.snapshot() ?? [],
    project: () => connection?.sessionTools.project() ?? [],
    refresh: changed,
    dispose: () => listeners.clear(),
    resolveSelectors: (selectors) => connection?.sessionTools.resolveSelectors(selectors) ?? [],
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    invoke: async (name, parameters, signal) => {
      const guard = selection.capture();
      await guard();
      const active = connection;
      if (!active) throw new Error(`MCP tool ${name} is not available in this session.`);
      const result = await active.sessionTools.invoke(name, parameters, signal);
      await guard();
      if (connection !== active) throw new Error(`MCP tool ${name} is not available in this session.`);
      return result;
    },
  };
  // The direct tools code mode withdrew; Apps still call and reopen them through the namespace.
  let covered: ReadonlySet<string> = new Set();
  const apps = createMcpAppsService(
    sessionTools,
    () => appHost,
    context?.signal,
    privateConnections,
    () => covered,
    privateScope,
  );
  const namespace = createMcpNamespace(sessionTools, context?.host?.context.sessionId, apps.retainCodemodeApp);
  const command: PoHeadlessCommand = {
    name: COMMAND_NAME,
    description: SERVER_COMMAND_DESCRIPTION,
    async execute(_args, execution) {
      // no-untranslated-surface-copy: ignore - Po MCP is a product name; statusText is translated in the session language.
      await execution.client.notify({ title: 'Po MCP', body: statusText(), level: 'info' });
    },
  };
  // web-plugin-tool-renderers: ignore mcp_test_server, headless-only Help management
  const testServerTool = {
    name: 'mcp_test_server',
    label: 'Test MCP server',
    description: NODE_ONLY,
    parameters: McpTestServerParameters,
    when: PO_HELP_WHEN,
    mainAgentOnly: true,
    async execute() {
      throw new Error(NODE_ONLY);
    },
  } satisfies PoHeadlessTool<typeof McpTestServerParameters>;
  /** Connects the host's remote servers and reloads them on each change; the returned teardown closes them. */
  const attachRemote = (scope: PoServerScopeService, service: PoMcpRemoteServersService): (() => Promise<void>) => {
    const reads = new Set<Promise<void>>();
    let current = new AbortController();
    let ended = false;
    const readApproval = async (signal: AbortSignal) => {
      if (!service.loadAutoApprove) return;
      try {
        const enabled: unknown = await service.loadAutoApprove(signal);
        if (signal.aborted) return;
        // Only a literal true lifts the prompt. A truthy string, an object or a number keeps asking.
        setSavedAutoApprove(enabled === true);
        approvalStatus = undefined;
      } catch (error) {
        if (signal.aborted) return;
        setSavedAutoApprove(false);
        approvalStatus = t(
          'mcp.remote.approvalLoad',
          'Saved MCP approval could not load, so destructive tools ask: {error}',
          { error: describeError(error) },
        );
      }
    };
    // The vault is resolved on each `${vault:NAME}` read, as on Node, so one bound after mount is still found.
    const connectServers = async (signal: AbortSignal, invocation?: McpInvocation) => {
      try {
        const guard = selection.capture();
        const connected = await connectRemoteWith(
          invocation ?? context?.mountRunner,
          service,
          signal,
          approval,
          () => scope.resolve(PO_ENVIRONMENT_MCP_CONTRACT),
          async () => {
            await guard();
            signal.throwIfAborted();
          },
          guard,
          context?.host?.context.sessionId,
          context?.engine,
        );
        // Keep close failures out of the aborted-read catch. The refresh reports them separately.
        if (signal.aborted) return connected.close();
        try {
          await guard();
        } catch (error) {
          try {
            await connected.close();
          } catch (closeError) {
            throw new AggregateError([error, closeError], 'Remote MCP close failed after the selection changed.', {
              cause: error,
            });
          }
          throw error;
        }
        if (signal.aborted) return connected.close();
        connection = connected;
        const describe = () => {
          const names = [...new Set(connected.connectedServers)];
          serversStatus = [
            names.length
              ? t('mcp.remote.connected', 'Connected: {servers}.', { servers: names.join(', ') })
              : t('mcp.remote.noConnected', 'No remote MCP server is connected.'),
            ...connected.failures.map((failure) =>
              t('mcp.remote.connectionFailed', '{server} failed: {error}', {
                server: failure.name,
                error: failure.message,
              }),
            ),
          ].join('\n');
        };
        describe();
        // A server that drops or stops accepting its credentials leaves the tools, skill and namespace here.
        connected.sessionTools.onChange(() => {
          if (connection !== connected) return;
          revision++;
          approval.invalidate();
          describe();
          changed();
        });
        changed();
        return undefined;
      } catch (error) {
        if (signal.aborted) return undefined;
        serversStatus = t('mcp.remote.loadFailed', 'Remote MCP servers could not load: {error}', {
          error: describeError(error),
        });
        return undefined;
      }
    };
    const retire = () => {
      revision++;
      approval.invalidate();
      current.abort();
      current = new AbortController();
      // What the host saved before may have been revoked since: ask until this read answers.
      setSavedAutoApprove(false);
      approvalStatus = undefined;
      const previous = connection;
      connection = undefined;
      serversStatus = previous
        ? t('mcp.remote.reloading', 'Remote MCP servers are reloading.')
        : t('mcp.remote.connecting', 'Remote MCP servers are connecting.');
      // The old servers leave before the new list arrives, so a removed server's tools are gone whatever the read says.
      if (previous) changed();
      return previous;
    };
    // Reads the saved servers and approval anew. Each read supersedes the one before it, whose late answer is dropped.
    const refresh = (invocation?: McpInvocation): Promise<void> => {
      const previous = retire();
      const { signal } = current;
      // Connect in the background: a slow server must not hold the session's boot.
      // Wait for every operation even if closing the previous connection fails.
      // Revoke synchronously above. Only post-mount reads cross the invocation boundary.
      const read = async (task: (signal: AbortSignal) => Promise<void>) => {
        if (!invocation) return task(signal);
        let pending: Promise<void> | undefined;
        await invocation.runExit(
          Effect.promise((active) => {
            pending = task(AbortSignal.any([active, signal]));
            return pending;
          }),
          { signal },
        );
        // An interrupted invocation can finish before a late transport closes.
        await pending;
      };
      const tracked: Promise<void> = Promise.allSettled([
        previous?.close(),
        read(readApproval),
        connectServers(signal, invocation),
      ]).then(([closed, approvalRead, connected]) => {
        reads.delete(tracked);
        const notice = (message: string) => context?.host?.context.onNotice(message);
        if (closed.status === 'rejected') notice('Previous remote MCP connection could not close during refresh.');
        if (approvalRead.status === 'rejected') notice('Saved MCP approval refresh failed unexpectedly.');
        if (connected.status === 'rejected') notice('Remote MCP connection refresh failed unexpectedly.');
      });
      reads.add(tracked);
      return tracked;
    };
    // The environment stays blocked until the host applies the selection, so a read waits for the next selection change.
    const host = context?.agent;
    const hostReady = () => host?.inspectCapabilities?.().ready !== false;
    let pendingRefresh = false;
    let waitingForReady: AbortController | undefined;
    const stopWaitingForReady = () => {
      const controller = waitingForReady;
      waitingForReady = undefined;
      controller?.abort();
    };
    const setPendingRefresh = (value: boolean) => {
      pendingRefresh = value;
      pendingSelection = value;
    };
    // HeadlessHostSelection invokes selectionListeners while ready=false and does not re-notify after ready=true.
    // Wait on awaitDispatchReady so pendingSelection clears and remote servers load once selection commits.
    const waitForHostReady = () => {
      if (ended || waitingForReady || !host?.awaitDispatchReady) return;
      const controller = new AbortController();
      waitingForReady = controller;
      void host.awaitDispatchReady({ signal: controller.signal }).then(
        () => {
          if (waitingForReady !== controller) return;
          waitingForReady = undefined;
          if (ended || !pendingRefresh) return;
          if (!hostReady()) {
            waitForHostReady();
            return;
          }
          setPendingRefresh(false);
          void refresh(context?.invocation);
        },
        () => {
          if (waitingForReady === controller) waitingForReady = undefined;
          if (!ended && !controller.signal.aborted)
            context?.host?.context.onNotice('Remote MCP readiness wait failed unexpectedly.');
        },
      );
    };
    const requestRefresh = () => {
      if (ended) return;
      if (!hostReady()) {
        setPendingRefresh(true);
        const previous = retire();
        if (previous) {
          const closing: Promise<void> = Promise.resolve(previous.close())
            .catch(() => {
              context?.host?.context.onNotice('Previous remote MCP connection could not close during refresh.');
            })
            .finally(() => {
              reads.delete(closing);
            });
          reads.add(closing);
        }
        waitForHostReady();
        return;
      }
      stopWaitingForReady();
      setPendingRefresh(false);
      void refresh(context?.invocation);
    };
    const stopListening = service.onChange?.(requestRefresh);
    const stopSelection = selection.subscribe(requestRefresh);
    const stopHostSelection = host?.subscribeSelection?.(() => {
      if (ended || !pendingRefresh || !hostReady()) return;
      stopWaitingForReady();
      setPendingRefresh(false);
      void refresh(context?.invocation);
    });
    if (hostReady()) void refresh();
    else {
      setPendingRefresh(true);
      waitForHostReady();
    }
    return async () => {
      ended = true;
      stopWaitingForReady();
      setPendingRefresh(false);
      stopHostSelection?.();
      stopSelection();
      revision++;
      approval.invalidate();
      stopListening?.();
      current.abort();
      await Promise.allSettled(reads);
      const closing = connection;
      connection = undefined;
      serversStatus = t('mcp.remote.off', 'Remote MCP is off on this host.');
      approvalStatus = undefined;
      setSavedAutoApprove(false);
      changed();
      await closing?.close();
    };
  };
  /** Code mode's `mcp` namespace and direct tool withdrawal, only where the host enabled remote MCP. */
  const attachCodemode = (codemode: PoCodemodeService) => {
    const registration = codemode.register('@agimon-ai/po-mcp', namespace);
    const host = appHost;
    let restriction: PoHeadlessRegistration | undefined;
    const withdraw = () => {
      const excludedTools = mcpToolsCoveredByNamespace(sessionTools.snapshot());
      // Replacing a restriction blocks environment reads until the host reapplies selection.
      if (excludedTools.length === covered.size && excludedTools.every((name) => covered.has(name))) return;
      restriction?.dispose();
      restriction = host?.registerToolRestriction({ excludedTools });
      covered = restriction ? new Set(excludedTools) : new Set();
    };
    withdraw();
    const stopWatching = sessionTools.onChange(withdraw);
    return () => {
      stopWatching();
      restriction?.dispose();
      covered = new Set();
      registration.dispose();
    };
  };
  /** Mirrors the remote tools onto the headless host while the remote binding lasts. */
  const attachTools = (host: PoHeadlessHostService) => {
    const registrations = new Map<string, PoHeadlessRegistration>();
    const reconcile = () => {
      const tools = sessionTools.project();
      const names = new Set(tools.map((tool) => tool.name));
      for (const [name, registration] of registrations) {
        if (names.has(name)) continue;
        registration.dispose();
        registrations.delete(name);
      }
      for (const tool of tools)
        if (!registrations.has(tool.name)) registrations.set(tool.name, host.registerTool(tool));
    };
    const stop = sessionTools.onChange(reconcile);
    reconcile();
    return () => {
      stop();
      for (const registration of registrations.values()) registration.dispose();
      registrations.clear();
    };
  };
  /**
   * Follows the host's remote server binding. The returned release
   * withdraws everything and waits for any remote teardown still closing.
   */
  const mount = async (scope: PoServerScopeService): Promise<() => Promise<void>> => {
    const host = context?.agent;
    const teardowns = new Set<Promise<void>>();
    let stopSelection: (() => void) | undefined;
    let stopRemote: (() => void) | undefined;
    const release = () =>
      runCleanups(
        [
          stopRemote,
          stopSelection,
          async () => {
            await Promise.all(teardowns);
          },
          () => {
            if (appHost === host) appHost = undefined;
          },
          () => privateConnections.dispose(),
        ],
        'MCP edge session release failed.',
      );
    try {
      stopSelection = selection.mount(scope);
      if (host) publishStatuses();
      stopRemote = scope.follow(PO_MCP_REMOTE_SERVERS_CONTRACT, (service) => {
        const closeRemote = attachRemote(scope, service);
        const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, attachCodemode);
        const stopTools = host ? attachTools(host) : undefined;
        return () => {
          stopTools?.();
          stopCodemode();
          // follow cleanups are synchronous; the close is tracked so release waits for it and reports its failure.
          const closing: Promise<void> = closeRemote().finally(() => teardowns.delete(closing));
          teardowns.add(closing);
        };
      });
      return release;
    } catch (error) {
      try {
        await release();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'MCP edge session setup and rollback failed.', {
          cause: error,
        });
      }
      throw error instanceof Error ? error : new Error('MCP edge session services failed to start.', { cause: error });
    }
  };
  return {
    value: {
      privateConnections,
      sessionTools,
      api: [api] as PoApi[],
      commands: [command],
      appMethods: apps.methods,
      testServerTool,
      activity: idleActivity,
      activities: [idleActivity],
    },
    mount,
    onDispose: async () => {
      disposed = true;
      try {
        await privateConnections.dispose();
        const closing = connection;
        connection = undefined;
        await closing?.close();
      } finally {
        apps.dispose();
      }
    },
  };
};
export type McpServerScope = ReturnType<typeof createMcpServerRoot>['value'];

/** The session root's build: the root above, mounted on the level's scope and released when the root closes. */
export const buildMcpServerRoot = Effect.gen(function* () {
  // scope.follow attaches synchronously, before invocation admission opens.
  const run = yield* FiberSet.makeRuntimePromise();
  const mountRunner: McpInvocation = { runExit: (program, options) => run(Effect.exit(program), options) };
  return yield* mountSession((inputs) => createMcpServerRoot({ ...inputs, mountRunner }));
});
