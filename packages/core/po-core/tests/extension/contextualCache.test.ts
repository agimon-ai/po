import { Deferred, Effect, Exit, Fiber, Scope } from 'effect';
import { expect, it, vi } from 'vitest';

import { ContextualCache } from '../../src/extensions/contextualCache';

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

it('isolates keys and copies both loader and reader values', () =>
  run(
    Effect.gen(function* () {
      const cache = yield* ContextualCache.make<string, { items: number[] }>(2);
      const original = { items: [1] };
      const load = vi.fn(() => Effect.succeed(original));
      const first = yield* cache.read('trusted', load);
      first.items.push(2);
      original.items.push(3);
      expect((yield* cache.read('trusted', load)).items).toEqual([1]);
      expect((yield* cache.read('restricted', load)).items).toEqual([1, 3]);
      expect(load).toHaveBeenCalledTimes(2);
    }),
  ));

it('retires LRU watches, expires entries and closes remaining watches on disposal', async () => {
  const stopped: string[] = [];
  const cache = await run(
    Effect.gen(function* () {
      const cache = yield* ContextualCache.make<string, string>(2);
      for (const key of ['a', 'b', 'a', 'c', 'c']) {
        yield* cache.read(key, (entry) => {
          if (key === 'c') entry.expiresAt = 0;
          return Effect.as(
            Scope.addFinalizer(
              entry.scope,
              Effect.sync(() => {
                stopped.push(key);
              }),
            ),
            key,
          );
        });
      }
      expect(stopped).toEqual(['b', 'c']);
      return cache;
    }),
  );
  expect(stopped).toEqual(['b', 'c', 'a', 'c']);
  expect(Exit.isFailure(await Effect.runPromiseExit(cache.read('a', () => Effect.succeed('late'))))).toBe(true);
});

it('immediately retries failures and ignores late invalidated results', () =>
  run(
    Effect.gen(function* () {
      const cache = yield* ContextualCache.make<string, number, string>(1);
      const pending = Deferred.makeUnsafe<number>();
      const old = yield* Effect.forkChild(
        cache.read('k', () => Deferred.await(pending)),
        { startImmediately: true },
      );
      yield* cache.invalidate('k');
      expect(Exit.isFailure(yield* Effect.exit(cache.read('k', () => Effect.fail('retry'))))).toBe(true);
      yield* cache.read('k', () => Effect.succeed(2));
      yield* Deferred.succeed(pending, 1);
      expect(yield* Fiber.join(old)).toBe(1);
      expect(yield* cache.read('k', () => Effect.succeed(3))).toBe(2);
    }),
  ));

it.each([true, false])('only interrupts a shared scan after all waiters cancel (cancel both: %s)', (both) =>
  run(
    Effect.gen(function* () {
      const cache = yield* ContextualCache.make<string, number>(1);
      const started = Deferred.makeUnsafe<void>();
      const pending = Deferred.makeUnsafe<number>();
      const aborted = vi.fn();
      const load = vi.fn(() =>
        Effect.gen(function* () {
          const signal = yield* Effect.abortSignal;
          signal.addEventListener('abort', aborted);
          yield* Deferred.succeed(started, undefined);
          return yield* Deferred.await(pending);
        }),
      );
      const first = yield* Effect.forkChild(cache.read('k', load));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(cache.read('k', load), { startImmediately: true });
      yield* Fiber.interrupt(first);
      expect(aborted).not.toHaveBeenCalled();
      if (both) {
        yield* Fiber.interrupt(second);
        expect(aborted).toHaveBeenCalledOnce();
        expect(yield* cache.read('k', () => Effect.succeed(3))).toBe(3);
      } else {
        yield* Deferred.succeed(pending, 2);
        expect(yield* Fiber.join(second)).toBe(2);
      }
      expect(load).toHaveBeenCalledOnce();
    }),
  ),
);
