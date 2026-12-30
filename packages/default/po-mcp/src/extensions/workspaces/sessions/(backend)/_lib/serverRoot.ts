import { PO_CHILD_SESSION_MCP_TOOL_CONTRACT } from '@agimon-ai/po-core/childSession';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  type PoHeadlessHostService,
  type PoHeadlessRegistration,
  type PoHeadlessTool,
} from '@agimon-ai/po-core/headless';
import type { PoMcpProjectionResolverService } from '@agimon-ai/po-core/mcpProjection';
import { PO_MCP_STATUS_CONTRACT, type PoMcpStatusService } from '@agimon-ai/po-core/mcpStatus';
import { PO_OAUTH_REDIRECT_CONTRACT, type PoApiContext } from '@agimon-ai/po-core/packageApi';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_ATTACHMENT_FILES_CONTRACT,
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  type PoServerScopeService,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_MCP_CONTRACT, PO_MCP_INSPECTOR_CONTRACT } from '@agimon-ai/po-session/mcpOutbound';
import { PO_ENVIRONMENT_MCP_CONTRACT } from '@agimon-ai/po-vault';
import { Effect, Path } from 'effect';

import type { McpHostRoot } from '../../../../(backend)/_lib/hostRoot';
import hostRoot from '../../../../(backend)/root.server';
import { PO_MCP_PROJECTION_RESOLVER_CONTRACT } from '../../../../../schemas/mcpProjectionResolver';
import { PO_MCP_TOOL_RESOLVER_CONTRACT, type PoMcpToolResolverService } from '../../../../../schemas/mcpToolResolver';
import { createFileTransferTools } from '../../../../../services/fileTransfer';
import { publishMcpLatentOffers } from '../../../../../services/latentOffers';
import { createMcpAppsService } from '../../../../../services/mcpApps';
import { createMcpConnectionsService } from '../../../../../services/mcpConnections';
import { createConsentedFilePublisher } from '../../../../../services/mcpFileParams';
import { createMcpHeadlessToolCatalog, MCP_HEADLESS_TOOLS_CONTRACT } from '../../../../../services/mcpHeadlessTools';
import { MCP_SETTINGS_FILE } from '../../../../../services/mcpHostSettings';
import { createMcpNamespace, mcpToolsCoveredByNamespace } from '../../../../../services/mcpNamespace';
import { createMcpSelection } from '../../../../../services/mcpSession/selection';
import { MCP_SESSION_TOOLS_CONTRACT } from '../../../../../services/mcpSessionTools';
import { createMcpServerRuntime } from '../../../../../services/serverRuntime';
import { PO_MCP_LOCAL_SERVERS_CONTRACT, PO_MCP_SESSION_SERVERS_CONTRACT } from '../../../../../services/sessionServers';
import type { McpEngine } from '../../../../../services/workspaceEngine';
import { type McpInvocation, mountSession } from './sessionCapabilities';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

// The remote edge host supplies its own catalog. Only private connections are common to both hosts.
export const sessionPublications = [
  PO_MCP_CONTRACT,
  PO_MCP_INSPECTOR_CONTRACT,
  PO_MCP_STATUS_CONTRACT,
  PO_MCP_TOOL_RESOLVER_CONTRACT,
  MCP_SESSION_TOOLS_CONTRACT,
  PO_CHILD_SESSION_MCP_TOOL_CONTRACT,
  PO_MCP_LOCAL_SERVERS_CONTRACT,
  PO_MCP_SESSION_SERVERS_CONTRACT,
  MCP_HEADLESS_TOOLS_CONTRACT,
] as const;

/** What the session root borrows from its level. */
export interface McpServerRootContext {
  readonly engine?: McpEngine;
  readonly path: Path.Path;
  /** Aborts when the root closes. */
  readonly signal?: AbortSignal;
  readonly invocation?: McpInvocation;
  readonly host?: { readonly context: PoApiContext };
  /** The session's headless host; absent where a session runs without an agent. */
  readonly agent?: PoHeadlessHostService;
  /** The host root's value: Po-wide MCP settings. */
  readonly root?: McpHostRoot;
  /** The plugin scope, read per use for the vault, file system, OAuth redirect and locale. */
  readonly scope?: PoServerScopeService;
}

export const createMcpServerRoot = (context: McpServerRootContext) => {
  let resolver: PoMcpProjectionResolverService | undefined;
  // Resolved on each read, so a vault bound after this session mounted is still found.
  const serverScope = context?.scope;
  const selection = createMcpSelection();
  let appHost = context?.agent;
  const hostContext = context?.host?.context;
  // Outbound model, widget, and child-session file parameters share one consent flow.
  // Remote share_file instead delegates to the session-bound host restrictions.
  const publishFile =
    hostContext?.shareFile === undefined
      ? undefined
      : createConsentedFilePublisher({
          ...(serverScope === undefined ? {} : { context: serverScope }),
          shareFile: (path, label) => hostContext.shareFile!(path, label),
          host: () => appHost,
          signal: context?.signal,
          invocation: context?.invocation,
        });
  const runtime = createMcpServerRuntime(
    context.path,
    context?.agent?.context?.environment,
    hostContext?.workspaceRoot,
    () => resolver,
    publishFile,
    (afterConnect) => {
      // A connect registers tools, which re-applies the selection in the background; ownership suffices then.
      if (afterConnect && appHost?.isSourceActive?.('@agimon-ai/po-mcp') !== false) return;
      appHost?.assertActive('@agimon-ai/po-mcp');
    },
    () => serverScope?.resolve(PO_ENVIRONMENT_MCP_CONTRACT),
    () => serverScope?.resolve(PO_FS_CONTRACT),
    context?.root && {
      settings: context.root.settings,
      pool: context.root.pool,
      proxyHost: context.root.proxyHost,
      hostRuntime: () => serverScope?.resolve(PO_HOST_RUNTIME_CONTRACT),
      filePath: (environment) => {
        const home =
          hostContext?.homeDirectory ??
          context.agent?.context.configHomeDirectory ??
          serverScope?.resolve(PO_HOST_RUNTIME_CONTRACT)?.homeDirectory ??
          environment.HOME ??
          environment.USERPROFILE;
        if (!home || !context.path) throw new Error('MCP settings need the host home and path service.');
        return context.path.join(poHomeDirectory(home, environment, context.path), MCP_SETTINGS_FILE);
      },
    },
    serverScope,
    () => serverScope?.resolve(PO_OAUTH_REDIRECT_CONTRACT)?.(),
    hostContext?.homeDirectory ?? serverScope?.resolve(PO_HOST_RUNTIME_CONTRACT)?.homeDirectory,
    context?.invocation,
    selection,
    hostContext?.onNotice?.bind(hostContext),
    // The environment stays blocked until the host applies the selection; startup waits for that.
    () => appHost?.inspectCapabilities?.().ready !== false,
    undefined,
    () => {
      const hostProcess = serverScope?.resolve(PO_HOST_PROCESS_CONTRACT);
      const hostRuntime = serverScope?.resolve(PO_HOST_RUNTIME_CONTRACT);
      if (hostProcess === undefined && hostRuntime === undefined) return undefined;
      return {
        ...(hostProcess === undefined ? {} : { pid: hostProcess.pid }),
        ...(hostRuntime?.temporaryDirectory === undefined
          ? {}
          : { temporaryDirectory: hostRuntime.temporaryDirectory }),
      };
    },
    context.engine,
  );
  const generation = `${context?.agent?.context?.sessionId ?? crypto.randomUUID()}:mcp-server`;
  const { session } = runtime;
  const tools = [
    ...runtime.tools,
    ...createFileTransferTools({
      ...context,
      network: () => serverScope?.resolve(PO_HOST_NETWORK_CONTRACT),
      attachmentFiles: () => serverScope?.resolve(PO_ATTACHMENT_FILES_CONTRACT),
      guardedFiles: () => serverScope?.resolve(PO_GUARDED_FILES_CONTRACT),
    }),
  ];
  const connections = createMcpConnectionsService({
    selection,
    vault: () => serverScope?.resolve(PO_ENVIRONMENT_MCP_CONTRACT),
    policy: () => ({ blockedHosts: [] }),
    invocation: context?.invocation,
  });
  // The direct tools code mode withdrew; Apps still call and reopen them through the namespace.
  let covered: ReadonlySet<string> = new Set();
  const apps = createMcpAppsService(
    runtime.sessionTools,
    () => appHost,
    context?.signal,
    connections,
    () => covered,
    serverScope,
  );
  const namespace = createMcpNamespace(
    runtime.sessionTools,
    hostContext?.sessionId,
    apps.retainCodemodeApp,
    runtime.configuredServers,
  );
  const headlessTools = createMcpHeadlessToolCatalog(tools);
  /**
   * Publishes the session's MCP services on the plugin scope and wires code mode, the projection resolver and the
   * headless host. The returned release withdraws everything in reverse; a failed mount releases what it bound.
   */
  const mount = async (scope: PoServerScopeService): Promise<() => Promise<void>> => {
    const releases: (() => void | Promise<void>)[] = [];
    const release = () => runCleanups(releases.toReversed(), 'MCP session release failed.');
    const provide = async <T>(contract: PoServiceContract<T>, value: T) => {
      releases.push(await scope.provide(contract, value));
    };
    try {
      releases.push(() =>
        runCleanups([() => connections.dispose(), () => runtime.dispose()], 'MCP session resources failed to close.'),
      );
      releases.push(selection.mount(scope));
      releases.push(
        scope.follow(PO_ENVIRONMENT_MCP_CONTRACT, (vault) =>
          vault.registerPreviewServers?.(() => session.previewServers()),
        ),
      );
      await provide(PO_MCP_CONTRACT, runtime.mcp);
      await provide(PO_MCP_INSPECTOR_CONTRACT, runtime.inspector);
      await provide(PO_MCP_STATUS_CONTRACT, {
        generation,
        getSnapshot: () => session.getSnapshot(),
        onChange: (listener) => session.onChange(listener),
      } satisfies PoMcpStatusService);
      await provide(PO_MCP_TOOL_RESOLVER_CONTRACT, {
        generation,
        resolve: (selectors) => session.resolveToolSelectors(selectors),
      } satisfies PoMcpToolResolverService);
      await provide(MCP_SESSION_TOOLS_CONTRACT, runtime.sessionTools);
      await provide(PO_CHILD_SESSION_MCP_TOOL_CONTRACT, runtime.childTool);
      await provide(PO_MCP_LOCAL_SERVERS_CONTRACT, runtime.localServers);
      await provide(PO_MCP_SESSION_SERVERS_CONTRACT, runtime.sessionServers);
      await provide(MCP_HEADLESS_TOOLS_CONTRACT, headlessTools);
      const host = context?.agent;
      releases.push(
        scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
          const registration = codemode.register('@agimon-ai/po-mcp', namespace);
          // The mcp namespace reaches every model-visible tool, MCP Apps' included, so their direct declarations leave
          // the model's context while code mode is bound. An App opens from the code-mode call's card instead.
          let testRegistration: ReturnType<typeof codemode.register> | undefined;
          let testRestriction: PoHeadlessRegistration | undefined;
          const reconcileHelp = () => {
            if (runtime.isHelpActive() && !testRegistration) {
              testRegistration = codemode.register('@agimon-ai/po-mcp', runtime.testServerNamespace);
              testRestriction = host?.registerToolRestriction({
                excludedTools: ['mcp_test_server'],
                reason: 'superseded',
              });
            } else if (!runtime.isHelpActive()) {
              testRestriction?.dispose();
              testRestriction = undefined;
              testRegistration?.dispose();
              testRegistration = undefined;
            }
          };
          const stopHelp = runtime.onHelpChange(reconcileHelp);
          reconcileHelp();
          let restriction: PoHeadlessRegistration | undefined;
          const withdraw = () => {
            const excludedTools = mcpToolsCoveredByNamespace(runtime.sessionTools.snapshot());
            // Replacing a restriction blocks environment reads until the host reapplies selection.
            if (excludedTools.length === covered.size && excludedTools.every((name) => covered.has(name))) return;
            restriction?.dispose();
            restriction = excludedTools.length === 0 ? undefined : host?.registerToolRestriction({ excludedTools });
            covered = restriction ? new Set(excludedTools) : new Set();
          };
          withdraw();
          const stopWatching = runtime.sessionTools.onChange(withdraw);
          return () => {
            stopHelp();
            testRestriction?.dispose();
            testRegistration?.dispose();
            stopWatching();
            restriction?.dispose();
            covered = new Set();
            registration.dispose();
          };
        }),
      );
      releases.push(
        scope.follow(PO_MCP_PROJECTION_RESOLVER_CONTRACT, (bound) => {
          resolver = bound;
          runtime.onResolverAvailable();
          return () => {
            if (resolver === bound) resolver = undefined;
          };
        }),
      );
      if (host) releases.push(attachHeadlessHost(host));
      return release;
    } catch (error) {
      try {
        await release();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'MCP session setup and rollback failed.', { cause: error });
      }
      throw error instanceof Error ? error : new Error('MCP session services failed to start.', { cause: error });
    }
  };
  const attachHeadlessHost = (host: PoHeadlessHostService) => {
    appHost = host;
    const registrations = new Map<string, { tool: PoHeadlessTool; registration: PoHeadlessRegistration }>();
    const reconcile = () => {
      const projected = runtime.sessionTools.project();
      const names = new Set(projected.map((tool) => tool.name));
      for (const [name, entry] of registrations) {
        if (names.has(name)) continue;
        entry.registration.dispose();
        registrations.delete(name);
      }
      for (const tool of projected) {
        const previous = registrations.get(tool.name);
        if (previous?.tool === tool) continue;
        previous?.registration.dispose();
        registrations.set(tool.name, { tool, registration: host.registerTool(tool) });
      }
    };
    // Subscribe before reading cached declarations or discovery can race registration.
    const stopTools = runtime.sessionTools.onChange(reconcile);
    const stopLatent = serverScope ? publishMcpLatentOffers(serverScope, () => host.context.selection) : undefined;
    const stopSelection = host.subscribeSelection((selection, applied) =>
      runtime.onSelectionChange(selection, applied),
    );
    reconcile();
    return () => {
      if (appHost === host) appHost = undefined;
      stopTools();
      stopSelection();
      stopLatent?.();
      for (const entry of registrations.values()) entry.registration.dispose();
      registrations.clear();
    };
  };
  return {
    value: { ...runtime, privateConnections: connections, appMethods: apps.methods, headlessTools },
    activities: runtime.activities,
    mount,
    onDispose: () =>
      runCleanups(
        [() => connections.dispose(), () => runtime.dispose(), () => apps.dispose()],
        'MCP session resources failed to close.',
      ),
  };
};
export type McpServerScope = ReturnType<typeof createMcpServerRoot>['value'];

/** The session root's build: the runtime above, mounted on the level's scope and released when the root closes. */
export const buildMcpServerRoot = Effect.gen(function* () {
  const root = yield* hostRoot.tag;
  const path = yield* Path.Path;
  return yield* mountSession((inputs) => createMcpServerRoot({ ...inputs, root, path }));
});
