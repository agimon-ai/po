import { Effect, Exit } from 'effect';

import {
  type WorkflowBoundaryFailure,
  workflowBoundaryCause,
  workflowBoundaryFailure,
  WorkflowRefusal,
} from '../../dataTypes/workflowBoundaryFailure';
import type { WorkflowRunRecord, WorkflowRunWait } from '../../schemas/workflowEngine';
import { workflowRunOwner } from '../piToolBridge';
import type { ServerLauncher } from '../serverLaunch/type';
import type { StepApprovals } from '../stepExecutor/type';
import { runWorkflowBoundary } from '../workflowInvocation';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';
import { assertWorkflowEnvironment, createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

/** Another resume or Stop holds the run, or this session is closing. */
const TRANSIENT = /recovery (is|claim is) already (claimed|adopted)|workflow session is closing/;
const concurrency = 8;

const invocationFor = (runtime?: Pick<WorkflowRuntimeContext, 'invocation'>) =>
  runtime?.invocation ?? createUnmountedWorkflowInvocation();

const tryPort = <A>(thunk: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, WorkflowBoundaryFailure> =>
  Effect.tryPromise({ try: thunk, catch: workflowBoundaryFailure });

const checkSignal = (signal?: AbortSignal): Effect.Effect<void> => (signal?.aborted ? Effect.interrupt : Effect.void);

const combinedSignal = (outer: AbortSignal | undefined, inner: AbortSignal): AbortSignal =>
  outer ? AbortSignal.any([outer, inner]) : inner;

/** Check stops against the same discovery snapshot used for stale reconciliation. */
export function resumableFrom(
  registry: WorkflowRegistryService,
  runs: WorkflowRunRecord[],
  includeUncertain = false,
  phase: 'owner-discovery' | 'resume' = 'resume',
): Effect.Effect<WorkflowRunRecord[], WorkflowBoundaryFailure> {
  const candidates = runs.filter((run) => {
    const runnable =
      run.stage === 'error'
        ? run.outcome === 'interrupted' && run.resume !== undefined
        : run.stage === 'running' && run.stale && (includeUncertain || run.executionState !== 'paused');
    return runnable && (includeUncertain || !registry.runtime.workflowHost.durable?.interruptionReason?.(run.runKey));
  });
  return Effect.gen(function* () {
    if (candidates.length === 0) return [];
    const envAvailable = Boolean(registry.runtime?.environment?.isAvailable());
    const needsEnvCheck =
      phase === 'resume' && (envAvailable || candidates.some((run) => run.environmentBinding !== undefined));
    if (needsEnvCheck && registry.runtime.awaitDispatchReady) {
      const awaitReady = registry.runtime.awaitDispatchReady;
      const ready = yield* Effect.isSuccess(
        tryPort((fiberSignal) => awaitReady({ signal: combinedSignal(registry.runtime.workflowSignal, fiberSignal) })),
      );
      if (!ready) return [];
    }
    const allowed = yield* Effect.forEach(
      candidates,
      (run) =>
        Effect.gen(function* () {
          // Host discovery can wake an owner, but only its session can validate the binding for replay.
          if (phase === 'resume' && (envAvailable || run.environmentBinding !== undefined)) {
            const valid = yield* Effect.isSuccess(
              tryPort((fiberSignal) =>
                assertWorkflowEnvironment(registry.runtime, run.environmentBinding, {
                  requireBinding: true,
                  signal: combinedSignal(registry.runtime.workflowSignal, fiberSignal),
                }),
              ),
            );
            if (!valid) return false;
          }
          return true;
        }),
      { concurrency },
    );
    const valid = candidates.filter((_, index) => allowed[index]);
    const skipStop = (run: WorkflowRunRecord) => includeUncertain && run.stage === 'running';
    const ids = valid.filter((run) => !skipStop(run)).map((run) => run.runId ?? '');
    if (!ids.length) return valid;
    const stopped = yield* tryPort(() => registry.stoppedRunIds(ids));
    return valid.filter((run) => skipStop(run) || !stopped.has(run.runId ?? ''));
  });
}

function ownedRuns(
  registry: WorkflowRegistryService,
  ownerId: string,
): Effect.Effect<WorkflowRunRecord[], WorkflowBoundaryFailure> {
  return Effect.map(
    tryPort(() => registry.listRuns(undefined, ownerId)),
    (runs) => runs.filter((run) => workflowRunOwner(run) === ownerId),
  );
}

export function findResumableRunsEffect(
  registry: WorkflowRegistryService,
  ownerId: string,
  includeUncertain = false,
): Effect.Effect<WorkflowRunRecord[], WorkflowBoundaryFailure> {
  return Effect.flatMap(ownedRuns(registry, ownerId), (runs) => resumableFrom(registry, runs, includeUncertain));
}

export function findResumableRuns(
  registry: WorkflowRegistryService,
  ownerId: string,
  includeUncertain = false,
): Promise<WorkflowRunRecord[]> {
  return runWorkflowBoundary(
    invocationFor(registry.runtime),
    'run_resume.find',
    findResumableRunsEffect(registry, ownerId, includeUncertain),
  );
}

/** Drain independent attempts before reporting a failure: a sibling may already have dispatched. */
function attempts<A, E>(
  runs: WorkflowRunRecord[],
  f: (run: WorkflowRunRecord) => Effect.Effect<A, E>,
): Effect.Effect<A[], E> {
  return Effect.gen(function* () {
    const exits = yield* Effect.forEach(runs, (run) => Effect.exit(Effect.suspend(() => f(run))), { concurrency });
    const results: A[] = [];
    for (const exit of exits) {
      if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
      results.push(exit.value);
    }
    return results;
  });
}

export function resumeRunsEffect(
  registry: WorkflowRegistryService,
  ownerId: string,
  launcher: Pick<ServerLauncher, 'recover'>,
  signal?: AbortSignal,
): Effect.Effect<void, WorkflowBoundaryFailure | WorkflowRefusal> {
  return Effect.gen(function* () {
    const runs = yield* ownedRuns(registry, ownerId);
    const resumable = yield* resumableFrom(registry, runs);
    // Paused and stopped crashes also become interrupted, but never enter recovery.
    yield* attempts(
      runs.filter((run) => run.stage === 'running' && run.stale),
      (run) =>
        Effect.gen(function* () {
          yield* checkSignal(signal);
          yield* tryPort(() => registry.reconcileStaleRun(run, ownerId));
        }),
    );
    yield* attempts(resumable, (run) =>
      Effect.gen(function* () {
        yield* checkSignal(signal);
        const checkEnv = Boolean(registry.runtime.environment?.isAvailable()) || run.environmentBinding !== undefined;
        if (checkEnv) {
          const effectiveSignal = signal ?? registry.runtime.workflowSignal;
          if (registry.runtime.awaitDispatchReady) {
            const awaitReady = registry.runtime.awaitDispatchReady;
            const ready = yield* Effect.isSuccess(
              tryPort((fiberSignal) => awaitReady({ signal: combinedSignal(effectiveSignal, fiberSignal) })),
            );
            yield* checkSignal(signal);
            if (!ready) return;
          }
          const valid = yield* Effect.isSuccess(
            tryPort((fiberSignal) =>
              assertWorkflowEnvironment(registry.runtime, run.environmentBinding, {
                requireBinding: true,
                signal: combinedSignal(effectiveSignal, fiberSignal),
              }),
            ),
          );
          yield* checkSignal(signal);
          if (!valid) return;
        }
        yield* checkSignal(signal);
        const result = yield* Effect.uninterruptible(
          tryPort(() =>
            launcher.recover(
              { workspace: run.workspace, runKey: run.runKey },
              { reason: 'startup', expectedRunId: run.runId },
            ),
          ),
        );
        if (result.isError) return yield* new WorkflowRefusal({ message: JSON.stringify(result.content) });
      }),
    );
  });
}

/** Finalize this owner's dead runs, then replay runnable ones through recovery's claim and adopt path. */
export function resumeRuns(
  registry: WorkflowRegistryService,
  ownerId: string,
  launcher: Pick<ServerLauncher, 'recover'>,
  signal?: AbortSignal,
): Promise<void> {
  return runWorkflowBoundary(
    invocationFor(registry.runtime),
    'run_resume.resume',
    resumeRunsEffect(registry, ownerId, launcher, signal),
    signal ? { signal } : undefined,
  );
}

function decided(
  approvals: Pick<StepApprovals, 'unsettled'>,
  wait: WorkflowRunWait,
): Effect.Effect<boolean, WorkflowBoundaryFailure> {
  return Effect.gen(function* () {
    for (const entry of wait.entries) {
      const records = yield* tryPort(() => approvals.unsettled(entry.sessionId));
      if (records.length === 0 || records.some((record) => record.state !== 'pending')) return true;
    }
    return false;
  });
}

export function waitDecidedEffect(
  approvals: Pick<StepApprovals, 'unsettled'>,
  wait: WorkflowRunWait,
): Effect.Effect<boolean, WorkflowBoundaryFailure> {
  return decided(approvals, wait);
}

export function waitDecided(
  approvals: Pick<StepApprovals, 'unsettled'>,
  wait: WorkflowRunWait,
  runtime?: WorkflowRuntimeContext,
): Promise<boolean> {
  return runWorkflowBoundary(invocationFor(runtime), 'run_resume.wait_decided', decided(approvals, wait));
}

export function wakeParkedRunsEffect(
  registry: WorkflowRegistryService,
  ownerId: string,
  launcher: Pick<ServerLauncher, 'recover'>,
  approvals: Pick<StepApprovals, 'unsettled'>,
  snapshot?: WorkflowRunRecord[],
): Effect.Effect<string[], WorkflowBoundaryFailure> {
  return Effect.gen(function* () {
    const runs = snapshot
      ? snapshot.filter((run) => workflowRunOwner(run) === ownerId)
      : yield* ownedRuns(registry, ownerId);
    const parked = runs.filter((run) => run.stage === 'error' && run.wait && !run.wait.blocked);
    const waiting = yield* attempts(parked, (run) =>
      Effect.gen(function* () {
        const wait = run.wait!;
        if (!(yield* decided(approvals, wait))) return wait.entries.map((entry) => entry.sessionId);
        const refusal = yield* Effect.match(
          tryPort(() =>
            launcher.recover(
              { workspace: run.workspace, runKey: run.runKey },
              { reason: 'recover', expectedRunId: run.runId },
            ),
          ),
          {
            onSuccess: (result) =>
              result.isError
                ? result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
                : undefined,
            onFailure: (error) => {
              const cause = workflowBoundaryCause(error);
              return cause instanceof Error ? cause.message : String(cause);
            },
          },
        ).pipe(Effect.uninterruptible);
        if (refusal !== undefined && !TRANSIENT.test(refusal)) yield* tryPort(() => registry.blockWait(run, refusal));
        return [];
      }),
    );
    return waiting.flat();
  });
}

/** A refused resume stays blocked on this generation until the person intervenes. */
export function wakeParkedRuns(
  registry: WorkflowRegistryService,
  ownerId: string,
  launcher: Pick<ServerLauncher, 'recover'>,
  approvals: Pick<StepApprovals, 'unsettled'>,
  snapshot?: WorkflowRunRecord[],
): Promise<string[]> {
  return runWorkflowBoundary(
    invocationFor(registry.runtime),
    'run_resume.wake_parked',
    wakeParkedRunsEffect(registry, ownerId, launcher, approvals, snapshot),
  );
}

type Withdrawal = Pick<StepApprovals, 'abandon' | 'abandonIds'> | undefined;
function withdraw(
  registry: WorkflowRegistryService,
  record: WorkflowRunRecord,
  approvals: Withdrawal,
  reason?: string,
  options?: { stoppedByUser?: boolean },
): Effect.Effect<'confirmed' | 'unconfirmed', WorkflowBoundaryFailure> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const { wait, runId } = record;
      if (!wait || runId === undefined) return 'confirmed' as const;
      yield* tryPort(() =>
        registry.clearWait({ workspace: record.workspace, runKey: record.runKey, runId }, reason, options),
      );
      const entries = wait.entries;
      // Legacy records without approvalIds must not abandon unrelated approvals in the same session.
      if (
        !approvals?.abandonIds ||
        !entries.length ||
        !entries.every((entry) => Array.isArray(entry.approvalIds) && entry.approvalIds.length > 0)
      )
        return 'unconfirmed' as const;
      const abandonIds = approvals.abandonIds;
      yield* tryPort(() => abandonIds(entries.flatMap((entry) => entry.approvalIds)));
      return 'confirmed' as const;
    }),
  );
}

export function releaseWaitEffect(
  registry: WorkflowRegistryService,
  record: WorkflowRunRecord,
  approvals: Withdrawal,
  reason?: string,
  options?: { stoppedByUser?: boolean },
): Effect.Effect<{ approvalWithdrawal: 'confirmed' | 'unconfirmed' }, WorkflowBoundaryFailure> {
  return Effect.map(withdraw(registry, record, approvals, reason, options), (approvalWithdrawal) => ({
    approvalWithdrawal,
  }));
}

export function releaseWait(
  registry: WorkflowRegistryService,
  record: WorkflowRunRecord,
  approvals: Withdrawal,
  reason?: string,
  options?: { stoppedByUser?: boolean },
): Promise<{ approvalWithdrawal: 'confirmed' | 'unconfirmed' }> {
  return runWorkflowBoundary(
    invocationFor(registry.runtime),
    'run_resume.release_wait',
    releaseWaitEffect(registry, record, approvals, reason, options),
  );
}

export function stopParkedRunsEffect(
  registry: WorkflowRegistryService,
  ownerId: string,
  approvals: Withdrawal,
  reason: string,
): Effect.Effect<void, WorkflowBoundaryFailure> {
  return Effect.gen(function* () {
    for (const run of yield* ownedRuns(registry, ownerId))
      if (run.stage === 'error') yield* withdraw(registry, run, approvals, reason, { stoppedByUser: true });
  });
}

export function stopParkedRuns(
  registry: WorkflowRegistryService,
  ownerId: string,
  approvals: Withdrawal,
  reason: string,
): Promise<void> {
  return runWorkflowBoundary(
    invocationFor(registry.runtime),
    'run_resume.stop_parked',
    stopParkedRunsEffect(registry, ownerId, approvals, reason),
  );
}
