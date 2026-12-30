import { createLiveValue, type PoLive, type PoMutableLive } from '@agimon-ai/po-contract';
import { Effect, Stream, SubscriptionRef } from 'effect';
import type { Scope } from 'effect';

/**
 * Write every element of `stream` into `live`, in order, until the stream ends. The live value keeps its own
 * identity-based change detection, so the wire format is unchanged.
 */
export function streamInto<T, E, R>(stream: Stream.Stream<T, E, R>, live: PoMutableLive<T>): Effect.Effect<void, E, R> {
  return Stream.runForEach(stream, (value) => Effect.sync(() => live.replace(value)));
}

/**
 * A `PoLive` that follows `ref` for the lifetime of the enclosing scope: it starts at the ref's current value and
 * takes each change after it. Closing the scope stops following; the last value stays readable.
 */
export function liveFromRef<T>(ref: SubscriptionRef.SubscriptionRef<T>): Effect.Effect<PoLive<T>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const initial = yield* SubscriptionRef.get(ref);
    const live = createLiveValue(initial);
    yield* Effect.forkScoped(streamInto(SubscriptionRef.changes(ref), live));
    return live;
  });
}
