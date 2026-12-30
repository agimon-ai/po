import type { PoHostContribution, PoHostContributionActivation } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Fiber, Scope } from 'effect';

import {
  type WorkflowBoundaryFailure,
  workflowBoundaryCause,
  workflowBoundaryFailure,
} from '../../dataTypes/workflowBoundaryFailure';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import { WorkflowRecoveryError } from '../../dataTypes/WorkflowRecoveryError';
import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import { workflowRunOwner } from '../piToolBridge';
import { resumableFrom } from '../runResume';
import { workflowRunLocations } from '../workflowArtifacts';
import { runWorkflowBoundary } from '../workflowInvocation';
import { WorkflowRegistryService } from '../WorkflowRegistryService';
import { WorkflowRegistryObserverService } from '../WorkflowRunObserverService';
import { WORKFLOW_REGISTRY_OBSERVER_CONTRACT } from '../WorkflowRunObserverService/types';
import { awaitWorkflowMountEffect, createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { WORKFLOW_LAUNCHER_SESSIONS } from '../workflowServices';
import { isWorkflowSession } from '../workflowSession';
import type { WorkflowJsonObject } from '../workflowStore/type';
import { createWorkflowTelemetry } from '../workflowTelemetry';
import { listDynamicWorkflowRecords } from '../workflowTracker';

const invocationFor = (runtime?: Pick<WorkflowRuntimeContext, 'invocation'>) =>
  runtime?.invocation ?? createUnmountedWorkflowInvocation();

const tryPort = <A>(thunk: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, WorkflowBoundaryFailure> =>
  Effect.tryPromise({ try: thunk, catch: workflowBoundaryFailure });

/** Scan once per elected activation. Owner startup performs the actual replay. */
export function sweepWorkflowRestartsEffect(
  runtime: WorkflowRuntimeContext,
  activation: PoHostContributionActivation,
  notice: (message: string) => void,
  options?: { readonly mountAwaited?: boolean },
): Effect.Effect<void, WorkflowBoundaryFailure> {
  const { signal } = activation;
  const sessions = activation.host.context.sessionService;
  if (!sessions?.revive || signal.aborted) return Effect.void;
  const revive = sessions.revive.bind(sessions);
  const report = (context: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            if (!signal.aborted) notice(context + ' failed: ' + String(workflowBoundaryCause(Cause.squash(cause))));
          }),
    );
  const owners = new Map<
    string,
    {
      yaml: { registry: WorkflowRegistryService; run: WorkflowRunRecord }[];
      dynamic: Awaited<ReturnType<typeof listDynamicWorkflowRecords>>;
    }
  >();
  const ownerFor = (id: string) => {
    let owner = owners.get(id);
    if (!owner) {
      owner = { yaml: [], dynamic: [] };
      owners.set(id, owner);
    }
    return owner;
  };
  return Effect.gen(function* () {
    // The elected host can activate before pluginMount binds its invocation.
    if (!options?.mountAwaited && runtime.invocation) {
      const mountExit = yield* Effect.exit(
        awaitWorkflowMountEffect(runtime.invocation, {
          awaitDispatchReady: runtime.awaitDispatchReady,
          signal,
        }),
      );
      if (Exit.isFailure(mountExit)) {
        if (Cause.hasInterruptsOnly(mountExit.cause) || signal.aborted) return;
        return yield* Effect.failCause(mountExit.cause);
      }
      if (signal.aborted) return;
    }
    yield* Effect.gen(function* () {
      const locations = yield* tryPort(() => workflowRunLocations(runtime));
      for (const { homeDir } of locations) {
        if (signal.aborted) return;
        const registry = new WorkflowRegistryService(runtime, homeDir);
        yield* Effect.gen(function* () {
          const runs = yield* tryPort(() => registry.listRuns());
          // Group one authority snapshot instead of listing the entire history again for each owner.
          const groups = new Map<string, WorkflowRunRecord[]>();
          for (const run of runs) {
            const id = workflowRunOwner(run);
            if (!id) continue;
            const owned = groups.get(id);
            if (owned) owned.push(run);
            else groups.set(id, [run]);
          }
          for (const [id, owned] of groups) {
            if (signal.aborted) return;
            // Uncertain attempts need their owner to finalize them, not to replay them.
            yield* resumableFrom(registry, owned, Boolean(runtime.workflowHost.durable), 'owner-discovery').pipe(
              Effect.map((found) => {
                for (const run of found) ownerFor(id).yaml.push({ registry, run });
              }),
              report('Workflow restart scan for ' + id),
            );
          }
        }).pipe(report('Workflow restart scan for ' + homeDir));
        if (signal.aborted) return;
        yield* Effect.gen(function* () {
          for (const entry of yield* tryPort(() =>
            listDynamicWorkflowRecords(runtime, undefined, registry.authorityId, ['running', 'interrupted']),
          )) {
            if (entry.record.status === 'running' || entry.record.status === 'interrupted')
              ownerFor(entry.record.sessionId).dynamic.push(entry);
          }
        }).pipe(report('Dynamic workflow restart scan for ' + homeDir));
      }
      for (const [id, owner] of owners) {
        if (signal.aborted) return;
        yield* Effect.gen(function* () {
          const scope = sessions.scopes?.().find((item) => item.sessionId === id);
          const dormant = sessions.dormant?.().find((item) => item.sessionId === id);
          // A workflow session with a resumable YAML run owns the replay, even on Node.
          if (
            owner.yaml.length === 0 &&
            !runtime.workflowHost.durable &&
            isWorkflowSession(scope ?? { sessionContext: { provenance: dormant?.sessionProvenance } })
          )
            return;
          const result = yield* tryPort(() => revive(id, { automatic: true }));
          if (signal.aborted) return;
          if (result === 'paused')
            notice(`Workflow restart for ${id} is paused by crash recovery. Use Wake to resume.`);
          if (result !== 'not_found') return;
          for (const { registry, run } of owner.yaml) {
            if (signal.aborted) return;
            yield* Effect.gen(function* () {
              const final = run.stage === 'running' ? yield* tryPort(() => registry.reconcileStaleRun(run, id)) : run;
              if (signal.aborted) return;
              yield* tryPort(() => registry.clearResume(final, id));
            }).pipe(report(`Workflow restart finalization for ${id}/${run.runKey}`));
          }
          for (const entry of owner.dynamic) {
            if (signal.aborted) return;
            yield* Effect.gen(function* () {
              const { roots, runs } = entry.record;
              yield* tryPort(async () =>
                runtime.workflowStore?.()?.updateDynamicRun({
                  recordId: entry.recordId,
                  status: 'stopped',
                  state: structuredClone({ roots, runs }) as unknown as WorkflowJsonObject,
                  revision: entry.record.revision,
                }),
              );
            }).pipe(report(`Dynamic workflow restart finalization for ${id}/${entry.recordId}`));
          }
        }).pipe(report(`Workflow restart for ${id}`));
      }
    }).pipe(report(`Workflow restart discovery`));
  });
}

/** Scan once per elected activation. Owner startup performs the actual replay. */
export async function sweepWorkflowRestarts(
  runtime: WorkflowRuntimeContext,
  activation: PoHostContributionActivation,
  notice: (message: string) => void,
): Promise<void> {
  const { signal } = activation;
  if (!activation.host.context.sessionService?.revive || signal.aborted) return;
  // The elected host can activate before pluginMount binds its invocation.
  if (runtime.invocation) {
    try {
      await runWorkflowBoundary(
        createUnmountedWorkflowInvocation(),
        'restart_sweep.await_mount',
        awaitWorkflowMountEffect(runtime.invocation, {
          awaitDispatchReady: runtime.awaitDispatchReady,
          signal,
        }),
        { signal },
      );
    } catch (error) {
      if (!signal.aborted) throw error;
      return;
    }
    if (signal.aborted) return;
  }
  try {
    await runWorkflowBoundary(
      invocationFor(runtime),
      'restart_sweep',
      sweepWorkflowRestartsEffect(runtime, activation, notice, { mountAwaited: true }),
      { signal },
    );
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** Observation and restart share the package's one elected host offer. */
export function createWorkflowHostContribution(runtime: WorkflowRuntimeContext): PoHostContribution {
  return {
    packageName: '@agimon-ai/po-workflow',
    async activate(activation) {
      const observer = new WorkflowRegistryObserverService();
      try {
        await activation.provide(WORKFLOW_REGISTRY_OBSERVER_CONTRACT, observer);
        const sessions = activation.host.context.sessionService;
        const revive = sessions?.revive?.bind(sessions);
        if (sessions?.dormant && revive)
          await activation.provide(WORKFLOW_LAUNCHER_SESSIONS, {
            dormant: () => sessions.dormant?.() ?? [],
            revive: async (id, options) => {
              const result = await revive(id, options);
              if (typeof result === 'object')
                throw new WorkflowRecoveryError({
                  code: 'WORKFLOW_RECOVERY_UNEXPECTED_RESULT',
                  message: 'Unexpected recovery check during launcher revival.',
                });
              return result;
            },
          });
      } catch (error) {
        observer.dispose();
        throw error;
      }
      const telemetry = createWorkflowTelemetry(runtime);
      const notice = (message: string): void => {
        void telemetry.recordWarning(
          'po_workflow.restart_sweep',
          new WorkflowLifecycleError({ code: 'WORKFLOW_RESTART_SWEEP_WARNING', message }),
        );
      };
      const reportBoundaryFailure = (context: string, error: unknown): void => {
        const cause = workflowBoundaryCause(error);
        const reason = cause instanceof Error ? cause.name : typeof cause;
        notice(`${context} failed (${reason}).`);
      };
      const invocation = createUnmountedWorkflowInvocation();
      const sweepScope = await runWorkflowBoundary(invocation, 'restart_sweep.scope', Scope.make());
      const sweepFiber = await runWorkflowBoundary(
        invocation,
        'restart_sweep.start',
        Effect.gen(function* () {
          const fiber = yield* Effect.forkIn(
            sweepWorkflowRestartsEffect(runtime, activation, notice).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.sync(() => notice(String(workflowBoundaryCause(Cause.squash(cause))))),
              ),
            ),
            sweepScope,
          );
          const onAbort = () => {
            void runWorkflowBoundary(invocation, 'restart_sweep.abort', Fiber.interrupt(fiber)).catch((error) => {
              reportBoundaryFailure('Workflow restart abort', error);
            });
          };
          if (activation.signal.aborted) {
            onAbort();
          } else {
            activation.signal.addEventListener('abort', onAbort, { once: true });
            yield* Scope.addFinalizer(
              sweepScope,
              Effect.sync(() => activation.signal.removeEventListener('abort', onAbort)),
            );
          }
          return fiber;
        }),
      );
      return async () => {
        await runWorkflowBoundary(invocation, 'restart_sweep.dispose', Fiber.interrupt(sweepFiber)).catch((error) =>
          reportBoundaryFailure('Workflow restart disposal', error),
        );
        observer.dispose();
        await runWorkflowBoundary(invocation, 'restart_sweep.close', Scope.close(sweepScope, Exit.void)).catch(
          (error) => reportBoundaryFailure('Workflow restart scope cleanup', error),
        );
        await telemetry.shutdown();
      };
    },
  };
}
