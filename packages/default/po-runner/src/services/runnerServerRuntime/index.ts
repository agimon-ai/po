import {
  BACKGROUND_SERVICE_STATUS,
  type BackgroundProviderWorkItem,
  type BackgroundWorkProviderHandle,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';
import type { PoHeadlessActivity, PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';
import { resolveRootSessionId } from '@agimon-ai/po-session/childProcess';
import { Effect, Exit, FiberSet, Scope } from 'effect';

import { LIVENESS_POLL_MS, TERM_GRACE_MS } from '../../constants/launcher';
import { BACKGROUND_WORK_PROVIDER, RUNNER_STATUS_KEY } from '../../constants/runnerRuntime';
import { RUNNER_RUNS_TYPE } from '../../constants/webRunners';
import type { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerErrorFailure } from '../../models/runnerBoundaryFailure';
import type { ILauncher } from '../../types/launcher';
import type { IRmuxBackend } from '../../types/rmuxBackend';
import type { RunnerStartFailureCode, RunnerStartFailureView, RunnerStopFailureView } from '../../types/webRunners';
import { activeRunnerRecovery } from '../compaction';
import { NodeProcessControl } from '../processControl';
import { reconcileActiveRunners, stopRunnerProcess } from '../reconcile';
import { getLogTtlMs } from '../runnerConfig';
import type { RunnerDependencies } from '../runnerDependencies/type';
import type { RunnerEffects } from '../runnerEffects';
import { cleanupRunnerSession, type RunnerHost } from '../runnerHost';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  tryResolveRunnerHostPlatformFromEffects,
} from '../runnerPlatform';
import { formatRunnerStatus } from '../runnerRecord';
import { formatRunnerFinished, formatRunnerFinishedNotice } from '../runnerRecord';
import type { RunnerSequenceService } from '../runnerSequence';
import type { RunnerHostTeardown } from '../runnerTeardown';
import { presentRunnerRuns } from '../webRunnerRuns';

const COMPLETION_RETRY_MS = 1_000;

export interface RunnerServerRuntime {
  readonly container: RunnerDependencies;
  readonly activity: PoHeadlessActivity;
  /** Lists this session's runners with the background-work coordinator; returns the withdrawal. */
  attachBackgroundWork(this: void, service: PoBackgroundWorkService): () => void;
  ensureSession(sessionId: string): Promise<void>;
  beginShutdown(): void;
  runWork<T>(this: void, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Wakes the agent once when this runner, which it sent to the background, exits. */
  watchRunner(id: string): void;
  setSequences(service: RunnerSequenceService): void;
  sequenceChanged(): void;
  /** Tells the runners panel why a start it asked for did not happen; undefined clears it after one that did. */
  reportStart(sessionId: string, failure: string | undefined, code?: RunnerStartFailureCode): void;
  /** A Stop that did not take; cleared once the run is no longer running. */
  reportStopFailure(sessionId: string, runId: string, message: string): void;
  recoverCompaction(this: void, event: Readonly<Record<string, unknown>>): Promise<void>;
  dispose(this: void): Promise<void>;
}
export function createRunnerServerRuntime(
  effects: RunnerEffects,
  container: RunnerDependencies,
  /** What every session of this build in the hub shares: the registry and the housekeeping loop. */
  host: RunnerHost,
  directEvents: NonNullable<PoServerHostService['context']['directEvents']>,
  /** Absent when no agent runs in this session, so there is nobody to wake. */
  wakeAgent?: (content: string, requestId: string, notice: string) => Promise<void>,
  execution?: PoHeadlessExecutionContext,
  /** Borrowed reporter. The runtime records outcomes but does not own the pipeline. */
  telemetry?: Pick<PoTelemetry, 'recordEvent'>,
  /** Private, least-authority host-owned cleanup for teardown after session grant expiry. */
  teardown?: RunnerHostTeardown,
): RunnerServerRuntime {
  const hostPlatform = requireRunnerHostPlatform(
    container.platform ?? tryResolveRunnerHostPlatformFromEffects(effects),
    'createRunnerServerRuntime',
  );
  const emitTeardownWarning = (message: string): void => {
    if (teardown) teardown.emitWarning(message);
    else emitRunnerWarning(hostPlatform, message);
  };
  const scope = Scope.forkUnsafe(effects.scope);
  const { workFibers, runFiber } = effects.runSync(
    Scope.provide(
      Effect.gen(function* () {
        const workFibers = yield* FiberSet.make<unknown, RunnerBoundaryFailure>();
        return { workFibers, runFiber: yield* FiberSet.runtimePromise(workFibers)() };
      }),
      scope,
    ),
  );
  const lifetime = new AbortController();
  const runWork = <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(new Error('Runner runtime is closing.'));
    return runFiber(
      Effect.tryPromise({
        try: () => work(lifetime.signal),
        catch: runnerErrorFailure,
      }),
    ).catch(rethrowRunnerCause);
  };
  let sessionId: string | undefined;
  let recoveredCompactionId: string | undefined;
  let supervision: Promise<void> | undefined;
  let runtimeDisposal: Promise<void> | undefined;
  let disposal: Promise<void> | undefined;
  let backgroundWorkItems: BackgroundProviderWorkItem[] = [];
  let backgroundWorkProvider: BackgroundWorkProviderHandle | undefined;
  // Nothing else tells the model a background runner ended, so without this an
  // agent that finished its turn waiting on one idles until a person prompts it.
  const watched = new Set<string>();
  let unsubscribeWatched: (() => void) | undefined;
  let wakes: Promise<void> | undefined;
  let pendingWakes = 0;
  let closing = false;
  let cancelRetry: (() => void) | undefined;
  /** Stops the shared loop refreshing this session and sweeping around it. */
  let detach: (() => void) | undefined;
  let startFailure: RunnerStartFailureView | undefined;
  let startFailures = 0;
  let stopFailure: RunnerStopFailureView | undefined;
  let sequences: RunnerSequenceService | undefined;

  /** Every runner of every session the registry knows, reclaimed when its owning process is gone. */
  const reclaimOrphans = async (): Promise<void> => {
    const reclaimed = await reconcileActiveRunners({
      registry: container.runnerRegistry,
      launcher: container.launcher,
      rmuxBackend: container.rmuxBackend,
      processControl: container.processControl,
      currentHostPid: hostPlatform.hostProcess.pid,
      startup: false,
    });
    for (const error of reclaimed.errors) emitRunnerWarning(hostPlatform, error);
  };

  // The activity is optional and source-gated. The retained server plugin owns the
  // session runtime, so disabling the activity must not tear down its jobs.
  const ensureSession = (requestedSessionId: string): Promise<void> => {
    if (closing) return Promise.reject(new Error('Runner runtime is closing.'));
    if (sessionId !== undefined && sessionId !== requestedSessionId) {
      throw new Error(`Runner runtime belongs to session ${sessionId}.`);
    }
    sessionId ??= requestedSessionId;
    supervision ??= (async () => {
      void telemetry
        ?.recordEvent('po_runner.session_started', { outcome: 'started' })
        .catch((error: unknown) =>
          emitRunnerWarning(hostPlatform, `Could not record runner session telemetry: ${String(error)}`),
        );
      if (closing) return;
      container.paths.setSessionId(requestedSessionId);
      if ((await container.lifeline.arm(requestedSessionId)) === undefined) {
        throw new Error('Could not arm runner supervision lifeline.');
      }
      if (closing) return;
      const promotedIds = (await container.runnerRegistry.listAll(requestedSessionId))
        // Legacy records only distinguish promotions. Never replay their completed history.
        .filter((record) => record.promoted && (record.wakePending ?? record.state === 'running'))
        .map((record) => record.id);
      // Only this session's runners: the shared host reclaims the ones other sessions left behind.
      const reconciled = await reconcileActiveRunners({
        registry: container.runnerRegistry,
        launcher: container.launcher,
        rmuxBackend: container.rmuxBackend,
        processControl: container.processControl,
        currentHostPid: hostPlatform.hostProcess.pid,
        startup: true,
        startupSessionId: requestedSessionId,
        active: await container.runnerRegistry.listBySession(requestedSessionId),
      });
      for (const error of reconciled.errors) emitRunnerWarning(hostPlatform, error);
      void telemetry
        ?.recordEvent('po_runner.reconciled', {
          'runner.reclaimed_count': reconciled.reclaimed.length,
          'runner.error_count': reconciled.errors.length,
          outcome: reconciled.errors.length === 0 ? 'completed' : 'degraded',
        })
        .catch((error: unknown) =>
          emitRunnerWarning(hostPlatform, `Could not record runner reconcile telemetry: ${String(error)}`),
        );
      await sequences?.recover();
      if (!closing) {
        unsubscribeRunnerUpdates ??= container.runnerRegistry.subscribe(
          () => requestPublish(requestedSessionId),
          requestedSessionId,
        );
        // Reconciliation may have completed retained promotions already.
        for (const id of promotedIds) watchRunner(id);
        requestPublish(requestedSessionId);
        // One shared loop refreshes this session from here on, and sweeps history around it.
        detach ??= host.attach({
          sessionId: requestedSessionId,
          paths: container.paths,
          historyTtlMs: getLogTtlMs(container.environment),
          refresh: () => refreshSession(requestedSessionId),
          reclaimOrphans: () => (closing ? Promise.resolve() : runWork(() => reclaimOrphans())),
        });
      }
    })().catch((error: unknown) => {
      supervision = undefined;
      throw error;
    });
    return supervision;
  };

  const disposeRuntime = (): Promise<void> => {
    runtimeDisposal ??= (async () => {
      await supervision?.catch((error: unknown) =>
        emitTeardownWarning(`Could not initialize headless runner supervision: ${String(error)}`),
      );
      const ownedSessionId = sessionId;
      if (ownedSessionId === undefined) {
        await effects.run(FiberSet.awaitEmpty(workFibers));
        await effects.run(Scope.close(scope, Exit.void));
        return;
      }
      let processesStopped = false;
      await runCleanups(
        [
          () => sequences?.dispose(),
          () => effects.run(FiberSet.awaitEmpty(workFibers)),
          async () => {
            const records = await container.runnerRegistry.listBySession(ownedSessionId);
            const useTeardownProcessControl =
              teardown !== undefined && container.processControl instanceof NodeProcessControl;
            const processControl = useTeardownProcessControl
              ? teardown.createOwnedProcessControl(
                  new Set(records.filter((record) => record.sessionId === ownedSessionId).map((record) => record.pid)),
                )
              : container.processControl;
            const waitForLivenessPoll = () =>
              effects.run(
                Effect.callback<void>((resume) =>
                  Effect.sync(container.clock.after(LIVENESS_POLL_MS, () => resume(Effect.void))),
                ),
              );
            const stopOwnedProcess = async (pid: number): Promise<boolean> => {
              if (!processControl.isAlive(pid)) return false;
              processControl.signalGroup(pid, 'SIGTERM');
              const deadline = container.clock.now() + TERM_GRACE_MS;
              while (container.clock.now() < deadline) {
                if (!processControl.isAlive(pid)) return true;
                await waitForLivenessPoll();
              }
              return !processControl.isAlive(pid);
            };
            const launcher: ILauncher = useTeardownProcessControl
              ? {
                  launch: () => Promise.reject(new Error('Runner launcher is unavailable during teardown.')),
                  stop: stopOwnedProcess,
                }
              : container.launcher;
            const rmuxBackend: IRmuxBackend = useTeardownProcessControl
              ? {
                  ...container.rmuxBackend,
                  stop: (_target, expectedPid) => stopOwnedProcess(expectedPid),
                }
              : container.rmuxBackend;
            const stop = async (record: (typeof records)[number]) => {
              await stopRunnerProcess(
                record,
                launcher,
                rmuxBackend,
                {
                  registry: container.runnerRegistry,
                  intent: {
                    reason: 'stopped',
                    terminationReason: 'parent_session_cleanup',
                    stopReason: 'session ended',
                  },
                },
                processControl,
              );
              // Success can mean only that SIGKILL or the mux close was accepted.
              // Allow asynchronous exit to land, but never complete a still-live runner.
              const deadline = container.clock.now() + TERM_GRACE_MS;
              while (processControl.isAlive(record.pid)) {
                if (container.clock.now() >= deadline) {
                  throw new Error(`Could not stop runner ${record.id} during session shutdown`);
                }
                await waitForLivenessPoll();
              }
              await container.runnerRegistry.complete(
                record.id,
                { reason: 'stopped', code: null, signal: null, stopReason: 'session ended' },
                ownedSessionId,
              );
            };
            const results = await effects.run(
              Effect.forEach(
                records,
                (record) =>
                  Effect.tryPromise({
                    try: () => stop(record),
                    catch: runnerErrorFailure,
                  }).pipe(Effect.catch((failure) => Effect.succeed(failure.cause))),
                { concurrency: 8 },
              ),
            );
            const errors = results.filter((result) => result instanceof Error);
            if (errors.length) throw new AggregateError(errors, 'Runner process cleanup failed.');
            processesStopped = true;
          },
          () => container.bashRunService.dispose?.(),
          () => container.rmuxBackend.dispose?.(),
          () => effects.run(Scope.close(scope, Exit.void)),
          () => container.ptyHost.disposeAll(),
          async () => {
            if (!processesStopped) return;
            await cleanupRunnerSession({
              sessionId: ownedSessionId,
              paths: container.paths,
              processRegistry: container.processRegistry,
              ownerPid: teardown ? teardown.ownerPid : hostPlatform.hostProcess.pid,
              processControl: container.processControl,
              generation: container.lifeline.generation?.(),
              platform: hostPlatform,
              effects,
              ...(teardown === undefined ? {} : { teardown }),
            });
            await container.lifeline.forget?.();
          },
          () => container.lifeline.dispose(),
          async () => {
            await container.runnerRegistry.drain?.();
            container.runnerRegistry.close();
          },
        ],
        'Runner runtime cleanup failed.',
      );
    })();
    return runtimeDisposal;
  };

  let refreshInFlight: Promise<void> | undefined;
  const refreshSession = (ownedSessionId: string): Promise<void> => {
    if (closing) return Promise.resolve();
    refreshInFlight ??= refreshNow(ownedSessionId).finally(() => {
      refreshInFlight = undefined;
    });
    return refreshInFlight;
  };
  const refreshNow = async (ownedSessionId: string): Promise<void> => {
    if (closing) return;
    try {
      await sequences?.refresh();
      const reconciled = await reconcileActiveRunners({
        registry: container.runnerRegistry,
        launcher: container.launcher,
        rmuxBackend: container.rmuxBackend,
        processControl: container.processControl,
        currentHostPid: hostPlatform.hostProcess.pid,
        startup: false,
        active: await container.runnerRegistry.listBySession(ownedSessionId),
      });
      for (const error of reconciled.errors) emitRunnerWarning(hostPlatform, error);
      if (!closing) {
        requestPublish(ownedSessionId);
        wakeForFinished(ownedSessionId);
      }
    } catch (error) {
      emitRunnerWarning(hostPlatform, `Could not refresh po-runner: ${String(error)}`);
    }
  };
  // The status loop publishes every tick; only a changed feed is news to the page.
  let sentRuns: string | undefined;
  const publishRuns = async (ownedSessionId: string): Promise<void> => {
    try {
      const records = await container.runnerRegistry.listAll(ownedSessionId);
      if (closing) return;
      if (execution) {
        const root = resolveRootSessionId(ownedSessionId, container.environment);
        const count = (await container.runnerRegistry.list()).filter(
          (record) => (record.rootSessionId ?? record.sessionId) === root,
        ).length;
        if (closing) return;
        execution.client.setStatus(RUNNER_STATUS_KEY, formatRunnerStatus(count));
      }
      if (closing) return;
      const nextBackgroundWork: BackgroundProviderWorkItem[] = records
        .filter((record) => record.state === 'running' || watched.has(record.id))
        .map((record) => ({
          id: record.id,
          sessionId: record.sessionId,
          label: record.name,
          // An absent status holds ownership until completion admission succeeds. A running runner
          // nobody watches (`/runners start`, routed launches, sequence stages) is a service; a
          // sequence's own item carries whether its run is awaited.
          ...(record.state === 'running'
            ? { status: watched.has(record.id) ? record.state : BACKGROUND_SERVICE_STATUS }
            : {}),
        }));
      nextBackgroundWork.push(...(sequences?.activeWork() ?? []));
      if (JSON.stringify(nextBackgroundWork) !== JSON.stringify(backgroundWorkItems)) {
        backgroundWorkItems = nextBackgroundWork;
        backgroundWorkProvider?.update();
      }
      // A run that exited, or a Stop that finally took, has nothing left to retry.
      if (stopFailure && !records.some((record) => record.id === stopFailure?.runId && record.state === 'running'))
        stopFailure = undefined;
      const queuedSequences = sequences?.queuedSequences() ?? [];
      const runs = {
        runs: presentRunnerRuns(records, Date.now()),
        ...(queuedSequences.length ? { queuedSequences } : {}),
        ...(execution ? { sessionDirectory: execution.cwd } : {}),
        ...(startFailure ? { startFailure } : {}),
        ...(stopFailure ? { stopFailure } : {}),
      };
      const serialized = JSON.stringify(runs);
      if (serialized !== sentRuns) {
        sentRuns = serialized;
        directEvents.publish(RUNNER_RUNS_TYPE, ownedSessionId, runs);
      }
    } catch (error) {
      emitRunnerWarning(hostPlatform, `Could not publish runner state: ${String(error)}`);
    }
  };
  let publishInFlight: Promise<void> | undefined;
  let publishAgain = false;
  let unsubscribeRunnerUpdates: (() => void) | undefined;
  const requestPublish = (ownedSessionId: string): void => {
    if (closing) return;
    publishAgain = true;
    if (publishInFlight !== undefined) return;
    publishInFlight = (async () => {
      do {
        publishAgain = false;
        await publishRuns(ownedSessionId);
      } while (publishAgain && !closing);
    })()
      .catch((error: unknown) => {
        emitRunnerWarning(hostPlatform, `Could not schedule runner state publication: ${String(error)}`);
      })
      .finally(() => {
        publishInFlight = undefined;
        if (publishAgain) requestPublish(ownedSessionId);
      });
  };

  // Sequenced so two runners exiting in the same tick each wake the agent once.
  const wakeForFinished = (ownedSessionId: string): void => {
    if (closing) return;
    if (wakes) {
      pendingWakes++;
      return;
    }
    wakes = runWork(async () => {
      if (closing) return;
      let retry = false;
      // Deleting the entry being visited is safe for a Set iterator.
      for (const id of watched) {
        if (closing) return;
        try {
          const record = await container.runnerRegistry.get(id, ownedSessionId);
          if (closing) return;
          if (record?.state === 'running') continue;
          // A record swept before it was seen leaves nothing to report.
          if (record)
            await wakeAgent?.(
              formatRunnerFinished(record),
              `runner-finished:${JSON.stringify([ownedSessionId, id])}`,
              formatRunnerFinishedNotice(record),
            );
          if (record?.wakePending) await container.runnerRegistry.acknowledgeWake?.(id, ownedSessionId);
          watched.delete(id);
          requestPublish(ownedSessionId);
        } catch (error) {
          retry = true;
          emitRunnerWarning(hostPlatform, `Could not report finished runner ${id}: ${String(error)}`);
        }
      }
      if (retry && !closing && cancelRetry === undefined) {
        cancelRetry = container.clock.after(COMPLETION_RETRY_MS, () => {
          cancelRetry = undefined;
          wakeForFinished(ownedSessionId);
        });
      }
      if (watched.size === 0) {
        cancelRetry?.();
        cancelRetry = undefined;
        unsubscribeWatched?.();
        unsubscribeWatched = undefined;
      }
    })
      .catch((error: unknown) => {
        emitRunnerWarning(hostPlatform, `Could not report a finished runner: ${String(error)}`);
      })
      .finally(() => {
        wakes = undefined;
        if (pendingWakes > 0) {
          pendingWakes--;
          wakeForFinished(ownedSessionId);
        }
      });
  };

  const watchRunner = (id: string): void => {
    const ownedSessionId = sessionId;
    if (!wakeAgent || closing || ownedSessionId === undefined) return;
    watched.add(id);
    requestPublish(ownedSessionId);
    // Independent of the optional activity: the wake-up must not depend on a
    // browser watching the runner list.
    unsubscribeWatched ??= container.runnerRegistry.subscribe(() => wakeForFinished(ownedSessionId), ownedSessionId);
    // It may already have exited between promotion and subscription.
    wakeForFinished(ownedSessionId);
  };

  const beginShutdown = (): void => {
    closing = true;
    lifetime.abort(new Error('Runner session ended.'));
  };
  const activity: PoHeadlessActivity = {
    name: 'runner',
    // Session creation waits on activity start, so supervision runs in the
    // background (it publishes once ready); bash and compaction recovery still
    // await `ensureSession`.
    start: async (executionContext: PoHeadlessExecutionContext) => {
      void ensureSession(executionContext.sessionId).catch((error: unknown) =>
        emitRunnerWarning(hostPlatform, `Could not initialize headless runner supervision: ${String(error)}`),
      );
      requestPublish(executionContext.sessionId);
      return () => {
        // The retained owner keeps supervision alive. Optional activity toggles
        // must not repeat startup cleanup, subscriptions, or history initialization.
      };
    },
  };
  return {
    container,
    activity,
    ensureSession,
    beginShutdown,
    runWork,
    watchRunner,
    setSequences(service) {
      sequences = service;
    },
    sequenceChanged() {
      if (sessionId !== undefined) requestPublish(sessionId);
    },
    reportStart(startedSessionId, failure, code) {
      startFailures += 1;
      startFailure =
        failure === undefined
          ? undefined
          : {
              id: `${String(Date.now())}-${String(startFailures)}`,
              message: failure,
              ...(code === undefined ? {} : { code }),
            };
      requestPublish(startedSessionId);
    },
    reportStopFailure(stoppedSessionId, runId, message) {
      startFailures += 1;
      stopFailure = { id: `${String(Date.now())}-${String(startFailures)}`, runId, message };
      requestPublish(stoppedSessionId);
    },
    async recoverCompaction(event) {
      if (
        event.status !== 'completed' ||
        closing ||
        !execution ||
        typeof event.entryId !== 'string' ||
        event.entryId === recoveredCompactionId
      )
        return;
      const entries = await execution.session.entries({ type: 'compaction', limit: 1 });
      const compacted = entries.findLast((entry) => entry.type === 'compaction');
      if (closing || compacted?.id !== event.entryId) return;
      await ensureSession(execution.sessionId);
      let records;
      try {
        records = await container.runnerRegistry.listBySession(execution.sessionId);
      } catch (error) {
        emitRunnerWarning(hostPlatform, `Could not read runner compaction recovery: ${String(error)}`);
        return;
      }
      if (closing) return;
      const active = records.filter((record) => record.state === 'running');
      const text = [activeRunnerRecovery(active), await sequences?.recoveryText()].filter(Boolean).join('\n');
      if (!text) return;
      await execution.session.appendMessage?.({
        type: 'po-runner-compaction',
        text,
        display: false,
        details: { sessionId: execution.sessionId, runnerIds: active.map((record) => record.id) },
      });
      if (!closing) recoveredCompactionId = event.entryId;
    },
    attachBackgroundWork: (service) => {
      const registration = service.register({
        provider: BACKGROUND_WORK_PROVIDER,
        listActiveWork: () => backgroundWorkItems,
      });
      backgroundWorkProvider = registration;
      return () => {
        registration.dispose();
        if (backgroundWorkProvider === registration) backgroundWorkProvider = undefined;
      };
    },
    dispose() {
      if (disposal) return disposal;
      beginShutdown();
      disposal = (async () => {
        // Session cleanup completes every runner it stops, and none of those may
        // start a turn in a session that is going away.
        closing = true;
        detach?.();
        detach = undefined;
        cancelRetry?.();
        cancelRetry = undefined;
        watched.clear();
        unsubscribeWatched?.();
        unsubscribeWatched = undefined;
        unsubscribeRunnerUpdates?.();
        unsubscribeRunnerUpdates = undefined;
        await wakes;
        await publishInFlight;
        await refreshInFlight;
        try {
          execution?.client.setStatus(RUNNER_STATUS_KEY, undefined);
        } catch (error) {
          emitTeardownWarning(`Could not clear runner status: ${String(error)}`);
        }
        await disposeRuntime();
      })();
      return disposal;
    },
  };
}
