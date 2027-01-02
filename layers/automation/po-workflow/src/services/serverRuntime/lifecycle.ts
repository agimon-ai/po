import {
  createPoReadinessCoordinator,
  type PoReadinessCoordinator,
  type PoReadinessHandle,
  type PoReadinessRunEffect,
} from '@agimon-ai/po-config/readiness';
import { isReloading } from '@agimon-ai/po-contract';
import type {
  PoHeadlessActivity,
  PoHeadlessCommand,
  PoHeadlessHook,
  PoHeadlessHostService,
  PoHeadlessResource,
  PoHeadlessTool,
  PoHeadlessToolRestriction,
} from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Deferred, Effect, Exit, Queue, Ref, type Scope } from 'effect';

import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { findResumableRuns, resumeRuns } from '../runResume';
import { join } from '../workflowHost/path';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { runLaunchedBySession } from '../workflowRuns';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { ServerFeatures } from './features';

export const SOURCE = '@agimon-ai/po-workflow';
export const RUNTIME_DISPOSED_MESSAGE = 'Workflow runtime is disposed.';
/** Custom entry holding the run identities whose completion this session already delivered (plan 6.3). */
export const WORKFLOW_DELIVERED_ENTRY_TYPE = 'po.workflow.delivered';
export const NOTICE_BODY_LIMIT = 4_000;

/**
 * Deterministic request ID for a batched workflow completion notice.
 * Sorts and joins the run identities so duplicate deliveries converge to the same ID.
 */
export const workflowFinishedRequestId = (runIdentities: readonly string[]): string =>
  `workflow-finished:${[...new Set(runIdentities)].sort().join(',')}`;

export type WorkflowRuntimeScope = Pick<PoServerScopeService, 'resolve' | 'follow' | 'provide'>;

/** One session's workflow surfaces; the session root registers them and attaches the runtime to its scope. */
export interface WorkflowServerRuntime {
  readonly api: readonly PoApi[];
  readonly tools: readonly PoHeadlessTool[];
  readonly commands: readonly PoHeadlessCommand[];
  readonly hooks: readonly PoHeadlessHook[];
  readonly resources: readonly PoHeadlessResource[];
  readonly activities: readonly PoHeadlessActivity[];
  readonly toolRestrictions?: readonly PoHeadlessToolRestriction[];
  onStart(mounted?: Promise<void>): Promise<void>;
  onDispose(): Promise<void>;
  /** Follows optional services and publishes runs, admissions and launch on `scope`; the returned stop detaches. */
  attach(scope: WorkflowRuntimeScope): Promise<() => Promise<void>>;
}

export type ScheduledTaskKey = 'delivery' | 'runs' | 'catalog';

/**
 * Owns startup readiness gating (via Effect `Deferred` + `Effect.forkScoped` in layer mode),
 * disposal state, scheduled debounce keys, and readiness coordinator integration.
 */
export interface ServerLifecycle {
  readonly generation: string;
  readonly sessionStartedAt: number;
  readonly startupSignal: AbortSignal;
  /** Resolved once the scoped startup gate opens (or fails with a typed `WorkflowLifecycleError`). */
  readonly readyGate: Deferred.Deferred<void, WorkflowLifecycleError>;
  isDisposed(): boolean;
  isHistoryRead(): boolean;
  setHistoryRead(value: boolean): void;
  isNarrationReady(): boolean;
  setNarrationReady(value: boolean): void;
  getReadiness(): PoReadinessCoordinator | undefined;
  setReadiness(service: PoReadinessCoordinator | undefined): void;
  getReady(): PoReadinessHandle<void> | undefined;
  ensureReadinessCoordinator(): PoReadinessCoordinator;
  disposeOwnedReadiness(): void;
  clearScheduled(): void;
  schedule(key: ScheduledTaskKey, delay: number, publish: () => Promise<void>): void;
  reportLifecycleFailure(error: unknown): void;
  assertAvailable(): void;
  waitForReadiness(signal?: AbortSignal): Promise<void>;
  markDisposed(): void;
  markStartupComplete(): void;
  markStartupFailed(error: unknown): void;
  startReadiness(task: (signal: AbortSignal) => Promise<{ value: undefined }>): void;
  /** Register a cleanup invoked when the owning Effect scope closes (no-op in sync facade mode). */
  registerScopedCleanup(cleanup: () => Promise<void> | void): void;
}

export interface ServerLifecycleOptions {
  readonly host: PoHeadlessHostService;
  readonly reportFailure: (error: unknown) => void;
}

/** Wait for `work` until `signal` aborts, detaching the abort listener once settled. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal, invocation?: WorkflowInvocation): Promise<T> {
  const abortError = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('Workflow startup aborted.', { cause: signal.reason }), { name: 'AbortError' });
  if (signal.aborted) return Promise.reject(abortError());
  return runWorkflowBoundary(
    invocation ?? createUnmountedWorkflowInvocation(),
    'until_aborted',
    Effect.callback<T, unknown>((resume) => {
      let settled = false;
      const cleanup = (): void => {
        settled = true;
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        cleanup();
        resume(Effect.fail(abortError()));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (value) => {
          if (settled) return;
          cleanup();
          resume(Effect.succeed(value));
        },
        (error) => {
          if (settled) return;
          cleanup();
          resume(Effect.fail(error));
        },
      );
      return Effect.sync(cleanup);
    }),
  );
}

function createReadinessCoordinatorFor(
  host: PoHeadlessHostService,
  runEffect?: PoReadinessRunEffect,
): PoReadinessCoordinator {
  return createPoReadinessCoordinator({
    ...(runEffect === undefined ? {} : { runEffect }),
    notify: (notice) => {
      const detail = notice.error?.message ?? notice.diagnostics.join('; ');
      void host.context.client.notify({
        // no-untranslated-surface-copy: ignore - English compatibility body; delivery uses localization.body below.
        body: `${SOURCE} initialization ${notice.state}: ${detail}`,
        level: 'warning',
        localization: {
          body: {
            key: 'workflow.notification.initialization',
            fallback: '{source} initialization {state}: {detail}',
            vars: { source: SOURCE, state: notice.state, detail },
          },
        },
      });
    },
  });
}

type RefUpdate =
  | { readonly kind: 'disposed'; readonly value: boolean }
  | { readonly kind: 'narrationReady'; readonly value: boolean }
  | { readonly kind: 'historyRead'; readonly value: boolean };

function buildLifecycleCore(
  options: ServerLifecycleOptions,
  readyGate: Deferred.Deferred<void, WorkflowLifecycleError>,
  onUpdate?: (update: RefUpdate) => void,
  registerScopedCleanupFn?: (cleanup: () => Promise<void> | void) => void,
  runReadinessEffect?: PoReadinessRunEffect,
): ServerLifecycle {
  const { host, reportFailure } = options;
  const generation = crypto.randomUUID();
  const sessionStartedAt = Date.now();
  const cancelToken = new AbortController();
  const scheduled = new Map<ScheduledTaskKey, ReturnType<typeof setTimeout>>();
  const clearScheduled = () => {
    for (const timer of scheduled.values()) clearTimeout(timer);
    scheduled.clear();
  };
  let disposed = false;
  let historyRead = false;
  let narrationReady = false;
  let readiness: PoReadinessCoordinator | undefined;
  let ownedReadiness: PoReadinessCoordinator | undefined;
  let ready: PoReadinessHandle<void> | undefined;

  const ensureReadinessCoordinator = (): PoReadinessCoordinator => {
    if (readiness === undefined) {
      ownedReadiness = createReadinessCoordinatorFor(host, runReadinessEffect);
      readiness = ownedReadiness;
    }
    return readiness;
  };

  const lifecycle: ServerLifecycle = {
    generation,
    sessionStartedAt,
    startupSignal: cancelToken.signal,
    readyGate,
    isDisposed: () => disposed,
    isHistoryRead: () => historyRead,
    setHistoryRead: (value) => {
      historyRead = value;
      onUpdate?.({ kind: 'historyRead', value });
    },
    isNarrationReady: () => narrationReady,
    setNarrationReady: (value) => {
      narrationReady = value;
      onUpdate?.({ kind: 'narrationReady', value });
    },
    getReadiness: () => readiness,
    setReadiness: (service) => {
      readiness = service;
    },
    getReady: () => ready,
    ensureReadinessCoordinator,
    disposeOwnedReadiness: () => {
      void ownedReadiness?.dispose();
    },
    clearScheduled,
    schedule: (key, delay, publish) => {
      if (disposed || scheduled.has(key)) return;
      const timer = setTimeout(() => {
        if (!scheduled.delete(key) || disposed) return;
        void publish().catch(reportFailure);
      }, delay);
      scheduled.set(key, timer);
    },
    reportLifecycleFailure: reportFailure,
    assertAvailable: () => {
      if (disposed) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
      host.assertActive(SOURCE);
    },
    waitForReadiness: async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      if (disposed) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
      if (ready === undefined) {
        throw new WorkflowLifecycleError({
          message: 'Workflow session initialization has not started.',
          code: 'WORKFLOW_NOT_STARTED',
        });
      }
      await ready.wait(signal === undefined ? undefined : { signal });
      if (disposed) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
    },
    markDisposed: () => {
      if (disposed) return;
      disposed = true;
      narrationReady = false;
      onUpdate?.({ kind: 'narrationReady', value: false });
      onUpdate?.({ kind: 'disposed', value: true });
      clearScheduled();
      cancelToken.abort(new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE }));
      Deferred.doneUnsafe(readyGate, Exit.fail(new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE })));
    },
    markStartupComplete: () => {
      Deferred.doneUnsafe(readyGate, Exit.void);
    },
    markStartupFailed: (error) => {
      const failure =
        error instanceof WorkflowLifecycleError
          ? error
          : new WorkflowLifecycleError({
              message: error instanceof Error ? error.message : String(error),
              code: 'WORKFLOW_STARTUP_FAILED',
              cause: error,
            });
      Deferred.doneUnsafe(readyGate, Exit.fail(failure));
    },
    startReadiness: (task) => {
      const coordinator = ensureReadinessCoordinator();
      ready = coordinator.start(SOURCE, generation, (signal) =>
        task(signal).then(
          (result) => {
            Deferred.doneUnsafe(readyGate, Exit.void);
            return result;
          },
          (error: unknown) => {
            // A retired instance can be refused by its own reloading gate before it is disposed. Its
            // replacement runs startup again, so this is not an initialization failure.
            if (disposed || isReloading(error)) {
              Deferred.doneUnsafe(
                readyGate,
                Exit.fail(new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE })),
              );
              return { value: undefined };
            }
            lifecycle.markStartupFailed(error);
            throw error;
          },
        ),
      );
    },
    registerScopedCleanup: (cleanup) => {
      registerScopedCleanupFn?.(cleanup);
    },
  };

  return lifecycle;
}

/**
 * Shared `onStart(mounted)` startup runner used by both `WorkflowSessionRuntimeLayer`
 * and the `createWorkflowServerRuntime` compatibility facade.
 */
export async function startWorkflowSessionLifecycle(
  host: PoHeadlessHostService,
  runtime: WorkflowRuntimeContext,
  lifecycle: ServerLifecycle,
  features: ServerFeatures,
  getArtifactStorageRoot: () => Promise<string | undefined>,
  mounted?: Promise<void>,
): Promise<void> {
  const artifactRoot = await getArtifactStorageRoot();
  if (artifactRoot !== undefined) features.setOwnHome(join(artifactRoot, 'workflow'));
  lifecycle.ensureReadinessCoordinator();
  // History is read by this task, never by the mount: the host drops a package whose mount outlasts
  // its deadline, and this read grows with every session the home has ever run.
  const startup = async (signal: AbortSignal): Promise<{ value: undefined }> => {
    const live = AbortSignal.any([signal, lifecycle.startupSignal]);
    live.throwIfAborted();
    // runtime.invocation.runExit is not bound until mounted resolves.
    if (mounted) await untilAborted(mounted, live);
    live.throwIfAborted();
    const initialRuns = await untilAborted(
      features.snapshot({ sessionId: host.context.sessionId, launched: true }),
      live,
      runtime.invocation,
    );
    for (const run of initialRuns) {
      if (!runLaunchedBySession(run, host.context.sessionId) || run.piSessionId === undefined) continue;
      features.watchOwner(run.piSessionId);
      // An evicted durable host has no dormant workflow children to wake. Record their interruption without replay.
      if (runtime.workflowHost.durable && run.view.stage === 'running' && run.view.stale && run.view.runId) {
        const { registry } = features.featureFor(run.registryHome ?? features.getOwnHome());
        await untilAborted(registry.reconcileStaleRun(run.view, run.piSessionId), live, runtime.invocation);
      }
    }
    const homes = new Set([
      features.getOwnHome(),
      ...features.featureKeys(),
      ...initialRuns.map((run) => run.registryHome ?? features.getOwnHome()),
    ]);
    for (const home of homes) {
      const resumable = await untilAborted(
        findResumableRuns(features.featureFor(home).registry, host.context.sessionId),
        live,
        runtime.invocation,
      );
      for (const run of resumable) {
        if (run.runId !== undefined) features.automaticResumeRunIds.add(run.runId);
      }
    }
    // Delivered completions survive a restart, so a reopened session never re-announces a finished run (plan 6.3).
    const stored = await host.context.session
      .customSnapshot?.(WORKFLOW_DELIVERED_ENTRY_TYPE)
      .catch((error: unknown) => {
        features.reportLifecycleFailure(error);
        return undefined;
      });
    const restored = (stored?.entry as { data?: { identities?: unknown } } | undefined)?.data?.identities;
    if (Array.isArray(restored))
      for (const identity of restored) if (typeof identity === 'string') features.deliveredCompletions.add(identity);
    lifecycle.setHistoryRead(true);
    features.deliverSettlements();
    await untilAborted(features.startControl(host.context), live, runtime.invocation);
    signal.throwIfAborted();
    if (lifecycle.isDisposed()) throw new WorkflowLifecycleError({ message: RUNTIME_DISPOSED_MESSAGE });
    lifecycle.setNarrationReady(true);
    for (const home of features.controlHomes()) {
      const observedAgain = (target?: { workspace: string; runKey: string }): void => {
        for (const run of initialRuns) {
          if (
            (run.registryHome ?? features.getOwnHome()) === home &&
            (target === undefined || (run.view.workspace === target.workspace && run.view.runKey === target.runKey)) &&
            run.view.runId !== undefined
          )
            features.automaticResumeRunIds.delete(run.view.runId);
        }
        features.publishRunsSoon(host.context);
      };
      void resumeRuns(
        features.featureFor(home).registry,
        host.context.sessionId,
        {
          async recover(target, options) {
            try {
              return await features.launcherFor(home).recover(target, { ...options, helpActive: () => false });
            } finally {
              observedAgain(target);
            }
          },
        },
        lifecycle.startupSignal,
      )
        .catch(features.reportLifecycleFailure)
        .finally(() => observedAgain());
    }
    features.wakeParked();
    return { value: undefined };
  };
  lifecycle.startReadiness(startup);
}

/**
 * Synchronous lifecycle controller for the `createWorkflowServerRuntime` compatibility facade.
 * Performs no `Effect.run*` or `runExit` calls.
 */
export function createServerLifecycle(options: ServerLifecycleOptions): ServerLifecycle {
  const readyGate = Deferred.makeUnsafe<void, WorkflowLifecycleError>();
  return buildLifecycleCore(options, readyGate);
}

/**
 * Scoped Effect lifecycle controller used by `WorkflowSessionRuntimeLayer`.
 * Allocates `Deferred`, `Ref`, and `Queue` state and updates `Ref` strictly via scoped `Ref.set`.
 * Registers scoped teardown via `Effect.addFinalizer`.
 */
export const makeServerLifecycle = (
  options: ServerLifecycleOptions,
): Effect.Effect<ServerLifecycle, WorkflowLifecycleError, Scope.Scope> =>
  Effect.gen(function* () {
    const readyGate = yield* Deferred.make<void, WorkflowLifecycleError>();
    const disposedRef = yield* Ref.make(false);
    const narrationReadyRef = yield* Ref.make(false);
    const historyReadRef = yield* Ref.make(false);
    const updates = yield* Queue.unbounded<RefUpdate>();
    const cleanups: Array<() => Promise<void> | void> = [];

    const runReadinessEffect = Effect.runPromiseWith(yield* Effect.context<never>());
    const lifecycle = buildLifecycleCore(
      options,
      readyGate,
      (update) => {
        Queue.offerUnsafe(updates, update);
      },
      (cleanup) => {
        cleanups.push(cleanup);
      },
      runReadinessEffect,
    );

    // Drain lifecycle state updates into Effect Refs via scoped Ref.set.
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const update = yield* Queue.take(updates);
          if (update.kind === 'disposed') yield* Ref.set(disposedRef, update.value);
          else if (update.kind === 'narrationReady') yield* Ref.set(narrationReadyRef, update.value);
          else yield* Ref.set(historyReadRef, update.value);
        }),
      ),
    );

    // Scoped background gate observer so scope interruption cancels startup cleanly.
    yield* Effect.forkScoped(
      Effect.onInterrupt(Deferred.await(readyGate).pipe(Effect.ignore), () =>
        Effect.gen(function* () {
          yield* Ref.set(disposedRef, true);
          lifecycle.markDisposed();
        }),
      ),
    );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Ref.set(disposedRef, true);
        yield* Ref.set(narrationReadyRef, false);
        yield* Effect.promise(async () => {
          lifecycle.markDisposed();
          for (const cleanup of cleanups.splice(0).reverse()) {
            await Promise.resolve(cleanup()).catch(options.reportFailure);
          }
          lifecycle.disposeOwnedReadiness();
        });
      }),
    );

    return lifecycle;
  });

export interface ScopeRefs {
  registryObserver: import('../WorkflowRunObserverService/types').WorkflowRegistryObserver | undefined;
  artifactStorage: import('../workflowArtifacts/type').WorkflowArtifactStorage | undefined;
  serverScope: WorkflowRuntimeScope | undefined;
  publicServices: import('../workflowServices/type').WorkflowServices | undefined;
  narration: import('@agimon-ai/po-session/narration').PoNarrationService | undefined;
  codeModeActive: () => boolean;
  approvalRevision: number;
  parkedSteps: Set<string>;
}

export function createScopeRefs(): {
  refs: ScopeRefs;
  state: import('./features').ServerFeatureState;
} {
  const refs: ScopeRefs = {
    registryObserver: undefined,
    artifactStorage: undefined,
    serverScope: undefined,
    publicServices: undefined,
    narration: undefined,
    codeModeActive: () => false,
    approvalRevision: 0,
    parkedSteps: new Set(),
  };
  return {
    refs,
    state: {
      getRegistryObserver: () => refs.registryObserver,
      getArtifactStorage: () => refs.artifactStorage,
      getServerScope: () => refs.serverScope,
      getPublicServices: () => refs.publicServices,
      getNarration: () => refs.narration,
      isCodeModeActive: () => refs.codeModeActive(),
      approvals: refs,
    },
  };
}
