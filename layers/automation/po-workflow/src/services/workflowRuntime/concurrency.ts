import { Effect, Semaphore } from 'effect';

/** Each holder and waiter pins the same gate until it finishes or is interrupted. */
export function makeKeyedSemaphore<Key>() {
  return Effect.sync(() => createKeyedSemaphore<Key>());
}

/** Synchronous allocation for compatibility constructors; gates are acquired in Effect. */
export function createKeyedSemaphore<Key>() {
  const gates = new Map<Key, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(key: Key, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        let gate = gates.get(key);
        if (!gate) {
          const semaphore = yield* Semaphore.make(1);
          // A concurrent acquisition can publish the gate while this fiber yields.
          gate = gates.get(key) ?? { semaphore, users: 0 };
          gates.set(key, gate);
        }
        gate.users++;
        return gate;
      }),
      (gate) => gate.semaphore.withPermits(1)(work),
      (gate) =>
        Effect.sync(() => {
          if (--gate.users === 0) gates.delete(key);
        }),
    );
}
