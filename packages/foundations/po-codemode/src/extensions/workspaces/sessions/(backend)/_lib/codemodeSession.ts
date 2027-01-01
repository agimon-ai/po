import { PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_BACKGROUND_WORK_CONTRACT, type BackgroundWorkProviderHandle } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT, PO_CODEMODE_FILES_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoOperationCall } from '@agimon-ai/po-core/operationHook';
import { PO_SESSION_FILES_CONTRACT } from '@agimon-ai/po-core/platform';
import { PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { PO_PACKAGE_RESOURCE_CONTRACT, PO_RESOURCE_MANAGER_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import {
  PO_AUDIT_TRAIL_CONTRACT,
  PO_BROWSER_CONTRACT,
  PO_FS_CONTRACT,
  PO_ISOLATE_CONTRACT,
  PO_NPM_CONTRACT,
  PO_REMOTE_ISOLATE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_TRANSACTION_FACTORY_CONTRACT } from '@agimon-ai/po-core/serverTransaction';
import {
  PO_SHELL_VARIABLES_CONTRACT,
  PO_SUPERVISED_SHELL_CONTRACT,
  type PoShellEnvironmentBinding,
} from '@agimon-ai/po-core/shell';
import { createPoTelemetry, sanitizeTelemetryAttributes } from '@agimon-ai/po-core/telemetry';
import { Cause, Effect, Exit, Layer, Logger, Option, Path } from 'effect';

import { CODEMODE_BACKGROUND_TYPE } from '../../../../../constants/backgroundScripts';
import { CodemodeOperationError } from '../../../../../dataTypes/CodemodeOperationError';
import { REMOTE_DEFAULT_EXEC_TIMEOUT_MS, REMOTE_MAX_EXEC_TIMEOUT_MS } from '../../../../../schemas/codemodeTools';
import { createCodemodeRegistry } from '../../../../../services/codemodeRegistry';
import { FileSystemCodemodeScriptsService } from '../../../../../services/codemodeScripts';
import {
  createCodemodeTools,
  type CodemodeTools,
  type CodemodeToolsLocalization,
} from '../../../../../services/codemodeTools';
import { createFilesNamespace } from '../../../../../services/filesNamespace';
import { FS_OPERATIONS } from '../../../../../services/fsModule';
import { LlmConfigService, PO_CODEMODE_LLM_CONFIG_CONTRACT } from '../../../../../services/llmConfig';
import { createLlmNamespace } from '../../../../../services/llmNamespace';
import { CODEMODE_MCP_TOOLS_CONTRACT, type CodemodeMcpToolCatalog } from '../../../../../services/mcpTools';
import { createPageNamespace } from '../../../../../services/pageNamespace';
import { createShellNamespace } from '../../../../../services/shellNamespace';
import { WorkspaceEngine } from '../../../../../services/workspaceEngine';

/** What the session's routed tools, command and route read from the root. */
export type CodemodeServerScope = CodemodeTools & {
  readonly registry: ReturnType<typeof createCodemodeRegistry>;
  readonly mcpTools: CodemodeMcpToolCatalog;
};

/** Private to this plugin: the session state the routed tools, command and route read. */
export const CODEMODE_SESSION = defineServiceContract<CodemodeServerScope>()('po/codemode-session', {
  scope: 'session',
  description: 'The code-mode session state (registry, local and remote tools) shared by this package.',
});

/** One registry per session: contributors register into it, `discover` and `exec` read it. */
const buildSession = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const invocation = yield* PoInvocation;
  // Captured at build: callbacks may run after the scope stops serving its host.
  const { context } = host;
  const onNotice = (message: string): void => context.onNotice(message);
  const warn = (message: string, detail?: unknown): void => {
    const suffix =
      detail === undefined
        ? ''
        : `: ${detail instanceof Error ? detail.message : typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    onNotice(`po-codemode: ${message}${suffix}`);
  };
  // A session without an agent (remote MCP only) still gets the registry and the remote tools.
  const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
  const lifetime = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => runCleanups(cleanups.toReversed(), 'Code mode session cleanup failed.')),
  );
  let local: { liveObjects: boolean } | undefined;
  let remote: { liveObjects: boolean } | undefined;
  let hasFiles = false;
  cleanups.push(
    scope.follow(PO_ISOLATE_CONTRACT, ({ liveObjects }) => {
      local = { liveObjects };
      return () => {
        local = undefined;
      };
    }),
    scope.follow(PO_FS_CONTRACT, () => {
      hasFiles = true;
      return () => {
        hasFiles = false;
      };
    }),
  );
  const registry = createCodemodeRegistry({
    cellFactory: Option.getOrUndefined(yield* Effect.serviceOption(PO_TRANSACTION_FACTORY_CONTRACT)),
    isActive: (source) => agent?.isSourceActive(source) ?? true,
    // Minimal hosts without `matches` fail closed for any `when`-gated namespace.
    matches: (when) => agent?.matches?.(when) ?? false,
    boundedAvailable: () => (remote ?? local)?.liveObjects === false,
    operations: () => (local?.liveObjects && hasFiles ? FS_OPERATIONS : []),
  });
  let temporaryDirectory: string | undefined;
  cleanups.push(
    scope.follow(PO_SESSION_FILES_CONTRACT, (files) => {
      temporaryDirectory = files.temporaryDirectory;
      return () => {
        temporaryDirectory = undefined;
      };
    }),
  );
  const runStorage = async <A, E>(program: Effect.Effect<A, E>): Promise<A> => {
    const exit = await invocation.runExit(program);
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
    return exit.value;
  };
  const hostPath = yield* Path.Path;
  const scripts = new FileSystemCodemodeScriptsService({
    run: runStorage,
    registry,
    fs: () => scope.resolve(PO_FS_CONTRACT),
    temporaryDirectory: () => temporaryDirectory,
    path: hostPath,
  });
  if (typeof agent?.subscribeSelection === 'function') {
    // Mode toggles flip `when`-gated namespaces and bump activation generations, revoking bound members.
    cleanups.push(agent.subscribeSelection(() => registry.refresh()));
    const files = createFilesNamespace(
      registry,
      agent,
      cleanups,
      yield* PO_PACKAGE_RESOURCE_CONTRACT,
      async (report) => {
        const audit = scope.resolve(PO_AUDIT_TRAIL_CONTRACT);
        if (!audit) return;
        await audit.recordCommitted({
          resource: { kind: 'file', path: report.path },
          action: report.action,
          producer: report.producer,
          mutationKey: report.mutationKey,
        });
      },
      yield* WorkspaceEngine,
    );
    cleanups.push(
      scope.follow(PO_ISOLATE_CONTRACT, () => {
        files.isolate(true);
        return () => files.isolate(false);
      }),
    );
    cleanups.push(yield* Effect.promise(() => scope.provide(PO_CODEMODE_FILES_CONTRACT, files)));
  }
  const execution = agent?.context;
  const bashActive = (callerToolNames?: readonly string[]): boolean => {
    if (callerToolNames !== undefined && !callerToolNames.includes('bash')) return false;
    try {
      // Use the applied tool, not just the presence of a shell transport.
      return agent?.toolSurface?.readSurface().tools.some((tool) => tool.name === 'bash') === true;
    } catch {
      // The surface is unavailable during preparation and after disposal.
      return false;
    }
  };
  const config = execution
    ? new LlmConfigService({
        run: runStorage,
        fs: () => scope.resolve(PO_FS_CONTRACT),
        path: hostPath,
        environment: execution.environment,
        homeDirectory: host.context.homeDirectory,
      })
    : undefined;
  if (execution && config) {
    cleanups.push(scope.follow(PO_CONFIG_CONTRACT, (service) => config.bind(() => service.getSnapshot())));
    const registration = registry.register(
      '@agimon-ai/po-codemode',
      createLlmNamespace({ run: runStorage, context: execution, config: () => config.current() }),
    );
    let supervisedAvailable = false;
    let shellAvailable = false;
    cleanups.push(
      scope.follow(PO_SUPERVISED_SHELL_CONTRACT, () => {
        supervisedAvailable = true;
        return () => {
          supervisedAvailable = false;
        };
      }),
      scope.follow(PO_SHELL_CONTRACT, () => {
        shellAvailable = true;
        return () => {
          shellAvailable = false;
        };
      }),
    );
    const shellRegistration = registry.register(
      '@agimon-ai/po-codemode',
      createShellNamespace({
        run: runStorage,
        context: execution,
        variables: () => scope.resolve(PO_SHELL_VARIABLES_CONTRACT),
        hasSupervised: () => supervisedAvailable,
        hasShell: () => shellAvailable,
        supervised: () => scope.resolve(PO_SUPERVISED_SHELL_CONTRACT),
        shell: () => scope.resolve(PO_SHELL_CONTRACT),
        bashActive,
      }),
    );
    cleanups.push(() => {
      registration.dispose();
      shellRegistration.dispose();
    });
    // Only hosts that bind a remote browser (Cloudflare with PO_CLOUD_WEB on) get `page` from here.
    cleanups.push(
      scope.follow(PO_BROWSER_CONTRACT, (browser) => {
        const pageRegistration = registry.register(
          '@agimon-ai/po-codemode',
          createPageNamespace({ run: runStorage, context: execution, browser }),
        );
        return () => pageRegistration.dispose();
      }),
    );
  }
  let background: BackgroundWorkProviderHandle | undefined;
  // Stopping jobs also fires change callbacks. A retired generation must not overwrite its successor's snapshot.
  let disposing = false;

  // The page's Runners group reads this snapshot through the codemode_background hub channel.
  const publishScripts = (): void => {
    if (disposing || !execution) return;
    // A detached completion can arrive after retirement but before the finalizer starts.
    // Only handle revoked access here; failures from publish itself must surface.
    let directEvents: typeof context.directEvents;
    try {
      directEvents = context.directEvents;
    } catch (error) {
      if (error instanceof Error && error.message === 'Host activation ended.') return;
      throw error;
    }
    directEvents?.publish(CODEMODE_BACKGROUND_TYPE, execution.sessionId, {
      scripts: tools.backgroundScripts(execution.sessionId),
      recent: tools.recentBackgroundScripts(execution.sessionId),
    });
  };
  const runOperation = async <T>(
    call: PoOperationCall,
    perform: (args: readonly unknown[]) => Promise<T>,
    runSignal?: AbortSignal,
  ) => {
    if (agent?.runOperation) return agent.runOperation(call, perform, runSignal);
    return { status: 'executed' as const, value: await perform(call.args), notes: [] };
  };
  const currentLoggers = yield* Logger.CurrentLoggers;
  const hasHostLogger = [...currentLoggers].some(
    (logger) => logger !== Logger.defaultLogger && logger !== Logger.tracerLogger,
  );
  const fallbackTelemetry =
    execution !== undefined && !hasHostLogger
      ? createPoTelemetry({
          serviceName: 'po-codemode',
          cwd: execution.cwd,
          env: execution.environment,
          enableTraces: false,
          warn: (message) => warn(message),
        })
      : undefined;
  const recordEvent =
    execution === undefined
      ? undefined
      : hasHostLogger
        ? (event: string, attributes: Readonly<Record<string, string | number | boolean>>) => {
            void invocation.runExit(
              Effect.logDebug(event).pipe(
                Effect.annotateLogs({
                  ...sanitizeTelemetryAttributes({ ...attributes, 'session.id': execution.sessionId }),
                  'service.name': 'po-codemode',
                }),
                Effect.updateService(
                  Logger.CurrentLoggers,
                  (loggers) =>
                    new Set(
                      [...loggers].filter(
                        (logger) => logger !== Logger.defaultLogger && logger !== Logger.tracerLogger,
                      ),
                    ),
                ),
              ),
            );
          }
        : (event: string, attributes: Readonly<Record<string, string | number | boolean>>) => {
            if (disposing || !fallbackTelemetry) return;
            void fallbackTelemetry
              .recordDebug(event, sanitizeTelemetryAttributes({ ...attributes, 'session.id': execution.sessionId }))
              .catch(() => warn(`Codemode telemetry failed for ${event}.`));
          };
  // Language and locale are optional and may rebind while the session runs, so read them per message.
  const localization: CodemodeToolsLocalization = {
    translate: (key, fallback, vars) =>
      scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars),
    logger: { warn },
  };
  const effects = { runExit: invocation.runExit.bind(invocation) };
  let sawEnvironmentProvider = false;
  let sawBindingProvider = false;
  const readEnvironmentBinding = async (): Promise<PoShellEnvironmentBinding | undefined> => {
    const provider = scope.resolve(PO_SHELL_VARIABLES_CONTRACT);
    if (!provider) {
      if (sawEnvironmentProvider || sawBindingProvider)
        throw new Error('Environment changed. Start this action again.');
      return undefined;
    }
    sawEnvironmentProvider = true;
    if (provider.binding) {
      sawBindingProvider = true;
      return runStorage(provider.binding());
    }
    if (provider.snapshot) {
      sawBindingProvider = true;
      const snapshot = await runStorage(provider.snapshot());
      return { profileId: snapshot.profileId, generation: snapshot.generation };
    }
    if (sawBindingProvider) throw new Error('Environment changed. Start this action again.');
    return undefined;
  };
  const approvalBindings = new Map<string, PoShellEnvironmentBinding>();
  const admission = { resources: scope.resolve(PO_RESOURCE_MANAGER_CONTRACT), resourceSession: execution?.sessionId };
  const tools = createCodemodeTools(
    {
      ...admission,
      registry,
      isolate: () => scope.resolve(PO_ISOLATE_CONTRACT),
      discovery: (bounded) => {
        if (!bounded) return local;
        const capability = remote ?? local;
        return capability?.liveObjects === false ? capability : undefined;
      },
      restrictedIsolate: () => scope.resolve(PO_REMOTE_ISOLATE_CONTRACT),
      npm: () => scope.resolve(PO_NPM_CONTRACT),
      bashActive,
      deniedImports: async () => (await config?.current())?.deniedImports ?? [],
      fs: () => scope.resolve(PO_FS_CONTRACT),
      path: hostPath,
      audit: () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT),
      scripts,
      signal: lifetime.signal,
      onBackgroundChange: () => {
        background?.update();
        publishScripts();
      },
      onBackgroundProgress: () => {
        publishScripts();
      },
      approval: () => scope.resolve(PO_APPROVAL_CONTRACT),
      runOperation,
      environmentBinding: readEnvironmentBinding,
      approvalBindings,
      ...(recordEvent ? { recordEvent } : {}),
    },
    localization,
    effects,
  );
  const remoteTools = createCodemodeTools(
    {
      ...admission,
      registry,
      isolate: () => scope.resolve(PO_REMOTE_ISOLATE_CONTRACT),
      bashActive,
      path: hostPath,
      signal: lifetime.signal,
      discovery: () => (remote?.liveObjects === false ? remote : undefined),
      allowBackground: false,
      defaultTimeoutMs: REMOTE_DEFAULT_EXEC_TIMEOUT_MS,
      maxTimeoutMs: REMOTE_MAX_EXEC_TIMEOUT_MS,
      approval: () => scope.resolve(PO_APPROVAL_CONTRACT),
      runOperation,
      environmentBinding: readEnvironmentBinding,
      approvalBindings,
      ...(recordEvent ? { recordEvent } : {}),
    },
    localization,
    effects,
  );
  // Runs last: namespaces outlive the jobs that use them.
  cleanups.push(() => lifetime.abort());
  const remoteListeners = new Set<() => void>();
  // Stop both job sets even on partial mount failure, before withdrawing namespaces.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      disposing = true;
      remoteListeners.clear();
      yield* Effect.forEach([tools, remoteTools], (service) => Effect.promise(() => service.dispose()), {
        concurrency: 2,
        discard: true,
      });
      approvalBindings.clear();
      if (fallbackTelemetry) {
        yield* Effect.tryPromise({
          try: () => fallbackTelemetry.shutdown(),
          catch: (cause) => new CodemodeOperationError({ cause }),
        }).pipe(Effect.catch(() => Effect.logWarning('Code-mode telemetry shutdown failed.')));
      }
    }),
  );
  const notifyRemote = (): void => {
    for (const listener of remoteListeners) listener();
  };
  cleanups.push(
    scope.follow(PO_REMOTE_ISOLATE_CONTRACT, ({ liveObjects }) => {
      remote = { liveObjects };
      notifyRemote();
      return () => {
        remote = undefined;
        notifyRemote();
      };
    }),
  );
  const mcpToolCatalog: CodemodeMcpToolCatalog = {
    get: (name) => (name === 'discover' ? remoteTools.discover : remoteTools.exec),
    subscribe: (listener) => {
      remoteListeners.add(listener);
      return () => {
        remoteListeners.delete(listener);
      };
    },
  };
  // Approved gated members replay here, as the main agent, once the person approves.
  if (execution)
    cleanups.push(
      scope.follow(PO_APPROVAL_CONTRACT, (approval) =>
        approval.registerExecutor('codemode', (call, signal) => tools.runApproved(call, signal, execution.sessionId)),
      ),
    );
  cleanups.push(
    scope.follow(PO_BACKGROUND_WORK_CONTRACT, (coordinator) => {
      const registration = coordinator.register(tools.backgroundWork);
      background = registration;
      return () => {
        if (background === registration) background = undefined;
        registration.dispose();
      };
    }),
  );
  if (agent?.refreshToolDescriptions) {
    // The admitted Bash surface is unreadable during initial selection. Later package
    // registrations can change the catalog without a selection change.
    const refresh = () => agent.refreshToolDescriptions!();
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        agent.registerHook({
          name: 'codemode-guidance',
          description: 'Refresh code mode guidance after tool admission.',
          event: 'session_ready',
          stage: 'prepare',
          handle: refresh,
        }),
      ),
      (ready) => Effect.sync(() => ready.dispose()),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        registry.subscribe(() => {
          void refresh().catch((error: unknown) => warn('Could not refresh tool guidance', error));
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
  }
  // The LLM policy exists only with an agent, so it is bound here rather than through `services`.
  if (config) {
    const withdraw = yield* Effect.promise(() => scope.provide(PO_CODEMODE_LLM_CONFIG_CONTRACT, config));
    cleanups.push(withdraw);
  }
  // Publish an initial empty snapshot so newly opened sessions immediately know inspect capabilities.
  publishScripts();
  const value: CodemodeServerScope = { registry, mcpTools: mcpToolCatalog, ...tools };
  return value;
});

const sessionLayer = Layer.effect(CODEMODE_SESSION, buildSession);
// The public contracts are views of the session state, built on top of it.
export const contractsLayer = Layer.mergeAll(
  Layer.effect(
    PO_CODEMODE_CONTRACT,
    Effect.map(CODEMODE_SESSION, (session): PoCodemodeService => session.registry),
  ),
  Layer.effect(
    CODEMODE_MCP_TOOLS_CONTRACT,
    Effect.map(CODEMODE_SESSION, (session) => session.mcpTools),
  ),
).pipe(Layer.provideMerge(sessionLayer));
