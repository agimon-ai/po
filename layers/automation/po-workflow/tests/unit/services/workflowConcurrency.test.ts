import { Deferred, Effect, Fiber } from 'effect';
import { expect, it } from 'vitest';

import { makeKeyedSemaphore } from '../../../src/services/workflowRuntime/concurrency';

it('keeps a key locked across waiter cancellation without blocking unrelated keys', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const lock = yield* makeKeyedSemaphore<string>();
      const started = yield* Deferred.make<void>();
      const work = lock('a', Effect.andThen(Deferred.succeed(started, undefined), Effect.never));
      const holder = yield* Effect.forkChild(work);
      yield* Deferred.await(started);
      const queued = yield* Effect.forkChild(lock('a', Effect.die('unexpected admission')), { startImmediately: true });
      yield* Fiber.interrupt(queued);
      const events: string[] = [];
      const record = (key: string) =>
        lock(
          key,
          Effect.sync(() => events.push(key)),
        );
      const next = yield* Effect.forkChild(record('a'), { startImmediately: true });
      yield* record('b');
      expect(events).toEqual(['b']);
      yield* Fiber.interrupt(holder);
      yield* Fiber.join(next);
      expect(events).toEqual(['b', 'a']);
    }),
  );
});
