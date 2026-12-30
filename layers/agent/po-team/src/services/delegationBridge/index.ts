import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
/**
 * Serves `po-task` through Team's session-bound delegation service: turn a
 * request into a spawned run, report its progress, and settle it exactly once.
 *
 * WHY THIS IS NOT IN `pi.ts`:
 * It used to be, inline, and it was the single largest reason that file failed
 * `thin-pi-adapter`: roughly 250 lines of orchestration, state and protocol
 * handling sitting in what should be a lifecycle shim. None of it is Pi
 * lifecycle - it is a request/response state machine that happens to be started
 * from one. Here it is testable without activating an extension.
 *
 * SETTLING EXACTLY ONCE IS THE WHOLE CONTRACT:
 * A delegation can be finished by four racing paths - the run completing, the
 * wait timing out, an explicit cancel, and a session teardown. `finish()` is
 * the only writer, guarded by the request's own `settled` flag, so whichever
 * arrives first wins and the rest are no-ops. `results` then keeps a
 * bounded memory of what already finished, because a late duplicate request
 * for an id that has already settled must not start a second run.
 *
 * AVOID:
 * - Publishing a terminal event from anywhere but `finish()`
 * - Letting the result window grow without bound; it is a dedupe window, not a
 *   ledger
 */
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { isReloading } from '@agimon-ai/po-core/sessionProtocol';
import {
  DelegationCancelSchema,
  PO_DELEGATION_ACCEPTED_EVENT,
  PO_DELEGATION_CANCELLED_EVENT,
  PO_DELEGATION_FINISHED_EVENT,
  PO_DELEGATION_STARTED_EVENT,
  PO_DELEGATION_UPDATED_EVENT,
  PO_DELEGATION_REQUESTED_EVENT,
  type PoDelegationService,
  type DelegationRequest,
  DelegationRequestSchema,
  type DelegationResult,
} from '@agimon-ai/po-session/delegation';
import { Cause, type Context, Deferred, Effect, Exit, Result } from 'effect';
import { Check } from 'typebox/value';

import { PoTeamOperationError } from '../../dataTypes/teamErrors';
import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
import type { AsyncJobTrackerContract, TrackedAsyncJobsContract } from '../asyncJobTracker';
import type { ExtensionConfig } from '../config';
import type { ManagementActionsContract } from '../managementActions';
import type { AvailableModelInfo, ParentModel } from '../modelFallback';
import type { PollSchedulerContract } from '../pollScheduler';
import { DEADLINE_SENDER, DEADLINE_TRANSCRIPT_ENTRIES, deadlineWarning, timedOutResult } from '../runDeadline';
import type { SessionScope } from '../sessionPaths';
import { forkRequestFields, type ParentForkCapture, type SpawnPlannerContract } from '../spawnPlan';
import type { SubagentWaiterContract } from '../subagentWait';

const DEFAULT_DELEGATION_TIMEOUT_MS = 20 * 60 * 1000;
const DELEGATION_PROGRESS_INTERVAL_MS = 250;
const SETTLED_DELEGATION_WINDOW = 256;

/**
 * Terminal states, named because they are an external contract with
 * `po-task`'s `DelegationManager`, which branches on the exact strings.
 */
const STATUS_COMPLETED = 'completed';
const STATUS_CANCELLED = 'cancelled';
const STATUS_FAILED = 'failed';
const STATUS_TIMED_OUT = 'timed_out';
const FAILED_RUN_ID_PREFIX = 'failed:';
const CANCELLED_RUN_ID_PREFIX = 'cancelled:';

interface ActiveDelegation {
  requestId: string;
  controller: AbortController;
  runId?: string;
  model?: string;
  /** Wall-clock start captured after the child has been acknowledged. */
  runtimeStartedAt?: number;
  cancel: Deferred.Deferred<void>;
  cancelReason?: string;
  settled: boolean;
}

/** What the bridge needs from the session it is bound to, read fresh per call. */
export interface DelegationSessionContext {
  sessionId: string;
  sessionScope: SessionScope;
  /** Read per spawn: the host refreshes provider availability, so a new sign-in counts. */
  availableModels(): Promise<AvailableModelInfo[]>;
  parentModel?: ParentModel;
  parentSelection?: PoHeadlessSelection;
  repoRoot?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  reportWarning?: (message: string) => void | Promise<void>;
  /**
   * Read fresh per delegation request. Never cached: Pi does not persist a
   * transcript until the session's first assistant message, so a value captured
   * when the session binds is empty for a new session and stale after a resume.
   */
  captureForkSource?: () => Promise<ParentForkCapture> | ParentForkCapture;
}

export interface DelegationBridgeDeps {
  warn?: (message: string) => void;
  invocation: Context.Service.Shape<typeof PoInvocation>;
  planner: SpawnPlannerContract;
  management: ManagementActionsContract;
  waiter: SubagentWaiterContract;
  scheduler: PollSchedulerContract;
  tracker: AsyncJobTrackerContract;
  loadConfig: () => ExtensionConfig;
  /** The newest transcript entries of a run, so a timed-out delegation still returns its work so far. */
  readTranscript?: (sessionId: string, runId: string, limit: number) => Promise<readonly unknown[] | undefined>;
  /** Whether this host can resume a finished run, so a timeout hint never offers a continuation it cannot run. */
  canResume?: () => boolean;
}

/** Where delegation lifecycle events are emitted: the session's plugin scope. */
export type DelegationEventScope = Pick<PoServerScopeService, 'emit'>;

export interface DelegationBridge {
  activeRequestIds(): string[];
  subscribeWork(listener: () => void): () => void;
  /** Create the generation-bound service published for one Team session. */
  createService(ctx: DelegationEventScope, session: DelegationSessionContext): PoDelegationService;
  /** Reserve the request during native restore, then reconcile or watch without dispatching. */
  restore(
    ctx: DelegationEventScope,
    session: Pick<DelegationSessionContext, 'sessionId' | 'sessionScope'>,
    requestId: string,
    runId: string,
    adopt: () => Promise<unknown>,
  ): Promise<void>;
  /** Abandon every in-flight delegation without notifying, for a session teardown. */
  abandonAll(): void;
}

export function createDelegationBridge(deps: DelegationBridgeDeps): DelegationBridge {
  const warn = (message: string) => {
    try {
      deps.warn?.(message);
    } catch {
      // Do not call the failing sink recursively or delay cancellation.
      void deps.invocation.runExit(Effect.logWarning('Delegation warning callback failed.'));
    }
  };
  const active = new Map<string, ActiveDelegation>();
  const results = new Map<string, DelegationResult>();
  const listeners = new Set<() => void>();
  const workChanged = () => {
    for (const listener of listeners) listener();
  };
  let closed = false;

  /** The one writer of a terminal outcome. See the module header. */
  const finish = (entry: ActiveDelegation, result: DelegationResult, ctx: DelegationEventScope): void => {
    if (entry.settled) return;
    entry.settled = true;

    if (entry.model) result.model = entry.model;
    results.set(entry.requestId, Object.freeze(result));
    if (results.size > SETTLED_DELEGATION_WINDOW) results.delete(results.keys().next().value!);
    // Hold through handoff. Task owns pending delivery, not the bounded replay cache.
    try {
      ctx.emit(PO_DELEGATION_FINISHED_EVENT, result);
    } finally {
      active.delete(entry.requestId);
      workChanged();
    }
  };

  const isInterruptedOrReloading = (cause: Cause.Cause<unknown>): boolean => {
    if (Cause.hasInterruptsOnly(cause)) return true;
    const error = Cause.squash(cause);
    return isReloading(error);
  };

  const stopFailure = 'Delegation stop failed: cancellation unconfirmed.';
  // The terminal line is the only trace of a failed stop on some paths, so name the delegation it concerns.
  const warnStopFailure = (requestId: string, runId: string, sessionId: string) =>
    warn(
      `Delegation stop failed: cancellation unconfirmed (request ${requestId}, run ${runId}, session ${sessionId}).`,
    );
  // Leave room for Task to reconcile before its ten-second watchdog.
  const bounded = async <A>(operation: () => Promise<A>) => {
    const exit = await deps.invocation.runExit(
      Effect.tryPromise({ try: operation, catch: (cause) => new PoTeamOperationError({ cause }) }).pipe(
        Effect.timeout(3000),
      ),
    );
    return Exit.isSuccess(exit) ? exit.value : undefined;
  };

  const reserve = (requestId: string): ActiveDelegation => {
    const entry = { requestId, controller: new AbortController(), cancel: Deferred.makeUnsafe<void>(), settled: false };
    active.set(requestId, entry);
    workChanged();
    return entry;
  };

  const finishStatus = (
    entry: ActiveDelegation,
    ctx: DelegationEventScope,
    runId: string,
    status: ReturnType<ManagementActionsContract['status']>['status'],
    durationMs: number,
    silent: boolean,
  ) => {
    const success = status?.state === 'complete' || status?.state === STATUS_COMPLETED;
    finish(
      entry,
      {
        requestId: entry.requestId,
        runId,
        status: success
          ? STATUS_COMPLETED
          : entry.cancelReason && status?.state === 'stopped'
            ? STATUS_CANCELLED
            : STATUS_FAILED,
        ...(status?.summary ? { output: status.summary } : {}),
        ...(status?.error ? { error: status.error } : {}),
        ...(status?.sessionFile ? { sessionFile: status.sessionFile } : {}),
        durationMs: status?.endedAt && status.startedAt ? Math.max(0, status.endedAt - status.startedAt) : durationMs,
        ...(typeof status?.tokens === 'number' && Number.isInteger(status.tokens) && status.tokens >= 0
          ? { tokens: status.tokens }
          : {}),
        // Team's own completion notice already woke the main agent with this result.
        ...(success && !silent ? { announced: true } : {}),
      },
      ctx,
    );
  };

  const monitor = async (
    entry: ActiveDelegation,
    request: Pick<DelegationRequest, 'timeoutMs' | 'internal' | 'teamTask'>,
    ctx: DelegationEventScope,
    jobs: TrackedAsyncJobsContract,
    sessionId: string,
    sessionScope: SessionScope,
  ): Promise<void> => {
    const runId = entry.runId;
    if (!runId) return;

    const timeoutMs = request.timeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS;
    const warning = deadlineWarning(timeoutMs);
    const warningAt = (entry.runtimeStartedAt ?? Date.now()) + timeoutMs - warning.leadMs;
    let timeoutWarningSent = false;
    let lastProgress = '';
    const registerProgress = () =>
      deps.scheduler.register({
        id: `delegation:${entry.requestId}`,
        intervalMs: DELEGATION_PROGRESS_INTERVAL_MS,
        run: () => {
          const job = jobs.get(runId);
          if (!job) return false;
          let worked = false;
          if (!timeoutWarningSent && Date.now() >= warningAt) {
            timeoutWarningSent = true;
            // A run that ended before its notice needs none; the deadline still settles the delegation.
            void deps.management.steer(runId, { text: warning.text, sender: DEADLINE_SENDER }).catch((error) => {
              if (error instanceof PoTeamExpectedError && error.code === 'run_not_found') return;
              warn('Delegation deadline warning could not be delivered.');
            });
            worked = true;
          }
          const progressKey = [job.status, job.updatedAt, job.error, job.tokens, job.currentTool, job.toolCount]
            .map((value) => String(value))
            .join(':');
          if (progressKey === lastProgress) return worked;
          lastProgress = progressKey;
          ctx.emit(PO_DELEGATION_UPDATED_EVENT, {
            requestId: entry.requestId,
            runId,
            ...(job.status !== undefined ? { status: job.status } : {}),
            ...(entry.runtimeStartedAt !== undefined
              ? { durationMs: Math.max(0, Date.now() - entry.runtimeStartedAt) }
              : {}),
            ...(job.tokens !== undefined ? { tokens: job.tokens } : {}),
            ...(job.currentTool !== undefined ? { currentTool: job.currentTool } : {}),
            ...(job.toolCount !== undefined ? { toolCount: job.toolCount } : {}),
          });
          return true;
        },
      });
    const waitExit = await deps.invocation.runExit(
      Effect.scoped(
        Effect.gen(function* () {
          if (entry.cancelReason) return undefined;
          yield* Effect.acquireRelease(Effect.sync(registerProgress), (dispose) => Effect.sync(dispose));
          deps.scheduler.wake();
          return yield* Effect.raceFirst(
            Deferred.await(entry.cancel).pipe(Effect.as(undefined)),
            Effect.tryPromise({
              try: (signal) =>
                deps.waiter.wait({
                  target: { id: runId },
                  sessionId,
                  sessionScope,
                  waitFor: 'completion',
                  timeoutMs,
                  signal,
                }),
              catch: (cause) => new PoTeamOperationError({ cause }),
            }),
          );
        }),
      ),
      { signal: entry.controller.signal },
    );
    if (entry.settled || (Exit.isFailure(waitExit) && isInterruptedOrReloading(waitExit.cause))) return;
    if (Exit.isFailure(waitExit)) throw new Error('Delegation wait failed.');
    const wait = waitExit.value;
    const durationMs = wait?.elapsedMs ?? Math.max(0, Date.now() - (entry.runtimeStartedAt ?? Date.now()));
    const readStatus = () => {
      try {
        return deps.management.status(runId).status;
      } catch {
        return undefined;
      }
    };
    let status = readStatus();
    const finished = () =>
      status?.state === 'complete' || status?.state === STATUS_COMPLETED || status?.state === STATUS_FAILED;
    const timeout = wait?.reason === 'timeout';
    if (!finished() && (timeout || entry.cancelReason)) {
      const stopped =
        status?.state === 'stopped' ||
        (await bounded(async () => {
          await deps.management.stop(runId, entry.cancelReason ?? 'Delegation timed out.');
          return true;
        }));
      if (entry.settled) return;
      status = readStatus();
      if (!finished() && !stopped && status?.state !== 'stopped') {
        warnStopFailure(entry.requestId, runId, sessionId);
        finish(
          entry,
          { requestId: entry.requestId, runId, status: STATUS_FAILED, error: stopFailure, durationMs },
          ctx,
        );
        return;
      }
      if (!finished() && !timeout) {
        finish(entry, { requestId: entry.requestId, runId, status: STATUS_CANCELLED, durationMs }, ctx);
        return;
      }
    }
    if (!finished() && timeout) {
      const read = deps.readTranscript;
      const entries = read ? await bounded(() => read(sessionId, runId, DEADLINE_TRANSCRIPT_ENTRIES)) : undefined;
      if (entry.settled) return;
      const timedOut = timedOutResult(runId, timeoutMs, entries, {
        mode: 'background',
        canResume: deps.canResume?.() ?? false,
      });
      finish(
        entry,
        {
          requestId: entry.requestId,
          runId,
          status: STATUS_TIMED_OUT,
          error: timedOut.error,
          ...(timedOut.output ? { output: timedOut.output } : {}),
          durationMs,
        },
        ctx,
      );
      return;
    }
    finishStatus(entry, ctx, runId, status, durationMs, Boolean(request.internal || request.teamTask));
  };

  // The planner has no abort protocol. Once dispatched, keep its acknowledgement so a late
  // child can still be stopped by the existing cancel/orphan path. Never re-dispatch on interrupt.
  const spawnOnce = async (spawn: () => ReturnType<SpawnPlannerContract['spawn']>) => {
    let pending: ReturnType<typeof spawn> | undefined;
    let operationCause: Cause.Cause<{ _tag: 'DelegationSpawnRejected' }> | undefined;
    const exit = await deps.invocation.runExit(
      Effect.tryPromise({
        try: () => (pending = spawn()),
        catch: () => ({ _tag: 'DelegationSpawnRejected' as const }),
      }).pipe(
        Effect.asVoid,
        Effect.exit,
        // The span finishes with void, not an Exit carrying operation data or a defect.
        Effect.map((result) => {
          if (Exit.isFailure(result)) operationCause = result.cause;
        }),
        Effect.withSpan('po_team.delegation.spawn', undefined, { captureStackTrace: false }),
      ),
    );
    // Telemetry cannot replace an already dispatched operation's acknowledgement.
    if (Exit.isFailure(exit) && pending) return pending;
    const cause = Exit.isFailure(exit) ? exit.cause : operationCause;
    if (pending && (cause === undefined || isInterruptedOrReloading(cause) || Result.isSuccess(Cause.findError(cause))))
      return pending;
    if (cause === undefined || isInterruptedOrReloading(cause))
      throw new Error('Delegation session is no longer available.');
    const defect = Cause.squash(cause);
    throw defect instanceof Error ? defect : new Error('Delegation spawn failed unexpectedly.');
  };

  const onRequested = async (
    request: DelegationRequest,
    ctx: DelegationEventScope,
    session: DelegationSessionContext,
  ): Promise<void> => {
    if (closed || active.has(request.requestId) || results.has(request.requestId)) return;
    const entry = reserve(request.requestId);
    ctx.emit(PO_DELEGATION_ACCEPTED_EVENT, { requestId: request.requestId });

    const spawn = async () => {
      const forkSource = await session.captureForkSource?.();
      const availableModels = await session.availableModels();
      if (entry.cancelReason || entry.settled) return { outcomes: [] };
      return deps.planner.spawn(
        {
          single: {
            agent: request.agent,
            ...(request.inlineAgent ? { inlineAgent: request.inlineAgent } : {}),
            task: request.prompt,
            model: request.model,
            strictModel: request.strictModel,
            ...(request.context ? { context: request.context } : {}),
            ...(request.teamTask ? { teamTask: { ...request.teamTask, requestId: request.requestId } } : {}),
          },
          cwd: request.cwd,
          agentScope: 'both',
          sessionScope: session.sessionScope,
          parentSessionId: session.sessionId,
          parentSelection: session.parentSelection,
          environment: session.environment,
          ...forkRequestFields(forkSource),
          availableModels,
          ...(session.parentModel ? { parentModel: session.parentModel } : {}),
          ...(request.internal || request.teamTask ? { silent: true } : {}),
          ...(request.purpose ? { purpose: request.purpose } : {}),
        },
        deps.loadConfig(),
      );
    };
    try {
      const result = await spawnOnce(spawn);
      const outcome = result.outcomes[0];
      if (!outcome?.runId) {
        if (entry.cancelReason) {
          finish(
            entry,
            {
              requestId: entry.requestId,
              runId: CANCELLED_RUN_ID_PREFIX + String(request.taskId),
              status: STATUS_CANCELLED,
            },
            ctx,
          );
          return;
        }
        finish(
          entry,
          {
            requestId: request.requestId,
            runId: `${FAILED_RUN_ID_PREFIX}${String(request.taskId)}`,
            status: STATUS_FAILED,
            error: outcome?.error ?? 'Delegation did not start.',
          },
          ctx,
        );
        return;
      }

      entry.runId = outcome.runId;
      entry.model = outcome.model;
      const jobs = deps.tracker.forSession(session.sessionId, session.sessionScope);
      jobs.track(
        outcome.runId,
        outcome.identity
          ? {
              identity: outcome.identity,
              inline: outcome.inline ?? false,
              ...(request.purpose ? { purpose: request.purpose } : {}),
            }
          : undefined,
      );
      // The mounted runtime may already have retired. Do not lose a late child.
      if (entry.settled || entry.cancelReason) {
        const reason = 'Delegation was cancelled before launch completed.';
        if (entry.settled) {
          const lateRunId = outcome.runId;
          void deps.management
            .stop(lateRunId, reason)
            .catch(() => warnStopFailure(request.requestId, lateRunId, session.sessionId));
          return;
        }
        entry.cancelReason = reason;
        await monitor(entry, request, ctx, jobs, session.sessionId, session.sessionScope);
        return;
      }
      entry.runtimeStartedAt = Date.now();
      ctx.emit(PO_DELEGATION_STARTED_EVENT, {
        requestId: request.requestId,
        runId: outcome.runId,
        ...(outcome.identity ? { identity: outcome.identity } : {}),
      });
      // A stalled warning must not block cancellation or progress registration.
      if (outcome.warning && session.reportWarning) {
        const warning = outcome.warning;
        void bounded(async () => {
          await session.reportWarning?.(warning);
          return true;
        }).then((delivered) => {
          if (!delivered && !closed) warn('Delegation warning could not be delivered.');
        });
      }
      await monitor(entry, request, ctx, jobs, session.sessionId, session.sessionScope);
    } catch (error) {
      finish(
        entry,
        {
          requestId: request.requestId,
          runId: entry.runId ?? `${FAILED_RUN_ID_PREFIX}${String(request.taskId)}`,
          status: STATUS_FAILED,
          error: error instanceof Error ? error.message : String(error),
        },
        ctx,
      );
    }
  };

  return {
    activeRequestIds: () => [...active.keys()],
    subscribeWork(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async restore(ctx, session, requestId, runId, adopt) {
      if (closed || active.has(requestId) || results.has(requestId)) return;
      const entry = reserve(requestId);
      entry.runId = runId;
      try {
        await adopt();
        if (entry.settled) return;
        // Subscribing to a restored native handle can synchronously replay its final event.
        const status = deps.management.status(runId).status;
        if (status && ['complete', 'completed', 'failed', 'stopped'].includes(status.state)) {
          finishStatus(entry, ctx, runId, status, 0, true);
          return;
        }
        entry.runtimeStartedAt = status?.startedAt ?? Date.now();
        const jobs = deps.tracker.forSession(session.sessionId, session.sessionScope);
        void monitor(entry, { internal: true }, ctx, jobs, session.sessionId, session.sessionScope).catch(() => {
          finish(entry, { requestId, runId, status: STATUS_FAILED, error: 'Restored delegation wait failed.' }, ctx);
        });
      } catch (error) {
        finish(
          entry,
          { requestId, runId, status: STATUS_FAILED, error: 'Delegation restore failed; child state unconfirmed.' },
          ctx,
        );
        throw error;
      }
    },

    createService(ctx, session) {
      const service: PoDelegationService = {
        sessionId: session.sessionId,
        generation: `po-delegation:${crypto.randomUUID()}`,
        async request(request) {
          if (!Check(DelegationRequestSchema, request)) throw new TypeError('Invalid delegation request.');
          ctx.emit(PO_DELEGATION_REQUESTED_EVENT, request);
          if (request.runMode !== 'detached') return onRequested(request, ctx, session);
          // Admit the whole detached run while the sender is live. The assignment tool can
          // return before spawn acknowledges, so its request lease cannot own the monitor.
          const exit = await deps.invocation.runExit(
            Effect.promise(() => onRequested(request, ctx, session)),
            {
              detached: true,
            },
          );
          if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        },
        lookup: (requestId) => results.get(requestId),
        cancel(request) {
          if (!Check(DelegationCancelSchema, request)) throw new TypeError('Invalid delegation cancel request.');
          ctx.emit(PO_DELEGATION_CANCELLED_EVENT, request);
          const result = results.get(request.requestId);
          if (result) return { status: 'settled', result };
          const entry = active.get(request.requestId);
          if (!entry) return { status: 'unknown' };
          entry.cancelReason ??= request.reason ?? 'Delegation cancelled by requester.';
          Deferred.doneUnsafe(entry.cancel, Effect.void);
          return { status: 'accepted' };
        },
      };
      return Object.freeze(service);
    },

    /**
     * Teardown, not cancellation: the requester is going away with us, so there
     * is nobody left to notify. Marked settled first so an in-flight `monitor`
     * that wakes during shutdown finds the entry closed and stays quiet.
     */
    abandonAll() {
      closed = true;
      for (const entry of active.values()) {
        entry.settled = true;
        entry.controller.abort();
      }
      active.clear();
      results.clear();
      workChanged();
    },
  };
}
