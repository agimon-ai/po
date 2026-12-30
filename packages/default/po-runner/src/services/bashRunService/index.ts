import type { PoHostExecutionBudget, PoHostExecutionPermit } from '@agimon-ai/po-core/packageApi';
import type { PoShellEnvironmentBinding, PoShellVariables } from '@agimon-ai/po-core/shell';
import { Deferred, Effect, Exit, Fiber, FiberMap, Scope } from 'effect';
import { Base64Url } from 'effect/encoding';

import {
  COMPLETED,
  FAILED,
  LAUNCHER_ERROR,
  OUTPUT_UPDATE_POLL_MS,
  RUNNER_ID_RANDOM_BYTES,
  SIGNALED,
  TERMINAL_UNAVAILABLE,
} from '../../constants/bashRunService';
import { LIVENESS_POLL_MS } from '../../constants/launcher';
import { RunExitError } from '../../dataTypes/runExitError';
import { runnerErrorFailure } from '../../models/runnerBoundaryFailure';
import type {
  BashRunRequest,
  BashRunResult,
  CompletedRun,
  IBashRunService,
  PromotedRun,
} from '../../types/bashRunService';
import type { IClock } from '../../types/clock';
import type { ILauncher, RunHandle } from '../../types/launcher';
import type { IRmuxBackend } from '../../types/rmuxBackend';
import { type IRtkProcessor, RTK_FAILED_WARNING } from '../../types/rtkProcessor';
import type { CompleteRunnerInput, IRunnerRegistry, RunnerTerminationIntent } from '../../types/runnerRegistry';
import type { ExitResult } from '../../types/spawner';
import { assertEnvironmentBinding, readShellBinding, resolveShellSnapshot } from '../environmentBinding';
import { getBackgroundThresholdMs } from '../runnerConfig';
import type { RunnerEffects } from '../runnerEffects';
import type { IRunnerNamer } from '../runnerNamer/type';
import { matchCommandBuckets } from './resources';

/** The command outlived the background threshold and should be promoted. */
const TIMED_OUT = Symbol('threshold-reached');
/** The command outlived the caller's explicit timeout and should be stopped. */
const DEADLINE = Symbol('deadline-reached');
/** The caller cancelled the command and its owned runner should be stopped. */
const ABORTED = Symbol('aborted');

function runnerId(): string {
  const timestamp = Date.now().toString(36);
  const random = Base64Url.encode(crypto.getRandomValues(new Uint8Array(RUNNER_ID_RANDOM_BYTES)));
  return `${timestamp}-${random}`;
}

function completedOutcome(outcome: ExitResult): CompleteRunnerInput {
  return {
    reason: outcome.reason ?? (outcome.signal ? SIGNALED : outcome.code === 0 ? COMPLETED : FAILED),
    code: outcome.code,
    signal: outcome.signal,
    ...(outcome.terminationReason ? { terminationReason: outcome.terminationReason } : {}),
    ...(outcome.stopReason ? { stopReason: outcome.stopReason } : {}),
  };
}

export class BashRunService implements IBashRunService {
  private readonly monitorScope;
  private readonly observe;

  async dispose(): Promise<void> {
    await this.effects.run(Scope.close(this.monitorScope, Exit.void));
  }

  constructor(
    private readonly effects: RunnerEffects,
    private readonly launcher: ILauncher,
    private readonly rmuxBackend: IRmuxBackend,
    private readonly namer: IRunnerNamer,
    private readonly registry: IRunnerRegistry,
    private readonly clock: IClock,
    private readonly rtkProcessor: IRtkProcessor,
    private readonly cwd?: string,
    private readonly env: Readonly<Record<string, string | undefined>> = {},
    private readonly executionBudget?: PoHostExecutionBudget,
    private readonly variables?: () => PoShellVariables | undefined,
  ) {
    this.monitorScope = Scope.forkUnsafe(effects.scope);
    this.observe = effects.runSync(Scope.provide(FiberMap.makeRuntime<never, string>(), this.monitorScope));
  }

  async run(request: BashRunRequest): Promise<BashRunResult> {
    if (request.env && request.backend !== 'native')
      throw new Error('Environment overrides require the native launcher.');
    if (request.backend === 'native' && (request.interactive || request.preferInteractive))
      throw new Error('Native package launches are noninteractive.');
    const cwd = request.cwd ?? this.cwd;
    if (!cwd) throw new Error('Runner requires an admitted working directory.');
    const id = runnerId();
    const name = await this.namer.allocate(request.command, request.sessionId, request.name);
    // Reassigned once the launch shows whether a pane was actually available.
    let interactive = request.interactive === true;
    const wantsPane = interactive || request.preferInteractive === true;
    if (request.signal?.aborted) return { kind: FAILED, id, name, error: 'Operation aborted', reason: 'cancelled' };

    let handle: RunHandle;
    let releaseSlot: PoHostExecutionPermit | undefined;
    let gateOwned = false;
    const releasePermit = (): void => {
      const release = releaseSlot;
      releaseSlot = undefined;
      release?.();
    };
    let environmentBinding: PoShellEnvironmentBinding | undefined;
    const verifyBinding = async (): Promise<void> => {
      const expected = request.expectedBinding ?? environmentBinding;
      if (!expected) return;
      const current = await this.effects.run(readShellBinding(this.variables?.()), { signal: request.signal });
      assertEnvironmentBinding(expected, current);
    };
    const beforeStart = async (pid: number): Promise<void> => {
      gateOwned = true;
      await releaseSlot?.attachProcess?.(pid);
      await request.onStarting?.();
      request.signal?.throwIfAborted();
      await verifyBinding();
    };
    try {
      const budget = this.executionBudget;
      const buckets = budget ? matchCommandBuckets(request.command, budget.getCommandCaps?.() ?? []) : [];
      if (budget && buckets.length) {
        const onQueued = request.onQueued;
        if (!onQueued) releaseSlot = await budget.acquire(request.signal, { buckets });
        else {
          const admission = new AbortController();
          const signal = request.signal ? AbortSignal.any([admission.signal, request.signal]) : admission.signal;
          let commit: Deferred.Deferred<void, Error> | undefined;
          try {
            releaseSlot = await budget.acquire(signal, {
              buckets,
              onQueued: (info) => {
                const gate = (commit = Deferred.makeUnsafe());
                const persisted = Promise.resolve().then(() => onQueued(info, signal));
                // Observe even if a host grants before awaiting the callback or ignores its return value.
                void persisted.then(
                  () => Deferred.doneUnsafe(gate, Effect.void),
                  (error: unknown) => {
                    const failure = error instanceof Error ? error : new Error(String(error));
                    Deferred.doneUnsafe(gate, Effect.fail(failure));
                    admission.abort(failure);
                  },
                );
                return persisted;
              },
            });
            if (commit) await this.effects.run(Deferred.await(commit), { signal: request.signal });
          } catch (error) {
            admission.abort(error);
            throw error;
          }
        }
      }
      await request.onStarting?.();
      request.signal?.throwIfAborted();
      // Resolve once after admission so a mux fallback uses the same profile as the first attempt.
      const resolved = await this.effects.run(resolveShellSnapshot(this.variables?.()), { signal: request.signal });
      if (request.expectedBinding) assertEnvironmentBinding(request.expectedBinding, resolved.binding);
      environmentBinding = resolved.binding;
      const variables = resolved.variables;
      const workerLimit = budget?.getWorkerLimit?.();
      request.signal?.throwIfAborted();
      const rmuxHandle =
        request.backend === 'native'
          ? undefined
          : await this.rmuxBackend.launch({
              id,
              name,
              command: request.command,
              cwd,
              sessionId: request.sessionId,
              interactive: wantsPane,
              workerLimit,
              ...(variables ? { variables } : {}),
              beforeStart,
              ...(releaseSlot ? { onProcessExit: releasePermit } : {}),
            });
      // A mux attempt can retire while returning no process. Do not spawn a fallback for a cancelled caller.
      if (!rmuxHandle && (request.signal?.aborted || interactive)) {
        releasePermit();
        return request.signal?.aborted
          ? { kind: FAILED, id, name, error: 'Operation aborted', reason: 'cancelled' }
          : { kind: FAILED, id, name, error: TERMINAL_UNAVAILABLE, reason: 'launch_failed' };
      }
      interactive = wantsPane && rmuxHandle !== undefined;
      if (!rmuxHandle && request.backend !== 'native') {
        await request.onStarting?.();
        request.signal?.throwIfAborted();
        await verifyBinding();
      }
      handle =
        rmuxHandle ??
        (await this.launcher.launch({
          id,
          name,
          command: request.command,
          cwd,
          sessionId: request.sessionId,
          beforeStart,
          workerLimit,
          ...(releaseSlot ? { onProcessExit: releasePermit } : {}),
          ...(variables || request.env ? { env: { ...variables, ...request.env } } : {}),
        }));
    } catch (error) {
      releasePermit();
      return {
        kind: FAILED,
        id,
        name,
        error: error instanceof Error ? error.message : String(error),
        reason: request.signal?.aborted ? 'cancelled' : 'launch_failed',
      };
    }

    if (handle.pid === undefined) {
      void handle.completion().catch((cause: unknown) => {
        void this.effects
          .run(Effect.logWarning(`Runner ${id} failed before receiving a PID`, { cause }))
          .catch(() => undefined);
      });
      releasePermit();
      return {
        kind: FAILED,
        id,
        name,
        error: 'The command did not start, so it cannot be supervised',
        reason: 'launch_failed',
      };
    }
    // Keep the permit independent of registry lifetime. A generic rejection is not exit evidence.
    let verifiedExit: CompleteRunnerInput | undefined;
    let termination: RunnerTerminationIntent | undefined;
    const finalOutcome = (outcome: CompleteRunnerInput): CompleteRunnerInput => ({ ...outcome, ...termination });
    const done = Deferred.makeUnsafe<ExitResult | Error>();
    const completion = Deferred.await(done);
    // Process exit owns the permit even if every scoped observer has already been interrupted.
    void handle.completion().then(
      (outcome) => {
        verifiedExit = completedOutcome(outcome);
        releasePermit();
        Deferred.doneUnsafe(done, Effect.succeed(outcome));
      },
      (cause: unknown) => {
        if (cause instanceof RunExitError) {
          verifiedExit = { reason: LAUNCHER_ERROR, code: null, signal: null };
          releasePermit();
        }
        Deferred.doneUnsafe(done, Effect.succeed(cause instanceof Error ? cause : new Error(String(cause))));
      },
    );
    const monitor = (): void => {
      this.observe(
        id,
        completion.pipe(
          Effect.flatMap(() =>
            Effect.promise(async () => {
              if (verifiedExit) await this.registry.complete(id, finalOutcome(verifiedExit), request.sessionId);
            }).pipe(Effect.uninterruptible),
          ),
          Effect.catchCause((cause) => Effect.logWarning(`Failed to complete runner ${id}: ${String(cause)}`)),
        ),
        { onlyIfMissing: true },
      );
    };
    const stop = async (): Promise<void> => {
      try {
        if (verifiedExit || !(await handle.stop()) || verifiedExit) return;
        // The stop edge and completion can arrive on different ticks while logs drain.
        await this.effects.run(Effect.raceFirst(completion, this.delay(LIVENESS_POLL_MS)));
      } catch (error) {
        await this.effects
          .run(Effect.logWarning(`Failed to stop aborted runner ${id}: ${String(error)}`))
          .catch(() => undefined);
      }
    };
    const terminate = async (timedOut: boolean): Promise<void> => {
      termination = timedOut
        ? { reason: 'timed_out', terminationReason: 'timeout' }
        : { reason: 'stopped', terminationReason: 'request_cancelled' };
      try {
        await this.registry.requestTermination(id, termination, request.sessionId);
      } finally {
        await stop();
      }
    };
    const promote = async (reason: PromotedRun['reason'], signal?: AbortSignal): Promise<BashRunResult> => {
      monitor();
      await this.registry.markPromoted(id, request.wakeOnExit === true);
      handle.detach();
      // The tool signal expires on handoff; only an abort before handoff belongs to this run.
      if (signal?.aborted) await terminate(false);
      return { kind: 'promoted', id, name, pid: handle.pid!, logPath: handle.logPath, backend: handle.backend, reason };
    };
    try {
      await this.registry.register({
        id,
        name,
        pid: handle.pid,
        command: request.command,
        cwd,
        logPath: handle.logPath,
        interactive,
        sessionId: request.sessionId,
        backend: handle.backend,
        ...(handle.backendTarget ? { backendTarget: handle.backendTarget } : {}),
        ...(environmentBinding ? { environmentBinding } : {}),
      });
      if (handle.startError) throw handle.startError;
      // Custom launchers may not support the launch gate. Attach as soon as the PID is known.
      if (!gateOwned) await releaseSlot?.attachProcess?.(handle.pid);
      await request.onStarted?.({ id, name, logPath: handle.logPath });
    } catch (error) {
      monitor();
      await stop();
      handle.detach();
      return {
        kind: FAILED,
        id,
        name,
        error: error instanceof Error ? error.message : String(error),
        reason: request.signal?.aborted ? 'cancelled' : 'supervision_failed',
      };
    }

    if (!request.signal?.aborted && request.waitForExit !== true && (request.background === true || interactive))
      return promote(request.background === true ? 'requested' : 'interactive', request.signal);

    const outputUpdates = request.onOutput ? this.followOutput(id, handle, request.onOutput) : undefined;
    try {
      const outcome = await this.race(completion, request.timeoutMs, request.signal, request.waitForExit !== true);
      if (outcome === TIMED_OUT) {
        await outputUpdates?.flush();
        return promote('threshold', request.signal);
      }
      if (outcome === ABORTED || outcome === DEADLINE) {
        const timedOut = outcome === DEADLINE;
        await terminate(timedOut);
        await outputUpdates?.flush();
        if (!verifiedExit) return promote('requested');
        await this.registry.complete(id, finalOutcome(verifiedExit), request.sessionId);
        return {
          kind: COMPLETED,
          id,
          name,
          output: await handle.output(),
          exitCode: verifiedExit.code,
          signal: verifiedExit.signal,
          logPath: handle.logPath,
          backend: handle.backend,
          ...(timedOut ? { timedOut: true } : { aborted: true }),
        };
      }
      if (verifiedExit) await this.registry.complete(id, finalOutcome(verifiedExit), request.sessionId);
      await outputUpdates?.flush();
      if (outcome instanceof Error) {
        return { kind: FAILED, id, name, error: outcome.message, reason: 'supervision_failed' };
      }

      return {
        kind: COMPLETED,
        id,
        name,
        output: await handle.output(),
        exitCode: outcome.code,
        signal: outcome.signal,
        logPath: handle.logPath,
        backend: handle.backend,
        ...(await this.processLog(request.command, handle.logPath)),
      };
    } catch (error) {
      monitor();
      throw error;
    } finally {
      await outputUpdates?.dispose();
    }
  }

  private async processLog(command: string, logPath: string): Promise<Pick<CompletedRun, 'rtkOutput' | 'rtkWarning'>> {
    try {
      const result = await this.rtkProcessor.process({ command, logPath });
      if (result.kind === 'processed') return { rtkOutput: result.result };
      if (result.kind === 'fallback') return { rtkWarning: result.warning };
      return {};
    } catch {
      return { rtkWarning: RTK_FAILED_WARNING };
    }
  }

  private delay(ms: number) {
    return Effect.callback<void>((resume) => Effect.sync(this.clock.after(ms, () => resume(Effect.void))));
  }

  private followOutput(id: string, handle: RunHandle, onOutput: NonNullable<BashRunRequest['onOutput']>) {
    let previous = '';
    const snapshot = Effect.tryPromise({
      try: () => handle.output(),
      catch: runnerErrorFailure,
    }).pipe(
      Effect.tap((output) =>
        Effect.sync(() => {
          if (output === previous) return;
          previous = output;
          onOutput(output);
        }),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) => Effect.logWarning('Could not update runner output.', { cause })),
      Effect.uninterruptible,
    );
    // Join any in-flight read before the final snapshot, including on threshold promotion.
    const fiber = this.observe(
      'output:' + id,
      Effect.forever(Effect.andThen(this.delay(OUTPUT_UPDATE_POLL_MS), snapshot)),
    );
    const stop = Fiber.interrupt(fiber);
    return {
      flush: () => this.effects.run(Effect.andThen(stop, snapshot)),
      dispose: () => this.effects.run(stop),
    };
  }

  private race(
    completion: Effect.Effect<ExitResult | Error>,
    timeoutMs: number | undefined,
    signal: AbortSignal | undefined,
    promoteAtThreshold: boolean,
  ) {
    const racers: Effect.Effect<ExitResult | Error | typeof TIMED_OUT | typeof DEADLINE | typeof ABORTED>[] = [
      completion,
    ];
    if (promoteAtThreshold) racers.push(Effect.as(this.delay(getBackgroundThresholdMs(this.env)), TIMED_OUT));
    if (timeoutMs !== undefined && timeoutMs > 0) racers.push(Effect.as(this.delay(timeoutMs), DEADLINE));
    if (signal)
      racers.push(
        Effect.callback<typeof ABORTED>((resume) => {
          const abort = () => resume(Effect.succeed(ABORTED));
          if (signal.aborted) return abort();
          signal.addEventListener('abort', abort, { once: true });
          return Effect.sync(() => signal.removeEventListener('abort', abort));
        }),
      );
    return this.effects.run(Effect.raceAllFirst(racers));
  }
}
