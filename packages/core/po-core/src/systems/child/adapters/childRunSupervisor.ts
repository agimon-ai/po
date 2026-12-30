import { Cause, Effect, Exit, Fiber, FiberMap, Option, Scope, Semaphore } from 'effect';

import { poBoundaryCause, poBoundaryFailure } from '../../../schemas/effectBoundary';
import type { AgentSessionRuntime } from '../../../server/agentSessionRuntimeSupport';

export const DEFAULT_CHILD_TURN_CONCURRENCY = 20;
export const DEFAULT_CHILD_DRAIN_TIMEOUT_MS = 5_000;

export interface ChildRunSupervisorOptions {
  readonly semaphore?: Semaphore.Semaphore;
  readonly drainTimeoutMs?: number;
}

export interface ChildSupervisedTurn<TLane, TResult> {
  readonly runId: string;
  readonly openLane: () => Promise<TLane>;
  readonly runTurn: (lane: TLane, signal: AbortSignal) => Promise<TResult>;
  readonly closeLane: (lane: TLane) => Promise<void>;
}

export interface ChildRunSupervisor {
  readonly isClosed: () => boolean;
  readonly state: (runId: string) => AgentSessionRuntime | undefined;
  readonly trackState: (runId: string, state: AgentSessionRuntime) => void;
  readonly releaseState: (runId: string, expected?: AgentSessionRuntime) => void;
  readonly activeCount: () => number;
  readonly run: <TLane, TResult>(turn: ChildSupervisedTurn<TLane, TResult>) => Promise<TResult>;
  readonly close: () => Promise<boolean>;
}

/**
 * Owns one Effect `Scope` and `FiberMap<runId>` for a session's child lanes.
 * Closing the supervisor interrupts every active child turn within the drain bound.
 */
export function createChildRunSupervisor(options: ChildRunSupervisorOptions = {}): ChildRunSupervisor {
  const scope = Scope.makeUnsafe();
  const fibers = Effect.runSync(FiberMap.make<string>().pipe(Effect.provideService(Scope.Scope, scope)));
  const semaphore = options.semaphore ?? Semaphore.makeUnsafe(DEFAULT_CHILD_TURN_CONCURRENCY);
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_CHILD_DRAIN_TIMEOUT_MS;
  const states = new Map<string, AgentSessionRuntime>();
  let closed = false;
  let closePromise: Promise<boolean> | undefined;

  const run = async <TLane, TResult>(turn: ChildSupervisedTurn<TLane, TResult>): Promise<TResult> => {
    if (closed) throw new Error('The Po child-session service is closed.');
    // The permit is taken before the lane opens, so a turn waiting for a slot holds no live lane.
    const supervised = semaphore.withPermits(1)(
      Effect.acquireUseRelease(
        Effect.tryPromise({
          try: () => turn.openLane(),
          catch: poBoundaryFailure,
        }),
        (lane) =>
          Effect.tryPromise({
            try: (signal) => turn.runTurn(lane, signal),
            catch: poBoundaryFailure,
          }),
        (lane) =>
          Effect.promise(() =>
            // Release runs inside finalization; lane cleanup errors return false so they do not leak as defects.
            turn.closeLane(lane).then(
              () => true,
              () => false,
            ),
          ),
      ),
    );
    const fiber = await Effect.runPromise(FiberMap.run(fibers, turn.runId, supervised, { onlyIfMissing: true }));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    if (Exit.isSuccess(exit)) return exit.value;
    // A defect is never cancellation, even when it races an interrupt; then the turn's own failure; only a pure
    // interrupt surfaces as AbortError.
    const fault = Cause.hasDies(exit.cause) ? Option.some(Cause.squash(exit.cause)) : Cause.findErrorOption(exit.cause);
    if (Option.isSome(fault) || !Cause.hasInterruptsOnly(exit.cause)) {
      const value = poBoundaryCause(Option.getOrUndefined(fault));
      throw value instanceof Error ? value : new Error(`Child run '${turn.runId}' failed.`, { cause: value });
    }
    const abortError = new Error(`Child run '${turn.runId}' was interrupted.`);
    abortError.name = 'AbortError';
    throw abortError;
  };

  return {
    isClosed: () => closed,
    state: (runId) => states.get(runId),
    trackState(runId, state) {
      if (!closed) states.set(runId, state);
    },
    releaseState(runId, expected) {
      if (expected === undefined || states.get(runId) === expected) states.delete(runId);
    },
    activeCount: () => Effect.runSync(FiberMap.size(fibers)),
    run,
    close() {
      closePromise ??= (async () => {
        closed = true;
        // Bounded drain matching pluginCell.ts:82-86.
        const drained = await Effect.runPromise(
          Effect.flatMap(Effect.forkDetach(Scope.close(scope, Exit.void)), (closing) =>
            Effect.timeoutOption(Fiber.await(closing), drainTimeoutMs),
          ),
        );
        states.clear();
        return Option.isSome(drained);
      })();
      return closePromise;
    },
  };
}
