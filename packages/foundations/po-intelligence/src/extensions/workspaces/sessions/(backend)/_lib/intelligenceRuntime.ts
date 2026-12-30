import { PO_CODEMODE_CONTRACT, type PoCodemodeRegistration, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PO_CONTEXT_CONTRIBUTIONS_CONTRACT } from '@agimon-ai/po-core/contextContributions';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import {
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_OPERATIONAL_GRAPH_CONTRACT,
  PO_INTELLIGENCE_CONTRACT,
  PO_INTELLIGENCE_ENGINE_CONTRACT,
  type IntelligenceAuthorityContext,
  type PoIntelligenceAuthorityService,
  type PoIntelligenceEngineService,
  type PoIntelligenceService,
} from '@agimon-ai/po-core/intelligence';
import { defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { hostTelemetryBackend } from '@agimon-ai/po-core/serverTelemetry';
import { Context, Effect, Layer, Option } from 'effect';

import { IntelligenceTelemetryError } from '../../../../../dataTypes/IntelligenceTelemetryError';
import { createConcurrencyLimiter } from '../../../../../services/collection';
import { createCursorStore } from '../../../../../services/collection/cursors';
import { PO_INTELLIGENCE_HOST_LIMITER_CONTRACT } from '../../../../../services/collection/hostLimiter';
import {
  DEFAULT_COLLECTION_BUDGETS,
  type IntelligenceCollectionBudgets,
  type IntelligenceConcurrencyLimiter,
  type IntelligenceCursorStore,
} from '../../../../../services/collection/types';
import {
  createContributorRegistry,
  type ContributorRegistry,
  type ContributorRegistryOptions,
  type RegistryInvalidationEvent,
} from '../../../../../services/contributorRegistry';
import {
  createIntelligenceEngine,
  type IntelligenceEngine,
  type IntelligenceInspectionExecutor,
} from '../../../../../services/engine';
import { createIntelligenceDoctorNamespace } from '../../../../../services/intelligenceDoctorNamespace';
import { mountIntelligenceNamespace } from '../../../../../services/intelligenceNamespace';
import { createIntelligenceTelemetry, type IntelligenceTelemetry } from '../../../../../services/intelligenceTelemetry';
import { objectiveAvailability, publishObjectiveLatentOffers } from '../../../../../services/latentOffers';
import {
  createObjectiveEvaluation,
  PO_OBJECTIVE_EVALUATION_CONTRACT,
  type PoObjectiveEvaluationService,
} from '../../../../../services/objectiveEvaluation';
import {
  createObjectiveIntelligenceContributor,
  createSessionObjectiveIntelligenceOptions,
} from '../../../../../services/objectiveIntelligence';
import { createObjectiveDutyContributor } from '../../../../../services/objectiveIntelligence/duties';
import { followObjectiveAdmin, followObjectives } from '../../../../../services/objectives/surface';
import { OBJECTIVE_PROFILE } from '../../../../../services/objectives/type';
import { operationalContext, operationalContribution } from '../../../../../services/operationalContext';
import { graphConnection, sessionGraph } from '../../../../../services/operationalGraph';
import type { RankingWeights } from '../../../../../services/ranking';
import type { EvidenceLiveRevisionCheck } from '../../../../../services/revalidation';
import { createLiveRevisionCheck } from '../../../../../services/revalidation/liveCheck';
import { mountObjectiveSpaceArtifactLinks } from '../../../../../services/spaceArtifactLinks';
import {
  createSteeringPacketCache,
  type SteeringPacketBudget,
  type SteeringPacketCache,
} from '../../../../../services/steeringPacket';
import type { SuppressionEvaluationOptions } from '../../../../../services/suppression';
import { WorkspaceEngine, prepare } from '../../../../../services/workspaceEngine';

export interface IntelligenceRuntime {
  /** Contributor registry, created on first access (usually the first contributor registration). */
  readonly registry: ContributorRegistry;
  /** Delta cursor store, created with the engine on first engine use. */
  readonly cursorStore: IntelligenceCursorStore;
  /** Steering packet cache, created with the engine on first engine use. */
  readonly packetCache: SteeringPacketCache;
  /** Host concurrency limiter, resolved with the engine on first engine use. */
  readonly hostConcurrencyLimiter: IntelligenceConcurrencyLimiter;
  /** Production engine, created on first collect, revalidate, or inspect call. */
  readonly engine: IntelligenceEngine;
  /** Telemetry, created on first access or first engine use. */
  readonly telemetry?: IntelligenceTelemetry;
  /** Reads which lazy parts exist without creating them. */
  readonly materialized: { readonly registry: boolean; readonly engine: boolean; readonly telemetry: boolean };
  /** Returns the engine only when it already exists; never creates it. */
  peekEngine(): IntelligenceEngine | undefined;
  resolveAuthority(): IntelligenceAuthorityContext | undefined;
  dispose(): void;
}

export interface CreateIntelligenceRuntimeOptions extends ContributorRegistryOptions {
  readonly runLog?: (effect: Effect.Effect<void>) => void;
  readonly resolveAuthority?: () => IntelligenceAuthorityContext | undefined;
  readonly hostConcurrencyLimiter?: IntelligenceConcurrencyLimiter;
  /** Lazily resolves a shared host limiter on first engine use; falls back to a session-owned limiter. */
  readonly resolveHostConcurrencyLimiter?: () => IntelligenceConcurrencyLimiter | undefined;
  readonly telemetry?: IntelligenceTelemetry;
  /** Lazily creates telemetry on first engine use or first telemetry access. */
  readonly createTelemetry?: () => IntelligenceTelemetry | undefined;
  readonly collectionBudgets?: Partial<IntelligenceCollectionBudgets>;
  readonly packetBudget?: Partial<SteeringPacketBudget>;
  readonly rankingWeights?: RankingWeights;
  readonly suppressionOptions?: SuppressionEvaluationOptions;
  readonly checkLiveRevision?: EvidenceLiveRevisionCheck;
  readonly executeInspection?: IntelligenceInspectionExecutor;
  readonly itemTtlMs?: number;
  readonly packetTtlMs?: number;
  readonly now?: () => number;
  readonly onInvalidate?: (event: RegistryInvalidationEvent) => void;
}

interface EngineParts {
  readonly cursorStore: IntelligenceCursorStore;
  readonly packetCache: SteeringPacketCache;
  readonly hostConcurrencyLimiter: IntelligenceConcurrencyLimiter;
  readonly engine: IntelligenceEngine;
  readonly stopInvalidation: () => void;
}

/**
 * Builds one session's intelligence lifecycle runtime without allocating it. The contributor
 * registry is created on first access, and the engine with its cursor store, packet cache, host
 * limiter, live revision check, and telemetry is created on first engine use. Disposal tears down
 * only what was created; parts first touched after disposal are created already disposed.
 */
export function createIntelligenceRuntime(
  options: CreateIntelligenceRuntimeOptions = {},
  prepareItems = prepare,
): IntelligenceRuntime {
  const resolveAuthority = options.resolveAuthority ?? (() => undefined);
  let disposed = false;
  let registryCell: ContributorRegistry | undefined;
  let stopRegistryListener: (() => void) | undefined;
  let engineCell: EngineParts | undefined;
  let telemetryCell: { readonly value: IntelligenceTelemetry | undefined } | undefined;

  const getRegistry = (): ContributorRegistry => {
    if (registryCell !== undefined) return registryCell;
    const registry = createContributorRegistry(options);
    registryCell = registry;
    if (options.onInvalidate !== undefined) {
      stopRegistryListener = registry.onInvalidate(options.onInvalidate);
    }
    if (disposed) registry.dispose();
    return registry;
  };

  const getTelemetry = (): IntelligenceTelemetry | undefined => {
    if (telemetryCell === undefined) {
      telemetryCell = { value: options.telemetry ?? options.createTelemetry?.() };
    }
    return telemetryCell.value;
  };

  const getEngineParts = (): EngineParts => {
    if (engineCell !== undefined) return engineCell;
    const registry = getRegistry();
    const cursorStore = createCursorStore();
    const packetCache = createSteeringPacketCache();
    const hostConcurrencyLimiter =
      options.hostConcurrencyLimiter ??
      options.resolveHostConcurrencyLimiter?.() ??
      createConcurrencyLimiter(
        options.collectionBudgets?.maxConcurrentPerHost ?? DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost,
      );
    const telemetry = getTelemetry();
    const engine = createIntelligenceEngine(
      {
        ...(options.runLog ? { runLog: options.runLog } : {}),
        registry,
        resolveAuthority,
        cursorStore,
        packetCache,
        hostConcurrencyLimiter,
        ...(telemetry !== undefined ? { telemetry } : {}),
        ...(options.collectionBudgets !== undefined ? { collectionBudgets: options.collectionBudgets } : {}),
        ...(options.packetBudget !== undefined ? { packetBudget: options.packetBudget } : {}),
        ...(options.rankingWeights !== undefined ? { rankingWeights: options.rankingWeights } : {}),
        ...(options.suppressionOptions !== undefined ? { suppressionOptions: options.suppressionOptions } : {}),
        checkLiveRevision:
          options.checkLiveRevision ??
          createLiveRevisionCheck({
            registry,
            hostConcurrencyLimiter,
            contributorTimeoutMs:
              options.collectionBudgets?.contributorTimeoutMs ?? DEFAULT_COLLECTION_BUDGETS.contributorTimeoutMs,
            ...(options.now !== undefined ? { now: options.now } : {}),
          }),
        ...(options.executeInspection !== undefined ? { executeInspection: options.executeInspection } : {}),
        ...(options.itemTtlMs !== undefined ? { itemTtlMs: options.itemTtlMs } : {}),
        ...(options.packetTtlMs !== undefined ? { packetTtlMs: options.packetTtlMs } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      },
      prepareItems,
    );

    const stopInvalidation = registry.onInvalidate((event) => {
      switch (event.kind) {
        case 'disposed': {
          if (event.contributorId !== undefined) {
            cursorStore.clearContributor(event.contributorId, event.registrationGeneration);
            engine.invalidateContributor(event.contributorId);
          }
          break;
        }
        case 'reloaded':
        case 'registry-disposed': {
          cursorStore.clearAll();
          engine.invalidateAll();
          break;
        }
        case 'registered': {
          break;
        }
      }
    });

    engineCell = { cursorStore, packetCache, hostConcurrencyLimiter, engine, stopInvalidation };
    if (disposed) disposeEngineParts(engineCell);
    return engineCell;
  };

  const disposeEngineParts = (parts: EngineParts): void => {
    parts.engine.dispose();
    parts.cursorStore.clearAll();
    parts.packetCache.clearAll();
    parts.stopInvalidation();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    registryCell?.dispose();
    if (engineCell !== undefined) disposeEngineParts(engineCell);
    stopRegistryListener?.();
  };

  return {
    get registry() {
      return getRegistry();
    },
    get cursorStore() {
      return getEngineParts().cursorStore;
    },
    get packetCache() {
      return getEngineParts().packetCache;
    },
    get hostConcurrencyLimiter() {
      return getEngineParts().hostConcurrencyLimiter;
    },
    get engine() {
      return getEngineParts().engine;
    },
    get telemetry() {
      return getTelemetry();
    },
    get materialized() {
      return {
        registry: registryCell !== undefined,
        engine: engineCell !== undefined,
        telemetry: telemetryCell !== undefined,
      };
    },
    peekEngine: () => engineCell?.engine,
    resolveAuthority,
    dispose,
  };
}

/**
 * Bind-time proxy for the public registration contract. Holds no state; the registry is created
 * on the first member call.
 */
export function createIntelligenceServiceProxy(runtime: IntelligenceRuntime): PoIntelligenceService {
  return Object.freeze({
    get generation() {
      return runtime.registry.generation;
    },
    register: (contributor: Parameters<PoIntelligenceService['register']>[0]) => runtime.registry.register(contributor),
    describe: () => (runtime.materialized.registry ? runtime.registry.describe() : []),
  });
}

/**
 * Bind-time proxy for the engine contract. The engine and its caches are created on the first
 * collect, revalidate, or inspect call. Cache invalidation never creates the engine because an
 * engine that does not exist has nothing cached.
 */
export function createIntelligenceEngineProxy(runtime: IntelligenceRuntime): IntelligenceEngine {
  return Object.freeze({
    collectPacket: (...args: Parameters<IntelligenceEngine['collectPacket']>) => runtime.engine.collectPacket(...args),
    revalidate: (...args: Parameters<IntelligenceEngine['revalidate']>) => runtime.engine.revalidate(...args),
    inspectEvidence: (...args: Parameters<IntelligenceEngine['inspectEvidence']>) =>
      runtime.engine.inspectEvidence(...args),
    resolveHandle: (...args: Parameters<IntelligenceEngine['resolveHandle']>) =>
      runtime.peekEngine()?.resolveHandle(...args),
    invalidateCaches: (contributorIds?: readonly string[]) => runtime.peekEngine()?.invalidateCaches?.(contributorIds),
    invalidateAll: () => runtime.peekEngine()?.invalidateAll(),
    invalidateContributor: (contributorId: string) => runtime.peekEngine()?.invalidateContributor(contributorId),
    markChanged: (contributorId: string) => runtime.peekEngine()?.markChanged(contributorId),
    get disposed() {
      return runtime.peekEngine()?.disposed ?? false;
    },
    dispose: () => runtime.peekEngine()?.dispose(),
  });
}

/** Resolves authority for one call; logs the failure cause and code, then fails closed. */
function safeResolveAuthority(
  service: PoIntelligenceAuthorityService | undefined,
  warn: (message: string) => void,
): IntelligenceAuthorityContext | undefined {
  if (service === undefined) return undefined;
  try {
    return service.resolve();
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'unknown';
    const message = error instanceof Error ? error.message : String(error);
    warn(`[po-intelligence] Authority resolution failed (${code}): ${message}; denying access.`);
    return undefined;
  }
}

const HOST_TELEMETRY_SERVICE_KEY = 'po/host-telemetry';
type HostTelemetryService = Parameters<typeof hostTelemetryBackend>[0];
const HostTelemetryRef = Context.Service<HostTelemetryService>(HOST_TELEMETRY_SERVICE_KEY);

/**
 * Binds only lightweight state: a lazy runtime, the authority and codemode followers, and the
 * codemode namespace descriptor. Authority is resolved on each call, never at bind time, and no
 * registry, engine, cache, limiter, or telemetry is created until first use.
 */
const buildIntelligenceRoot = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const host = Option.getOrUndefined(yield* Effect.serviceOption(PO_SERVER_HOST_CONTRACT));
  const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
  const hostTelemetry = Option.getOrUndefined(yield* Effect.serviceOption(HostTelemetryRef));
  const telemetryBackend =
    hostTelemetry !== undefined ? hostTelemetryBackend(hostTelemetry, 'po-intelligence') : undefined;
  const warn = (message: string): void => {
    telemetryBackend?.log('warn', message, {});
  };
  let currentAuthorityService: PoIntelligenceAuthorityService | undefined;
  let ownedTelemetry: IntelligenceTelemetry | undefined;
  let activeNamespace: PoCodemodeRegistration | undefined;
  const unmountNamespace = (): void => {
    if (activeNamespace !== undefined) {
      activeNamespace.dispose();
      activeNamespace = undefined;
    }
  };

  const runtime = createIntelligenceRuntime(
    {
      runLog: Effect.runSyncWith(yield* Effect.context()),
      resolveAuthority: () => safeResolveAuthority(currentAuthorityService, warn),
      resolveHostConcurrencyLimiter: () => scope.resolve(PO_INTELLIGENCE_HOST_LIMITER_CONTRACT),
      createTelemetry: () => {
        if (telemetryBackend === undefined) return undefined;
        ownedTelemetry = createIntelligenceTelemetry({
          backend: telemetryBackend,
          ...(hostTelemetry?.minimumLogLevel ? { env: { PO_LOG_LEVEL: hostTelemetry.minimumLogLevel } } : {}),
        });
        return ownedTelemetry;
      },
    },
    Option.getOrUndefined(yield* Effect.serviceOption(WorkspaceEngine))?.prepare,
  );
  const intelligenceProxy = createIntelligenceServiceProxy(runtime);
  const engineProxy = createIntelligenceEngineProxy(runtime);
  const objectiveEvaluation = createObjectiveEvaluation(undefined, (error) => {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[po-intelligence] Objective evaluation listener failed: ${message}`);
  });
  const invalidateCreatedCaches = (): void => {
    const engine = runtime.peekEngine();
    if (engine === undefined) return;
    runtime.cursorStore.clearAll();
    engine.invalidateAll();
  };

  const stopAuthority = scope.follow(PO_INTELLIGENCE_AUTHORITY_CONTRACT, (authorityService) => {
    currentAuthorityService = authorityService;
    invalidateCreatedCaches();
    return () => {
      if (currentAuthorityService === authorityService) {
        currentAuthorityService = undefined;
      }
      invalidateCreatedCaches();
    };
  });

  const resolveSelf = () => {
    const auth = runtime.resolveAuthority();
    if (host?.context.sessionId && auth?.sessionId !== host.context.sessionId) return;
    if (host?.context.workspaceId && auth?.workspaceId !== host.context.workspaceId) return;
    return auth;
  };
  const graph = sessionGraph(scope, resolveSelf);
  const readOperational = operationalContext(graph, resolveSelf, () => scope.resolve(PO_POSITIONS_CONTRACT));
  const stopContext = scope.follow(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, (contributions) => {
    const lifetime = new AbortController();
    const registration = contributions.register(operationalContribution(readOperational, lifetime.signal));
    return () => {
      lifetime.abort();
      registration.dispose();
    };
  });
  const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode: PoCodemodeService) => {
    unmountNamespace();
    const namespace = mountIntelligenceNamespace(codemode, {
      readOperational,
      resolveIntelligence: () => intelligenceProxy,
      resolveEngine: () => engineProxy,
      resolveAuthority: () => runtime.resolveAuthority(),
      resolveHandle: (handleId, activeAuthority) => runtime.peekEngine()?.resolveHandle(handleId, activeAuthority),
      isActive: () =>
        !(runtime.peekEngine()?.disposed ?? false) && !(runtime.materialized.registry && runtime.registry.disposed),
    });
    activeNamespace = namespace;
    const sessionId = host?.context.sessionId;
    const doctor =
      sessionId && agent?.context.sessionId === sessionId
        ? codemode.register(
            '@agimon-ai/po-intelligence',
            createIntelligenceDoctorNamespace({
              sessionId,
              registry: codemode,
              resolve: resolveSelf,
              chart: () => scope.resolve(PO_POSITIONS_CONTRACT),
              connection: () => graphConnection(scope),
            }),
          )
        : undefined;
    return () => {
      doctor?.dispose();
      if (activeNamespace === namespace) {
        unmountNamespace();
      }
    };
  });

  const stopLatent = publishObjectiveLatentOffers(
    scope,
    () => {
      const { workspaceId, sessionId } = host?.context ?? {};
      const owner = workspaceId && sessionId ? { workspaceId, sessionId } : undefined;
      return objectiveAvailability(scope, owner, agent?.context.sessionId);
    },
    () => agent?.context.selection.state?.['mode']?.includes('help') === true,
  );

  const adminSessionId = host?.context.sessionId;
  const stopObjectiveAdmin = adminSessionId ? followObjectiveAdmin(scope, adminSessionId) : () => undefined;
  const objectiveLifetime = new AbortController();
  const stopObjectives =
    host && agent
      ? followObjectives(
          { agent, host, scope, signal: objectiveLifetime.signal },
          (objParts, service, receiptIndex, duties, book) => {
            objectiveEvaluation.setService(service, book);
            const sessionId = host.context.sessionId ?? agent.context.sessionId;
            const workspaceId = host.context.workspaceId;
            const stopArtifactLinks =
              sessionId && workspaceId
                ? mountObjectiveSpaceArtifactLinks(objParts.scope, {
                    workspaceId,
                    sessionId,
                    getSession: () => objParts.agent.context.session,
                    getApplied: () => objParts.scope.resolve(OBJECTIVE_PROFILE)?.readApplied?.(),
                    getVerifiedAuthority: () => safeResolveAuthority(currentAuthorityService, warn),
                    isActive: () => !objParts.signal.aborted,
                    receiptIndex,
                  })
                : () => undefined;
            const contributorRegistration = intelligenceProxy.register(
              createObjectiveIntelligenceContributor(
                createSessionObjectiveIntelligenceOptions({
                  parts: objParts,
                  getActiveObjectives: () => service,
                }),
              ),
            );
            const dutyRegistration = intelligenceProxy.register(createObjectiveDutyContributor(duties));
            return () => {
              dutyRegistration.dispose();
              contributorRegistration.dispose();
              stopArtifactLinks();
              objectiveEvaluation.setService(undefined);
            };
          },
        )
      : () => undefined;

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      objectiveLifetime.abort(new Error('The session closed.'));
      stopObjectives();
      stopObjectiveAdmin();
      stopLatent();
      objectiveEvaluation.dispose();
      stopContext();
      stopCodemode();
      stopAuthority();
      unmountNamespace();
      runtime.dispose();
    }).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const telemetry = ownedTelemetry;
          return telemetry === undefined
            ? Effect.void
            : Effect.tryPromise({
                try: () => telemetry.shutdown(),
                catch: (cause) => new IntelligenceTelemetryError({ cause }),
              }).pipe(
                Effect.catch(() =>
                  Effect.logWarning('[po-intelligence] Telemetry shutdown failed during session teardown.'),
                ),
              );
        }),
      ),
    ),
  );

  return { graph, runtime, intelligenceProxy, engineProxy, objectiveEvaluation } satisfies IntelligenceRoot;
});

interface IntelligenceRoot {
  readonly graph: ReturnType<typeof sessionGraph>;
  readonly runtime: IntelligenceRuntime;
  readonly intelligenceProxy: PoIntelligenceService;
  readonly engineProxy: IntelligenceEngine;
  readonly objectiveEvaluation: PoObjectiveEvaluationService;
}

export interface IntelligenceRuntimeId {
  readonly _poIntelligenceRuntime: true;
}

/** The session's lazy intelligence runtime and its bind-time proxies, shared by session-scoped contracts. */
export const IntelligenceRuntimeTag = Context.Service<IntelligenceRuntimeId, IntelligenceRoot>(
  '@agimon-ai/po-intelligence/runtime',
);

const runtimeLayer = Layer.effect(IntelligenceRuntimeTag, buildIntelligenceRoot);
const contractLayers = Layer.mergeAll(
  defineService(
    PO_OPERATIONAL_GRAPH_CONTRACT,
    Effect.gen(function* () {
      const root = yield* IntelligenceRuntimeTag;
      return root.graph;
    }),
  ),
  defineService(
    PO_INTELLIGENCE_CONTRACT,
    Effect.map(IntelligenceRuntimeTag, (root): PoIntelligenceService => root.intelligenceProxy),
  ),
  defineService(
    PO_INTELLIGENCE_ENGINE_CONTRACT,
    Effect.map(IntelligenceRuntimeTag, (root): PoIntelligenceEngineService => root.engineProxy),
  ),
  defineService(
    PO_OBJECTIVE_EVALUATION_CONTRACT,
    Effect.map(IntelligenceRuntimeTag, (root): PoObjectiveEvaluationService => root.objectiveEvaluation),
  ),
);

export const services = [Layer.provideMerge(contractLayers, runtimeLayer)] as const;
