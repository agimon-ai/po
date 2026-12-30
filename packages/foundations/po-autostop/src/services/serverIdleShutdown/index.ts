import { BACKGROUND_RUNNER_DEADLINE_MS } from '@agimon-ai/po-core/backgroundWork';
import type { PoHeadlessHostService, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Context, Deferred, Effect, Exit, References } from 'effect';

import { DEFAULT_AUTO_STOP_DELAYS } from '../../constants/idlePolicy';
import { AutostopOperationError } from '../../dataTypes/AutostopOperationError';
import type { AutostopDiagnostics } from '../autostopDiagnostics/type';
import type { BackgroundWorkSummary } from '../backgroundWorkGate';
import { decideOnRecheck, decideOnSettled } from '../idlePolicy';
import type { AutoStopDelays } from '../idlePolicy/type';
import type { ServerIdleShutdown } from './type';

const NO_WORK: BackgroundWorkSummary = Object.freeze({ active: false, items: [], errors: [] });

export function createServerIdleShutdown(
  invocation: Context.Service.Shape<typeof PoInvocation>,
  host: PoHeadlessHostService,
  inspectBackgroundWork: (runnerDeadlineExpired: boolean) => BackgroundWorkSummary = () => NO_WORK,
  delays: AutoStopDelays = DEFAULT_AUTO_STOP_DELAYS,
  diagnostics?: Pick<AutostopDiagnostics, 'waiting' | 'stoodDown' | 'shutdownRequested' | 'reset'>,
): ServerIdleShutdown {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watching = false;
  let disposed = false;
  let generation = 0;
  // ponytail: one deadline per idle wait; publish runner start times if per-runner ages are needed.
  let waitingSince: number | undefined;
  let pausedForNavigation = false;
  const stopWatching = (): void => {
    generation += 1;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    watching = false;
    pausedForNavigation = false;
    waitingSince = undefined;
    diagnostics?.reset();
  };
  const schedule = (delayMs: number): void => {
    if (disposed) return;
    const expected = ++generation;
    if (timer !== undefined) clearTimeout(timer);
    watching = true;
    timer = setTimeout(() => wake(expected), delayMs);
  };
  // A timer inherits the hook's expired request. Wake a continuation registered
  // at mount instead, then admit each recheck through the generation gate.
  const runTimerWait = Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'));
  let wake: (expected?: number) => void = () => {};
  const watchTimers = async () => {
    while (!disposed) {
      const next = Deferred.makeUnsafe<number | undefined>();
      wake = (expected) => {
        Deferred.doneUnsafe(next, Exit.succeed(expected));
      };
      const expected = await runTimerWait(Deferred.await(next));
      if (disposed || expected !== generation) continue;
      timer = undefined;
      void handle(recheck(expected)).catch(() => {
        // Unknown activity cannot justify stopping the session. Stand down.
        if (expected === generation) stopWatching();
      });
    }
  };
  const activityRead = Effect.tryPromise({
    try: () => host.context.session.activity(),
    catch: (cause) => new AutostopOperationError({ cause }),
  });
  const recheck = Effect.fnUntraced(function* (expected: number) {
    if (disposed || !watching || expected !== generation) return;
    const expired =
      waitingSince !== undefined &&
      Date.now() - waitingSince >= (delays.runnerDeadlineMs ?? BACKGROUND_RUNNER_DEADLINE_MS);
    const work = inspectBackgroundWork(expired);
    if (work.active) {
      waitingSince ??= Date.now();
      diagnostics?.waiting(work);
      schedule(delays.cooldownMs);
      return;
    }
    const activity = yield* activityRead;
    if (disposed || !watching || expected !== generation) return;
    // Background work can start while authoritative activity is being read.
    const currentWork = inspectBackgroundWork(expired);
    if (currentWork.active) {
      waitingSince ??= Date.now();
      diagnostics?.waiting(currentWork);
      schedule(delays.cooldownMs);
      return;
    }
    const decision = decideOnRecheck(activity, delays);
    if (decision.action === 'shutdown') {
      const lifecycle = host.context.session.lifecycle;
      if (lifecycle !== undefined) {
        // The host decides atomically: a run, compaction, switch or abort that
        // raced this recheck makes it refuse, and the next settle re-arms us.
        const stopped = yield* Effect.tryPromise({
          try: () => lifecycle.shutdownIfIdle(),
          catch: (cause) => new AutostopOperationError({ cause }),
        });
        if (disposed || expected !== generation) return;
        if (stopped) diagnostics?.shutdownRequested();
        else diagnostics?.stoodDown();
        stopWatching();
        return;
      }
      diagnostics?.shutdownRequested();
      stopWatching();
      host.context.shutdown();
    } else if (decision.action === 'stand-down') {
      diagnostics?.stoodDown();
      stopWatching();
    } else schedule(decision.delayMs);
  });
  const settle = Effect.gen(function* () {
    stopWatching();
    const expected = generation;
    const activity = yield* activityRead;
    if (disposed || expected !== generation) return;
    const decision = decideOnSettled(activity, delays);
    if (decision.action === 'recheck') schedule(decision.delayMs);
    else diagnostics?.stoodDown();
  });
  const handle = async (program: Effect.Effect<void, AutostopOperationError>) => {
    const exit = await invocation.runExit(program);
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
      const failure = Cause.squash(exit.cause);
      throw failure instanceof AutostopOperationError ? failure.cause : failure;
    }
  };
  void watchTimers();
  const onSessionTree = (event?: { status?: 'started' | 'completed' | 'aborted' | 'failed' }) => {
    if (event?.status === 'started') {
      if (disposed) return;
      const wasWatching = watching || pausedForNavigation;
      generation += 1;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      watching = false;
      pausedForNavigation = wasWatching;
      return;
    }
    const shouldResume = watching || pausedForNavigation;
    pausedForNavigation = false;
    if (disposed || !shouldResume) return;
    watching = true;
    return handle(recheck(generation));
  };
  const hooks: PoHeadlessHook[] = [
    { event: 'agent_start', handle: stopWatching },
    { event: 'agent_settled', handle: () => handle(settle) },
    { event: 'session_shutdown', handle: stopWatching },
    { event: 'session_tree', handle: onSessionTree },
  ];
  return {
    hooks,
    dispose() {
      disposed = true;
      wake();
      stopWatching();
    },
  };
}
