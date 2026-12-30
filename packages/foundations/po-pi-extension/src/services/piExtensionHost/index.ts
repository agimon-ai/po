import type { PoAsyncContextService, PoHostCryptoService, PoHostNetworkService } from '@agimon-ai/po-contract';
import {
  connectPoExtensionRunnerHost,
  PO_EXTENSION_RUNNER_SERVER_SERVICES_CONTRACT,
} from '@agimon-ai/po-core/extensionRunnerHost';
import type {
  PiExtensionHost,
  PoPiExtensionSupport,
  ProviderSessionAdmission,
  ToolPromptEntry,
} from '@agimon-ai/po-core/piExtensionSupport';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  ExtensionRunner,
  ModelRegistry,
  SettingsManager,
  type Extension,
  type ModelRuntime,
} from '@earendil-works/pi-coding-agent';
import { Cause, Context, Effect, Exit, type Path, References, Scope } from 'effect';

import { PiExtensionHostError } from '../../dataTypes/piExtensionHostErrors';
import type { AntigravityPool } from './antigravityPool';
import { readPiWindow, bridgedSessionSync, createBridgedSessionManager } from './bridgedSessionManager';
import { resolveDefaultTheme, createHeadlessUiContext } from './headlessUiContext';
import { createHostActions } from './hostActions';
import { createHostContext } from './hostContext';
import { createHostEvents } from './hostEvents';
import { executePiTool, toHarnessTool, loadPiSkills } from './hostHelpers';
import { createPiExtensionHostState } from './hostState';
import type { PiExtensionHostOptions } from './hostTypes';
import {
  preloadPiExtensions,
  resolveProviderPackageEntries,
  type AntigravityMcpCapabilities,
} from './providerExtensions';

interface HostEffects {
  readonly owner?: Scope.Scope;
  readonly runExit: Context.Service.Shape<typeof PoInvocation>['runExit'];
  readonly runCleanup: (program: Effect.Effect<void>) => Promise<void>;
}

// Standalone CLI callers do not have a mounted plugin generation.
function standaloneEffects(): HostEffects {
  const context = Context.make(References.MinimumLogLevel, 'Info');
  const run = Effect.runPromiseWith(context);
  return { runExit: Effect.runPromiseExitWith(context), runCleanup: run };
}

export function createPiExtensionHost(
  options: PiExtensionHostOptions,
  asyncContext: PoAsyncContextService,
  effects = standaloneEffects(),
): PiExtensionHost {
  const host = createPiExtensionHostState(options, asyncContext, effects.runExit);
  const {
    cwd,
    agentDir,
    models,
    runtime,
    preload,
    turnEntryIds,
    toolArguments,
    resetBackfill,
    report,
    activeTools,
    requireRunner,
    wrapPiExtensionLive,
  } = host;
  const { actions, contextActions } = createHostActions(host);
  const { onHarnessEvent } = createHostEvents(host);
  const { transformContext, beforeCompaction } = createHostContext(host);

  const scope = effects.owner ? Scope.forkUnsafe(effects.owner) : Scope.makeUnsafe();
  const lifetime = new AbortController();
  let started = false;
  let closing: Promise<void> | undefined;
  const shutdown = () => {
    lifetime.abort();
    return (closing ??= effects.runCleanup(Scope.close(scope, Exit.void)));
  };
  const cleanup = Effect.gen(function* () {
    lifetime.abort();
    resetBackfill();
    host.shuttingDown = true;
    host.pendingRead++;
    host.sessionSync = undefined;
    host.sessionManager = undefined;
    host.runMessages = [];
    turnEntryIds.clear();
    toolArguments.clear();
    options.onHistorySize?.(0);
    host.runnerConnection = undefined;
    const runner = host.runner;
    if (runner) yield* Effect.promise(() => runner.emit({ type: 'session_shutdown', reason: 'quit' }));
  });
  const load = Effect.gen(function* () {
    if (!preload) return;
    // Unsubscribe first, then emit session_shutdown, then close the runner connection.
    const connectionScope = yield* Scope.fork(scope);
    yield* Effect.addFinalizer(() => cleanup);
    const lane = runtime.conversationId;
    const epoch = host.backfillEpoch;
    const window = yield* Effect.tryPromise({
      try: () => readPiWindow(runtime),
      catch: (cause) => new PiExtensionHostError({ cause }),
    });
    const { entries } = window;
    // A resumed session has already spent context that no future event will re-announce,
    // so the counter starts from what history measured rather than from zero.
    host.contextTokens = window.contextTokens;
    host.servedWindow = window.servedWindow ?? null;
    host.windowedCompaction = entries.findLast((entry) => entry.type === 'compaction')?.id;

    const loaded: Extension[] = [...preload.extensions];

    host.sessionManager = yield* Effect.tryPromise({
      try: () =>
        createBridgedSessionManager(
          runtime,
          cwd,
          options.onNotice ?? ((message) => void effects.runExit(Effect.logWarning(message))),
          entries,
          options.onHistorySize,
        ),
      catch: (cause) => new PiExtensionHostError({ cause }),
    });
    const manager = host.sessionManager;
    host.sessionSync = bridgedSessionSync.get(manager);
    if (host.sessionSync === undefined) throw new Error('The live Pi session bridge was not initialized');

    // Navigation clears this watermark just like later context watermarks. Do not seed
    // from an older pin or a tip that Pi could not represent in the opening mirror.
    const tip = entries.at(-1);
    if (
      tip &&
      tip.id === window.leafId &&
      manager.getLeafId() === tip.id &&
      epoch === host.backfillEpoch &&
      lane === runtime.conversationId
    )
      host.backfill = { lane, seq: tip.seq, openingLeaf: tip.id };

    host.runner = new ExtensionRunner(
      loaded.map(wrapPiExtensionLive),
      preload.runtime,
      cwd,
      manager,
      new ModelRegistry(models),
    );
    const createContext = host.runner.createContext.bind(host.runner);
    const sync = host.sessionSync;
    host.runner.createContext = () => {
      const context = createContext();
      const get = Object.getOwnPropertyDescriptor(context, 'sessionManager')?.get?.bind(context);
      if (!get) throw new Error('Pi no longer exposes the synchronous sessionManager getter');
      return Object.defineProperty(context, 'sessionManager', {
        get() {
          get(); // Keep Pi's active-runner guard before opening the mirror.
          return sync.open();
        },
      });
    };
    // 'rpc' is the accurate mode for a server with no terminal, and it must be set before any
    // extension runs. Provider registrations were already drained against this same ModelRuntime
    // by preloadPiExtensions, so bindCore finds an empty queue here.
    host.runner.setUIContext(createHeadlessUiContext(options.client, resolveDefaultTheme(host.runner)), 'rpc');
    host.runner.bindCore(actions, contextActions);

    host.registered = loaded.flatMap((extension) => [...extension.tools.values()]);
    host.tools = host.registered.map((tool) =>
      toHarnessTool(tool, requireRunner, (name) => host.activeNames.has(name)),
    );
    host.activeNames = new Set(host.tools.map((tool) => tool.name));
    // Subscribe before extension lifecycle handlers run: those handlers may write history,
    // and missing their entry_added acknowledgement would permanently stale this mirror.
    yield* Effect.acquireRelease(
      Effect.sync(() => runtime.onEvent(onHarnessEvent)),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    const initialLifecycle = yield* Effect.tryPromise({
      try: () => runtime.readLifecycle(),
      catch: (cause) => new PiExtensionHostError({ cause }),
    });
    host.currentOperation = initialLifecycle.operation?.kind ?? null;
    host.retainedQueuedMessages =
      Number(
        (yield* Effect.tryPromise({
          try: () => runtime.readState(),
          catch: (cause) => new PiExtensionHostError({ cause }),
        })).pendingMessageCount,
      ) || 0;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        runtime.onPresentationFrame((frame) => {
          if (frame.type !== 'lifecycle_update' || !frame.lifecycle || typeof frame.lifecycle !== 'object') return;
          const lifecycle = frame.lifecycle as Awaited<ReturnType<typeof runtime.readLifecycle>>;
          // The visible queue excludes retained nonqueue inputs. Pending checks must
          // still account for those inputs, including legacy unknown-origin records.
          const read = ++host.pendingRead;
          void effects.runExit(
            Effect.tryPromise({
              try: () => runtime.readState(),
              catch: (cause) => new PiExtensionHostError({ cause }),
            }).pipe(
              Effect.tap((state) =>
                Effect.sync(() => {
                  if (!host.shuttingDown && read === host.pendingRead)
                    host.retainedQueuedMessages = Number(state.pendingMessageCount) || 0;
                }),
              ),
              Effect.catch((error) => Effect.sync(() => report('pending_messages', error.cause))),
            ),
            { signal: lifetime.signal },
          );
          host.currentOperation = lifecycle.operation?.kind ?? null;
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    // Pi opens session-scoped extension services before resource discovery. Po tool
    // restrictions depend on the same ordering.
    if (preload.events !== undefined) {
      const events = preload.events;
      host.runnerConnection = yield* Scope.provide(
        Effect.acquireRelease(
          Effect.tryPromise({
            try: () => connectPoExtensionRunnerHost({ events }, 'headless-pi-extension-host', { optional: true }),
            catch: (cause) => new PiExtensionHostError({ cause }),
          }),
          (connection) => (connection ? Effect.promise(() => connection.dispose()) : Effect.void),
        ),
        connectionScope,
      );
      if (host.runnerConnection !== undefined && options.serverServices !== undefined) {
        if (options.serverServices.sessionId !== runtime.sessionId)
          throw new Error('Server services belong to a different session');
        const { root } = host.runnerConnection;
        const services = options.serverServices;
        yield* Effect.tryPromise({
          try: () => root.bind(PO_EXTENSION_RUNNER_SERVER_SERVICES_CONTRACT, services),
          catch: (cause) => new PiExtensionHostError({ cause }),
        });
      }
    }
    const runner = host.runner;
    yield* Effect.tryPromise({
      try: () => runner.emit({ type: 'session_start', reason: 'startup' }),
      catch: (cause) => new PiExtensionHostError({ cause }),
    });
    host.skills = yield* Effect.tryPromise({
      try: () => loadPiSkills(runner, cwd, agentDir, options.onNotice, options.files),
      catch: (cause) => new PiExtensionHostError({ cause }),
    });
  });

  const contextHooks = {
    hasContextTransform: () =>
      Boolean(host.runner?.hasHandlers('context') || host.runner?.hasHandlers('context_with_system')),
    async syncHistory() {
      await transformContext([], false);
    },
  };

  return {
    ...contextHooks,
    transformContext,
    beforeCompaction,
    get tools() {
      return activeTools();
    },

    get toolGuidance(): readonly ToolPromptEntry[] {
      // Filtered alongside `tools`: guidance for a hidden tool would otherwise keep instructing the
      // model to call something it cannot see.
      return host.registered
        .filter((tool) => host.activeNames.has(tool.definition.name))
        .map((tool) => ({
          name: tool.definition.name,
          ...(tool.definition.promptSnippet === undefined ? {} : { promptSnippet: tool.definition.promptSnippet }),
          ...(tool.definition.promptGuidelines === undefined
            ? {}
            : { promptGuidelines: tool.definition.promptGuidelines }),
        }));
    },

    get skills() {
      return host.skills;
    },

    getService<T>(name: string): T | undefined {
      return host.runnerConnection?.root.lookup(name) as T | undefined;
    },
    executeTool(name, toolCallId, parameters, signal, onUpdate) {
      const tool = host.registered.find((entry) => entry.definition.name === name);
      if (tool === undefined) throw new Error(`Unknown Pi extension tool '${name}'`);
      return executePiTool(
        tool,
        requireRunner,
        (candidate) => host.activeNames.has(candidate),
        toolCallId,
        parameters,
        signal,
        onUpdate,
      );
    },

    async load() {
      if (started || lifetime.signal.aborted) throw new Error('The Pi extension host was loaded more than once');
      if (preload === undefined || preload.extensions.length === 0) return;
      started = true;
      const exit = await effects.runExit(Scope.provide(load, scope), { signal: lifetime.signal });
      if (Exit.isFailure(exit)) {
        await shutdown();
        const error = Cause.squash(exit.cause);
        throw error instanceof Cause.UnknownError || error instanceof PiExtensionHostError ? error.cause : error;
      }
    },
    shutdown,
  };
}

function hasRuntimeExtensionHooks(extension: Extension): boolean {
  return (
    extension.handlers.size > 0 ||
    extension.tools.size > 0 ||
    extension.commands.size > 0 ||
    extension.flags.size > 0 ||
    extension.shortcuts.size > 0 ||
    extension.messageRenderers.size > 0 ||
    (extension.toolRenderers?.length ?? 0) > 0 ||
    extension.markdownTransformer !== undefined ||
    (extension.entryRenderers?.size ?? 0) > 0
  );
}

/** Discovery is deferred until a host asks for its configured provider packages. */
export interface PiExtensionHostCapabilities {
  readonly hostCrypto?: PoHostCryptoService;
  readonly hostNetwork?: PoHostNetworkService;
}

function createAntigravityMcpCapabilities(
  effects: HostEffects,
  capabilities?: PiExtensionHostCapabilities,
): AntigravityMcpCapabilities | undefined {
  const hostNetwork = capabilities?.hostNetwork;
  const hostCrypto = capabilities?.hostCrypto;
  if (!hostNetwork?.createHttpServer || !hostCrypto) return undefined;
  return {
    http: {
      async createHttpServer(options) {
        const exit = await effects.runExit(
          Effect.gen(function* () {
            const scope = yield* Scope.make();
            const { port } = yield* hostNetwork.createHttpServer!(options).pipe(
              Scope.provide(scope),
              Effect.onError(() => Scope.close(scope, Exit.void)),
            );
            return {
              port,
              close: () => effects.runCleanup(Scope.close(scope, Exit.void)),
            };
          }),
        );
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        return exit.value;
      },
    },
    crypto: {
      timingSafeEqual: (left, right) => hostCrypto.timingSafeEqual(left, right),
    },
  };
}

export function createPiExtensionSupport(
  path: Path.Path,
  asyncContext: PoAsyncContextService,
  pool?: AntigravityPool,
  homeDirectory?: string,
  capabilities?: PiExtensionHostCapabilities,
): PoPiExtensionSupport & { dispose(): Promise<void> } {
  return createScopedPiExtensionSupport(standaloneEffects(), path, asyncContext, pool, homeDirectory, capabilities);
}

export function createScopedPiExtensionSupport(
  effects: HostEffects,
  path: Path.Path,
  asyncContext: PoAsyncContextService,
  pool?: AntigravityPool,
  homeDirectory?: string,
  capabilities?: PiExtensionHostCapabilities,
): PoPiExtensionSupport & {
  dispose(): Promise<void>;
  fireAbortRun(sessionId: string): Promise<void>;
  fireTurnStart(sessionId: string): Promise<void>;
} {
  const antigravityMcp = createAntigravityMcpCapabilities(effects, capabilities);
  type Listener = (sessionId: string) => void | Promise<void>;
  type Kind = 'abort' | 'turnStart';
  type Entry = {
    context: ProviderSessionAdmission;
    listeners: Set<Listener>;
    abortListeners: Set<Listener>;
    turnStartListeners: Set<Listener>;
  };
  const admissions = new Map<string, Entry>();
  const globalListeners: Record<Kind | 'dispose', Set<Listener>> = {
    abort: new Set(),
    turnStart: new Set(),
    dispose: new Set(),
  };
  const lifecycle = {
    onAbortRun(sessionId: string, listener: Listener) {
      admissions.get(sessionId)?.abortListeners.add(listener);
    },
    onTurnStart(sessionId: string, listener: Listener) {
      admissions.get(sessionId)?.turnStartListeners.add(listener);
    },
    onDisposeSession(sessionId: string, listener: Listener) {
      admissions.get(sessionId)?.listeners.add(listener);
    },
  };
  const handlerLifecycle = {
    onAbortRun: (handler: Listener) => void globalListeners.abort.add(handler),
    onTurnStart: (handler: Listener) => void globalListeners.turnStart.add(handler),
    onDisposeSession: (handler: Listener) => void globalListeners.dispose.add(handler),
  };
  const releases = new Set<Promise<void>>();
  let closed = false;
  // A failing provider must not let the pool shut down while another listener is still draining.
  const drainAll = <A>(items: readonly A[], release: (item: A) => void | Promise<void>) =>
    effects.runCleanup(
      Effect.gen(function* () {
        const exits = yield* Effect.forEach(
          items,
          (item) =>
            Effect.exit(
              Effect.promise(async () => {
                await release(item);
              }),
            ),
          { concurrency: 'unbounded' },
        );
        const failure = exits.find(Exit.isFailure);
        if (failure) yield* Effect.failCause(failure.cause);
      }),
    );
  const fire = async (kind: Kind, sessionId: string) => {
    const entry = admissions.get(sessionId);
    if (!entry) return;
    const own = kind === 'abort' ? entry.abortListeners : entry.turnStartListeners;
    await drainAll([...own, ...globalListeners[kind]], (listener) => listener(sessionId));
  };
  const drain = (sessionId: string, entry: Entry) => {
    entry.abortListeners.clear();
    entry.turnStartListeners.clear();
    const release = drainAll([...entry.listeners, ...globalListeners.dispose], (listener) => listener(sessionId));
    releases.add(release);
    void release.then(
      () => releases.delete(release),
      () => releases.delete(release),
    );
    return release;
  };
  return {
    fireAbortRun: (sessionId: string) => fire('abort', sessionId),
    fireTurnStart: (sessionId: string) => fire('turnStart', sessionId),
    bindProviderSession(sessionId, context) {
      if (closed) throw new Error('Pi extension support is closed');
      if (admissions.has(sessionId)) throw new Error('Provider session identity is already admitted');
      const entry: Entry = { context, listeners: new Set(), abortListeners: new Set(), turnStartListeners: new Set() };
      admissions.set(sessionId, entry);
      return async () => {
        if (admissions.get(sessionId) !== entry) return;
        admissions.delete(sessionId);
        await drain(sessionId, entry);
      };
    },
    async dispose() {
      closed = true;
      const active = [...admissions];
      admissions.clear();
      await drainAll([...releases, ...active.map(([id, entry]) => drain(id, entry))], (release) => release);
    },
    resolveProviderPackageEntries,
    async preload(options) {
      const models = options.models as ModelRuntime;
      const preload = await preloadPiExtensions({
        ...options,
        path,
        async toFileUrl(entry) {
          const exit = await effects.runExit(path.toFileUrl(entry));
          if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
          return exit.value;
        },
        models,
        antigravity: pool && {
          homeDirectory,
          processPool: pool,
          ...(antigravityMcp ? { mcp: antigravityMcp } : {}),
          resolveSessionContext(sessionId, token) {
            const entry = admissions.get(sessionId);
            return entry && entry.context.requestToken === token ? entry.context : undefined;
          },
          ...lifecycle,
          ...({ lifecycle: handlerLifecycle } as object),
        },
      });
      if (
        !preload ||
        !(
          preload.extensions.some(hasRuntimeExtensionHooks) ||
          preload.runtime.pendingVirtualModelRegistrations.length > 0 ||
          preload.runtime.mcpServers.list().length > 0
        )
      )
        return undefined;
      return (input) =>
        createPiExtensionHost(
          {
            ...input,
            ...options,
            models,
            preload,
            settings: SettingsManager.create(options.cwd, options.agentDir),
          },
          asyncContext,
          effects,
        );
    },
  };
}
