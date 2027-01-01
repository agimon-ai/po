import { AsyncLocalStorage } from 'node:async_hooks';

import { Clock, Deferred, Effect, Exit, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { makeWorkflowRunQueue } from '../../../src/services/workflowRuntime';

describe('makeWorkflowRunQueue', () => {
  it('dispatches runs in FIFO order without blocking behind an earlier pending run', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const queue = yield* Effect.provideService(
            makeWorkflowRunQueue(AsyncLocalStorage.snapshot()),
            Clock.Clock,
            clock,
          );

          const started: string[] = [];
          const run = Effect.runPromiseWith(yield* Effect.context<never>());
          const releaseFirst = yield* Deferred.make<string>();

          const first = queue(async () => {
            started.push('first');
            return run(Deferred.await(releaseFirst));
          });
          const second = queue(async () => {
            started.push('second');
            return 'second-ok';
          });
          const third = queue(async () => {
            started.push('third');
            return 'third-ok';
          });

          yield* clock.adjust(0);
          const [secondResult, thirdResult] = yield* Effect.promise(() => Promise.all([second, third]));
          expect(secondResult).toBe('second-ok');
          expect(thirdResult).toBe('third-ok');
          expect(started).toEqual(['first', 'second', 'third']);

          Deferred.doneUnsafe(releaseFirst, Exit.succeed('first-ok'));
          yield* Effect.promise(() => expect(first).resolves.toBe('first-ok'));
        }),
      ),
    );
  });

  it('preserves mount async context rather than the caller request context', async () => {
    const context = new AsyncLocalStorage<string>();
    await context.run('mount', () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const clock = yield* TestClock.make();
            const queue = yield* Effect.provideService(
              makeWorkflowRunQueue(AsyncLocalStorage.snapshot()),
              Clock.Clock,
              clock,
            );

            const observed = yield* Effect.promise(() =>
              context.run('launch-request', () => queue(async () => context.getStore())),
            );
            expect(observed).toBe('mount');
          }),
        ),
      ),
    );
  });

  it('rejects pending undispatched and post-close callers with generation-retired AbortError on scope close', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const scope = Scope.makeUnsafe();
          const queue = yield* Effect.provideService(
            Effect.provideService(makeWorkflowRunQueue(AsyncLocalStorage.snapshot()), Scope.Scope, scope),
            Clock.Clock,
            clock,
          );

          const started = vi.fn(async () => 'should-not-run');
          const pendingFirst = queue(started).catch((error: unknown) => error);
          const pendingSecond = queue(started).catch((error: unknown) => error);

          yield* Scope.close(scope, Exit.void);
          yield* clock.adjust(0);

          const firstResult = yield* Effect.promise(() => pendingFirst);
          const secondResult = yield* Effect.promise(() => pendingSecond);

          expect(firstResult).toBeInstanceOf(DOMException);
          expect((firstResult as DOMException).name).toBe('AbortError');
          expect((firstResult as DOMException).message).toBe('Workflow generation retired.');

          expect(secondResult).toBeInstanceOf(DOMException);
          expect((secondResult as DOMException).name).toBe('AbortError');
          expect((secondResult as DOMException).message).toBe('Workflow generation retired.');
          expect(started).not.toHaveBeenCalled();

          const afterClose = yield* Effect.promise(() => queue(started).catch((error: unknown) => error));
          expect(afterClose).toBeInstanceOf(DOMException);
          expect((afterClose as DOMException).name).toBe('AbortError');
          expect(started).not.toHaveBeenCalled();
        }),
      ),
    );
  });

  it('allows an already-dispatched run to settle when scope closes while it is in flight', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const scope = Scope.makeUnsafe();
          const queue = yield* Effect.provideService(
            Effect.provideService(makeWorkflowRunQueue(AsyncLocalStorage.snapshot()), Scope.Scope, scope),
            Clock.Clock,
            clock,
          );

          const run = Effect.runPromiseWith(yield* Effect.context<never>());
          const started = yield* Deferred.make<void>();
          const finish = yield* Deferred.make<string>();

          const inFlight = queue(async () => {
            Deferred.doneUnsafe(started, Exit.void);
            return run(Deferred.await(finish));
          });

          yield* Deferred.await(started);
          yield* Scope.close(scope, Exit.void);
          yield* clock.adjust(0);

          Deferred.doneUnsafe(finish, Exit.succeed('settled-ok'));
          yield* Effect.promise(() => expect(inFlight).resolves.toBe('settled-ok'));
          yield* Effect.promise(() =>
            expect(queue(async () => 'after-close')).rejects.toMatchObject({ name: 'AbortError' }),
          );
        }),
      ),
    );
  });

  it('propagates synchronous throws and async rejections without stalling later runs', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const queue = yield* Effect.provideService(
            makeWorkflowRunQueue(AsyncLocalStorage.snapshot()),
            Clock.Clock,
            clock,
          );

          const syncBoom = new Error('sync boom');
          const asyncBoom = new Error('async boom');

          const first = queue(() => {
            throw syncBoom;
          }).catch((error: unknown) => error);
          const second = queue(async () => {
            throw asyncBoom;
          }).catch((error: unknown) => error);
          const third = queue(async () => 'recovered');

          yield* clock.adjust(0);
          expect(yield* Effect.promise(() => first)).toBe(syncBoom);
          expect(yield* Effect.promise(() => second)).toBe(asyncBoom);
          expect(yield* Effect.promise(() => third)).toBe('recovered');
        }),
      ),
    );
  });
});
