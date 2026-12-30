import { getOrThrow } from '@agimon-ai/po-core/platform';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Cause, Deferred, Effect, Exit, FiberMap, Latch, Scope } from 'effect';

import { WORKFLOW_LAUNCH_ID_ENV } from '../../constants/workflow';
import { WorkflowAuthorizationError } from '../../dataTypes/WorkflowAuthorizationError';
import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import { WORKFLOW_WAITING_TEXT, type WorkflowRunRegistration } from '../RunWorkflowService';
import type { StepTelemetry } from '../stepExecutor/type';
import type { Logger } from '../workflowEngine/type';
import {
  awaitRunAckEffect,
  foldOutcome,
  createWorkflowLaunchExecutor,
  type WorkflowLaunchContext,
  type WorkflowLaunchInput,
} from '../workflowExecution';
import { path } from '../workflowHost/path';
import { runWorkflowBoundary } from '../workflowInvocation';
import type { WorkflowHostRunOptions } from '../workflowOperations/type';
import { PO_SESSION_ENV, withoutAnsi as plain } from '../workflowRuns';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { selectionWarningLines } from '../workflowSelection';
import type { ServerLaunchDependencies, ServerLauncher } from './type';

/** Beside the run's own files, so the run's artifacts list and its deletion both include it. */
export const RUN_LOG_FILENAME = 'engine.log';
/** Exit codes a run ends with when nothing went wrong: finished, or skipped by its triggers. */
const SUCCESS_EXIT_CODES: readonly number[] = [0, 2];
/** Lines kept before a run has a directory to write them to. */
const PENDING_LINE_LIMIT = 500;
/** How long closing a session waits for its in-process runs to stop. */
const STOP_TIMEOUT_MS = 10_000;
const SESSION_CLOSED_REASON = 'The session that runs this workflow closed.';
const RUNNING_STAGE = 'running';

const LAUNCH_REQUESTED_EVENT = 'po_workflow.launch_requested';
const LAUNCH_FAILED_EVENT = 'po_workflow.launch_failed';
const ENGINE_ERROR_EVENT = 'po_workflow.engine_error';
const ENGINE_WARNING_EVENT = 'po_workflow.engine_warning';
const RUN_LOG_FAILED_EVENT = 'po_workflow.run_log_failed';
const RUN_STOP_FAILED_EVENT = 'po_workflow.run_stop_failed';

/**
 * Waits for the closing latch to open, then polls `stop` until it reports done
 * or the recovery settles. Zero polling occurs while the session stays open.
 */
export const watchClosingRecoveryEffect = (
  closingLatch: Latch.Latch,
  settled: Promise<void>,
  stop: () => Promise<boolean>,
  pollMs: number,
): Effect.Effect<void> => {
  const watch = Effect.gen(function* () {
    yield* closingLatch.await;
    for (;;) {
      const done = yield* Effect.promise(stop);
      if (done) return;
      yield* Effect.sleep(pollMs);
    }
  });
  return Effect.raceFirst(
    Effect.promise(() => settled),
    watch,
  );
};

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/** An engine log for one run: its lines as they are written, then in the run directory. */
interface RunLog {
  readonly logger: Logger;
  /** Writes what was held so far into `file`, and every later line after it. */
  attach(file: string): void;
  /** Settles once every line written so far has reached the file. */
  flushed(): Promise<void>;
}

/**
 * The engine's log for one run, where a reader can find it.
 *
 * The engine writes why a step failed as a log line. Without a logger, those
 * lines exist only in the output the run returns at its end, so a run that is
 * still going, or one read later, has nothing to say about its failures. Here
 * every line goes to the run directory's `engine.log`, and errors and warnings
 * also go to telemetry as redacted diagnostics. The text stays in the run log.
 */
function createRunLog(runtime: WorkflowRuntimeContext, telemetry: StepTelemetry | undefined): RunLog {
  const pending: string[] = [];
  let file: string | undefined;
  let writing = Promise.resolve();
  const reportLogFailure = (error: unknown): Promise<void> =>
    telemetry?.recordWarning(RUN_LOG_FAILED_EVENT, error) ?? Promise.resolve();
  const append = (line: string): void => {
    if (file === undefined) {
      pending.push(line);
      if (pending.length > PENDING_LINE_LIMIT) pending.shift();
      return;
    }
    const target = file;
    writing = writing
      .then(async () => getOrThrow(await runtime.fs.appendFile(target, `${line}\n`, runtime.ioContext)))
      .catch(reportLogFailure);
  };
  return {
    logger: {
      runInSpan: telemetry?.runInSpan?.bind(telemetry),
      async event(level, name, options) {
        if (telemetry === undefined) return;
        if (level === 'warn') await telemetry.recordWarning(name, options?.exception, options?.attributes);
        else if (level === 'error' || level === 'fatal')
          await telemetry.recordError(name, options?.exception, options?.attributes);
        else if (level === 'trace' || level === 'debug') await telemetry.recordDebug?.(name, options?.attributes);
        else await telemetry.recordEvent(name, options?.attributes);
      },
      flush: async () => {
        await telemetry?.flush?.();
      },
      debug: (message) => {
        void telemetry?.recordDebug?.('po_workflow.engine_debug', { message: plain(message) });
      },
      info: (message) => append(plain(message)),
      warn: (message) => {
        const line = plain(message);
        append(line);
        void telemetry?.recordWarning(ENGINE_WARNING_EVENT, new Error(line.trim()));
      },
      error: (message) => {
        const line = plain(message);
        append(line);
        void telemetry?.recordError(ENGINE_ERROR_EVENT, new Error(line.trim()), {});
      },
    },
    attach(target) {
      file = target;
      const held = pending.splice(0);
      if (held.length === 0) return;
      writing = writing
        .then(async () =>
          getOrThrow(await runtime.fs.appendFile(target, held.map((line) => `${line}\n`).join(''), runtime.ioContext)),
        )
        .catch(reportLogFailure);
    },
    flushed: () => writing,
  };
}

/** A run this launcher started and has not seen end. */
interface ActiveRun {
  interrupt(): void;
  stopRequested?: boolean;
  target?: { workspace: string; runKey: string };
  registration?: WorkflowRunRegistration;
  settled: Promise<void>;
}

/**
 * Runs workflows inside the Po server for one session.
 *
 * It is the same launch the Pi extension runs, through the same executor:
 * the same Agiflow checks, capacity limit and runner check, and the same
 * answer once the run registers. What the server adds is where the run
 * happens, in this process with the host's step executor, and what it keeps:
 * each run's engine log, launch diagnostics, a notice when a run
 * fails after its launch already answered, and a stop for every run still
 * going when the session closes.
 */
export function createServerLauncher(dependencies: ServerLaunchDependencies): ServerLauncher {
  const { feature, telemetry } = dependencies;
  const invocation = dependencies.runtime.invocation ?? createUnmountedWorkflowInvocation();
  const runLauncherBoundary = <A, E>(operation: string, effect: Effect.Effect<A, E>): Promise<A> =>
    runWorkflowBoundary(invocation, operation, effect);
  const active = new Map<string, ActiveRun>();
  const launcherScope = Scope.makeUnsafe();
  const closingLatch = Latch.makeUnsafe(false);
  let closing = false;
  let scopeClosed = false;
  let watchFibers: FiberMap.FiberMap<string> | undefined;
  const beginClosing = (): void => {
    closing = true;
    closingLatch.openUnsafe();
  };
  const closeScopeIfIdle = async (options?: { readonly propagate?: boolean }): Promise<void> => {
    if (!closing || active.size > 0 || scopeClosed) return;
    scopeClosed = true;
    if (watchFibers === undefined) return;
    try {
      await runLauncherBoundary('recover', Scope.close(launcherScope, Exit.void));
    } catch (error) {
      if (telemetry) {
        await telemetry.recordWarning(RUN_STOP_FAILED_EVENT, error);
        return;
      }
      if (options?.propagate) throw error;
    }
  };
  const ensureWatchFibersEffect: Effect.Effect<FiberMap.FiberMap<string>> = Effect.gen(function* () {
    if (watchFibers !== undefined) return watchFibers;
    const fibers = yield* Scope.provide(FiberMap.make<string>(), launcherScope);
    if (watchFibers !== undefined) return watchFibers;
    watchFibers = fibers;
    return fibers;
  });
  const registrations = new Map<
    string,
    { resolve: (value: WorkflowRunRegistration) => void; reject: (error: Error) => void }
  >();
  const stopRun = async (run: ActiveRun): Promise<boolean> => {
    if (run.stopRequested) return true;
    try {
      const record =
        run.registration ??
        (run.target
          ? await feature.registry.readRunByKey(run.target.workspace, RUNNING_STAGE, run.target.runKey)
          : undefined);
      if (!record || !record.runId) return false;
      if (run.target && 'env' in record && record.env?.[PO_SESSION_ENV] !== dependencies.sessionId) return true;
      const reason = dependencies.closeReason?.();
      if (reason === 'released' || reason === 'host_shutdown') {
        await feature.registry.markResumable({ ...record, runId: record.runId }, reason);
        run.interrupt();
      } else {
        await feature.registry.requestStop(record.workspace, record.runKey, SESSION_CLOSED_REASON, record.runId);
      }
      run.stopRequested = true;
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        (('code' in error && error.code === 'ENOENT') || error.message.startsWith('Workflow run not found: '))
      )
        return true;
      await telemetry?.recordWarning(RUN_STOP_FAILED_EVENT, error);
      return false;
    }
  };

  const enqueue = dependencies.runtime.enqueueRun ?? (<A>(start: () => Promise<A>) => Promise.resolve().then(start));
  const runInProcess = async (
    input: WorkflowLaunchInput,
    host: WorkflowHostRunOptions,
    onRunRegistered?: (registration: WorkflowRunRegistration) => void,
  ): Promise<CallToolResult> => {
    if (
      dependencies.runtime.workflowHost.durable?.registerLaunchAuthority &&
      !input.dryRun &&
      !host.authorizeRegistration
    )
      throw new WorkflowAuthorizationError({
        code: 'WORKFLOW_PINNED_PROFILE_UNAUTHORIZED',
        message: 'A pinned profile workflow requires a verified enabling member.',
      });
    const launchId = input.env?.[WORKFLOW_LAUNCH_ID_ENV];
    if (launchId === undefined)
      throw new WorkflowConfigurationError({
        code: 'WORKFLOW_LAUNCH_ID_MISSING',
        message: 'An in-process launch needs its launch id.',
      });
    const log = createRunLog(dependencies.runtime, telemetry);
    const service = feature.createRunService({ logger: log.logger });
    const run: ActiveRun = { interrupt: () => service.interrupt('SIGTERM'), settled: Promise.resolve() };
    active.set(launchId, run);
    const runner = input.runner;
    const execution = (async (): Promise<CallToolResult> => {
      try {
        const result = await enqueue(() =>
          service.run({
            ...input,
            ...(runner === undefined ? {} : { runner }),
            // After the spread: only host options, never fields of the launch input, decide these.
            helpActive: host.helpActive,
            authorizeRegistration: host.authorizeRegistration,
            onConfigChanged: (registration) => dependencies.onConfigChanged?.(registration, input),
            onRegistered: (registration) => {
              run.registration = registration;
              onRunRegistered?.(registration);
              dependencies.onRegistered?.(registration, input);
              const token = input.env?.PO_WORKFLOW_RECEIPT;
              if (token !== undefined) registrations.get(token)?.resolve(registration);
              if (closing) void stopRun(run);
              log.attach(path.join(registration.runDir, RUN_LOG_FILENAME));
              dependencies.onRunsChanged?.();
            },
          }),
        );
        if (SUCCESS_EXIT_CODES.includes(result.exitCode)) {
          return {
            ...textResult(
              [plain(result.output) || 'Workflow completed.', ...selectionWarningLines(result.selectionWarnings)].join(
                '\n',
              ),
            ),
            ...(result.selectionWarnings?.length
              ? {
                  selectionWarnings: result.selectionWarnings,
                  structuredContent: { selectionWarnings: result.selectionWarnings },
                }
              : {}),
          };
        }
        if (result.waiting) return textResult(`${WORKFLOW_WAITING_TEXT}\n\n${plain(result.output)}`);
        if (run.registration === undefined)
          void telemetry?.recordError(LAUNCH_FAILED_EVENT, undefined, { exit_code: result.exitCode });
        // The engine's output is colored for a terminal; a notice or a tool result is not one.
        return textResult(`Workflow failed (exit code ${String(result.exitCode)}):\n\n${plain(result.output)}`, true);
      } catch (error) {
        if (run.registration === undefined)
          void telemetry?.recordError(LAUNCH_FAILED_EVENT, error, { outcome: 'error' });
        throw error;
      } finally {
        await log.flushed();
        active.delete(launchId);
        const token = input.env?.PO_WORKFLOW_RECEIPT;
        if (token !== undefined && run.registration === undefined)
          registrations.get(token)?.reject(
            new WorkflowExecutionError({
              code: 'WORKFLOW_ENDED_WITHOUT_REGISTRATION',
              message: 'Workflow ended without registration.',
            }),
          );
        dependencies.onRunsChanged?.(run.registration ? 'settled' : undefined);
        void closeScopeIfIdle();
      }
    })();
    run.settled = execution.then(
      () => undefined,
      () => undefined,
    );
    return execution;
  };

  // One executor per launch, so host-only options reach the run without riding in its input.
  const executorFor = (host: WorkflowHostRunOptions = {}) => {
    let lastRegistration: WorkflowRunRegistration | undefined;
    let lastWorkspace: string | undefined;
    return createWorkflowLaunchExecutor<WorkflowLaunchContext>({
      runtime: dependencies.runtime,
      environment: dependencies.environment,
      activeRunCount: async () => active.size,
      ...(dependencies.rejectRunner === undefined ? {} : { rejectRunner: dependencies.rejectRunner }),
      runTool: {
        execute: (input) => {
          lastWorkspace = input.workspace;
          return runInProcess(input, host, (registration) => {
            lastRegistration = registration;
          });
        },
      },
      // Every run is tracked in `active` by runInProcess itself.
      trackPendingRun: (pending) => pending,
      findLaunchedRun: async ({ launchId }): Promise<WorkflowRunRecord | undefined> => {
        const registration = active.get(launchId)?.registration;
        if (registration === undefined) return undefined;
        return feature.registry.readRunByKey(registration.workspace, RUNNING_STAGE, registration.runKey);
      },
      onLateFailure: (error) => {
        const detail = error instanceof Error ? error.message : String(error);
        void dependencies.notify(`Workflow launch failed after it was reported started.\n${detail}`, 'warning');
      },
      onLaunch: () => {
        const workspace = lastRegistration?.workspace ?? lastWorkspace;
        void telemetry?.recordEvent(LAUNCH_REQUESTED_EVENT, {
          outcome: 'requested',
          ...(lastRegistration?.runId ? { 'workflow.run.id': lastRegistration.runId } : {}),
          ...(lastRegistration?.runKey ? { 'workflow.run.key': lastRegistration.runKey } : {}),
          ...(workspace ? { 'workflow.workspace': workspace } : {}),
        });
        dependencies.onRunsChanged?.();
      },
      ...(dependencies.launchAckPollMs === undefined ? {} : { launchAckPollMs: dependencies.launchAckPollMs }),
      ...(dependencies.launchAckTimeoutMs === undefined ? {} : { launchAckTimeoutMs: dependencies.launchAckTimeoutMs }),
    });
  };
  const context: WorkflowLaunchContext = { sessionManager: { getSessionId: () => dependencies.sessionId } };

  return {
    launch: (input, host) =>
      closing
        ? Promise.resolve(textResult('The workflow session is closing.', true))
        : executorFor(host).execute(input, context),
    async launchRegistered(input, host) {
      if (closing)
        throw new WorkflowLifecycleError({
          code: 'WORKFLOW_SESSION_CLOSING',
          message: 'The workflow session is closing.',
        });
      const token = crypto.randomUUID();
      const registered = Deferred.makeUnsafe<WorkflowRunRegistration, unknown>();
      registrations.set(token, {
        resolve: (value) => {
          Deferred.doneUnsafe(registered, Exit.succeed(value));
        },
        reject: (error) => {
          Deferred.doneUnsafe(registered, Exit.fail(error));
        },
      });
      void executorFor(host)
        .execute({ ...input, env: { ...input.env, PO_WORKFLOW_RECEIPT: token } }, context)
        .then(
          (result) => {
            if (result.isError)
              registrations.get(token)?.reject(
                new WorkflowExecutionError({
                  code: 'WORKFLOW_LAUNCH_FAILED',
                  message: JSON.stringify(result.content),
                }),
              );
          },
          (error: unknown) =>
            registrations.get(token)?.reject(
              error instanceof Error
                ? error
                : new WorkflowExecutionError({
                    code: 'WORKFLOW_LAUNCH_FAILED',
                    message: String(error),
                    cause: error,
                  }),
            ),
        );
      try {
        return await runWorkflowBoundary(invocation, 'launch_registered', Deferred.await(registered));
      } finally {
        registrations.delete(token);
      }
    },
    async recover(target, { helpActive, byOwner, restartFrom, ...options }) {
      if (closing) return textResult('The workflow session is closing.', true);
      if (dependencies.runtime.workflowHost.durable?.registerLaunchAuthority && !options.dryRun)
        return textResult('Pinned profile workflow recovery is unavailable.', true);
      const run: ActiveRun = { interrupt: () => undefined, target, settled: Promise.resolve() };
      const tool = dependencies.createRecoverTool({
        admission: options.admission,
        reason: options.reason,
        expectedRunId: options.expectedRunId,
        // Trusted hooks only: the recover tool's input is shared with MCP and CLI callers.
        helpActive,
        byOwner,
        restartFrom,
        ownerSessionId: () => dependencies.sessionId,
        onRunner: (runner) => {
          run.interrupt = () => runner.interrupt('SIGTERM');
        },
        // Without these a replayed in-process run has no registered config, so its first step is refused.
        onRegistered: (registration, replay) => {
          run.registration = registration;
          if (closing) void stopRun(run);
          dependencies.onRegistered?.(registration, replay);
        },
        onConfigChanged: (registration, replay) => dependencies.onConfigChanged?.(registration, replay),
      });
      // ponytail: recovery has no logger option in workflow-mcp; output reaches the result or late notice.
      if (options.dryRun) return tool.execute({ ...target, ...options });
      const key = `recover:${crypto.randomUUID()}`;
      active.set(key, run);
      const execution = enqueue(() => tool.execute({ ...target, ...options })).finally(() => {
        active.delete(key);
        dependencies.onRunsChanged?.(run.registration ? 'settled' : undefined);
        void closeScopeIfIdle();
      });
      run.settled = execution.then(
        () => undefined,
        () => undefined,
      );
      const find = async () => {
        const record = await feature.registry.readRunByKey(target.workspace, RUNNING_STAGE, target.runKey);
        return record?.env?.[PO_SESSION_ENV] === dependencies.sessionId ? record : undefined;
      };
      // Registration can land after the acknowledgement timeout. The closing latch
      // wakes the scoped watch fiber so late registrations are stopped promptly.
      const pollMs = dependencies.launchAckPollMs ?? 500;
      const settled = foldOutcome(execution);
      const startWatchEffect = ensureWatchFibersEffect.pipe(
        Effect.flatMap((fibers) =>
          FiberMap.run(
            fibers,
            key,
            watchClosingRecoveryEffect(closingLatch, run.settled, () => stopRun(run), pollMs).pipe(
              Effect.catchCause((cause) => {
                if (!closing && !Cause.hasInterruptsOnly(cause)) {
                  return Effect.promise(
                    () => telemetry?.recordWarning(RUN_STOP_FAILED_EVENT, Cause.squash(cause)) ?? Promise.resolve(),
                  );
                }
                return Effect.void;
              }),
            ),
            { onlyIfMissing: true },
          ),
        ),
        Effect.catchCause((cause) => {
          if (!closing && !Cause.hasInterruptsOnly(cause)) {
            return Effect.promise(
              () => telemetry?.recordWarning(RUN_STOP_FAILED_EVENT, Cause.squash(cause)) ?? Promise.resolve(),
            );
          }
          return Effect.void;
        }),
      );
      const ack = await runLauncherBoundary(
        'recover',
        startWatchEffect.pipe(
          Effect.andThen(
            awaitRunAckEffect(settled, find, dependencies.launchAckPollMs, dependencies.launchAckTimeoutMs),
          ),
        ),
      );
      if (ack.kind === 'settled') {
        if (ack.outcome.kind === 'error')
          throw ack.outcome.error instanceof Error
            ? ack.outcome.error
            : new WorkflowExecutionError({
                code: 'WORKFLOW_RECOVERY_FAILED',
                message: String(ack.outcome.error),
                cause: ack.outcome.error,
              });
        return ack.outcome.result;
      }
      if (ack.kind === 'record') {
        dependencies.onRunsChanged?.();
      }
      void settled.then((outcome) => {
        if (outcome.kind === 'error' || outcome.result.isError) {
          const detail = outcome.kind === 'error' ? String(outcome.error) : JSON.stringify(outcome.result.content);
          void dependencies.notify(`Workflow recovery failed after acknowledgement.\n${detail}`, 'warning');
        }
      });
      if (ack.kind !== 'record')
        return textResult('Recovery requested, not running yet; nothing was cancelled; do not recover it again.');
      const { displayName, selectionWarnings } = ack.record;
      return {
        ...textResult(
          [
            `Recovery started for ${displayName} in workspace ${target.workspace}. Run key: ${target.runKey}. Started is not succeeded; check workflow_run status before reporting.`,
            ...selectionWarningLines(selectionWarnings),
          ].join('\n'),
        ),
        ...(selectionWarnings?.length ? { selectionWarnings } : {}),
      };
    },
    activeRunCount: () => active.size,
    holds: ({ runKey, workspace }) =>
      [...active.values()].some((run) => {
        const held = run.registration ?? run.target;
        return held?.runKey === runKey && held.workspace === workspace;
      }),
    async dispose() {
      beginClosing();
      const closingError = new WorkflowLifecycleError({
        code: 'WORKFLOW_SESSION_CLOSING',
        message: 'The workflow session is closing.',
      });
      for (const pending of registrations.values()) pending.reject(closingError);
      registrations.clear();
      const runs = [...active.values()];
      if (runs.length === 0) {
        await closeScopeIfIdle({ propagate: true });
        return;
      }
      await Promise.all(runs.map(stopRun));
      await runLauncherBoundary(
        'recover',
        Effect.promise(() => Promise.all(runs.map((run) => run.settled)).then(() => undefined)).pipe(
          Effect.timeoutOrElse({
            duration: dependencies.stopTimeoutMs ?? STOP_TIMEOUT_MS,
            orElse: () => Effect.void,
          }),
        ),
      );
      await closeScopeIfIdle({ propagate: true });
    },
  };
}
