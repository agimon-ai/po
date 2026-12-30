/**
 * Lifecycle actor: the single writer of a conversation's lifecycle state.
 *
 * Lock order is strictly actor permit -> scope.writable -> harness.commit. Under the permit the actor
 * only computes the pure transition, commits the durable intent (for Stop a non-blocking
 * `abortScope(..., { wait: 'none' })` mark) and publishes the new state. Every blocking wait
 * (StopCascade, waitForTask, autocompact drain, bridge teardown, switch work) runs after the permit
 * is released, so a slow abort can never deadlock Resume, Shutdown or a settings switch.
 * Hook events use a lossless unbounded queue drained by one scoped fiber, so offering never blocks.
 */
import { Cause, Context, Effect, Queue, Stream, SubscriptionRef, SynchronizedRef } from 'effect';

import { LifecycleError } from '../../dataTypes/conversationLifecycleErrors';
import {
  type CommitIntent,
  type LifecycleContext,
  type LifecycleEvent,
  type LifecycleState,
  type SideEffect,
  type TransitionResult,
  transition,
} from '../../schemas/conversationLifecycle';
import { poBoundaryFailure } from '../../schemas/effectBoundary';

export interface LifecycleActorPorts {
  /** Read durable fences and inbox facts. Must not take the harness commit lock for long. */
  readContext(state: LifecycleState): Effect.Effect<LifecycleContext>;
  /** Commit the durable intent. Runs inside the actor permit; must never await running work. */
  commit(intent: CommitIntent, from: LifecycleState, to: LifecycleState): Effect.Effect<void, LifecycleError>;
  /** Run one side effect after the permit is released. Failures are reported, never rethrown. */
  run(effect: SideEffect, result: TransitionResult): Effect.Effect<void, unknown>;
  /** Report a side effect or queued event failure. */
  report?(failure: {
    readonly event?: LifecycleEvent;
    readonly effect?: SideEffect;
    readonly cause: Cause.Cause<unknown>;
  }): Effect.Effect<void>;
}

export interface LifecycleActorShape {
  /** Dispatch and wait for the commit plus all side effects. */
  dispatch(event: LifecycleEvent): Effect.Effect<TransitionResult, LifecycleError>;
  /** Non-blocking, lossless enqueue for hook events. Returns false only after shutdown. */
  offer(event: LifecycleEvent): Effect.Effect<boolean>;
  readonly state: Effect.Effect<LifecycleState>;
  readonly changes: Stream.Stream<LifecycleState>;
}

export class LifecycleActor extends Context.Service<LifecycleActor, LifecycleActorShape>()(
  '@agimon-ai/po-core/LifecycleActor',
) {}

/** Build a scoped actor. The drain fiber and the event queue end with the surrounding scope. */
export function makeLifecycleActor(ports: LifecycleActorPorts, initial: LifecycleState = { _tag: 'Idle' }) {
  return Effect.gen(function* () {
    const ref = yield* SynchronizedRef.make<LifecycleState>(initial);
    const published = yield* SubscriptionRef.make<LifecycleState>(initial);
    const events = yield* Queue.unbounded<LifecycleEvent>();
    const report: NonNullable<LifecycleActorPorts['report']> = (failure) => ports.report?.(failure) ?? Effect.void;

    const commitStep = Effect.fnUntraced(function* (event: LifecycleEvent) {
      return yield* SynchronizedRef.modifyEffect(ref, (state) =>
        Effect.gen(function* () {
          const ctx = yield* ports.readContext(state);
          const outcome = transition(state, event, ctx);
          if (!outcome.ok) {
            return yield* new LifecycleError({ reason: outcome.reason, from: state._tag, event: event._tag });
          }
          const { result } = outcome;
          if (result.commitIntent._tag !== 'None') yield* ports.commit(result.commitIntent, state, result.nextState);
          if (result.nextState !== state) yield* SubscriptionRef.set(published, result.nextState);
          return [result, result.nextState] as const;
        }),
      );
    });

    const runEffects = Effect.fnUntraced(function* (result: TransitionResult) {
      for (const effect of result.effects) {
        yield* (
          ports as unknown as { readonly run: (e: typeof effect, r: typeof result) => Effect.Effect<void, never> }
        )
          .run(effect, result)
          .pipe(
            Effect.mapError(poBoundaryFailure),
            Effect.catchCause((cause) => report({ effect, cause })),
          );
      }
    });

    const dispatch = Effect.fn('LifecycleActor.dispatch')(function* (event: LifecycleEvent) {
      const result = yield* commitStep(event);
      // Outside the permit: blocking work never holds the actor.
      yield* runEffects(result);
      return result;
    });

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const event = yield* Queue.take(events);
          yield* dispatch(event).pipe(Effect.catchCause((cause) => report({ event, cause })));
        }),
      ),
    );
    yield* Effect.addFinalizer(() => Queue.shutdown(events));

    return LifecycleActor.of({
      dispatch,
      offer: (event) => Queue.offer(events, event),
      state: SynchronizedRef.get(ref),
      changes: SubscriptionRef.changes(published),
    });
  });
}
