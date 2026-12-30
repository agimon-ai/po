import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from 'effect';
import { expect, it } from 'vitest';

import {
  makeDiGenerationLayerCache,
  makeDiServiceBinding,
  makeFencedDiServiceBinding,
} from '../../src/services/diServiceProxy';
import { DiSharedPool } from '../../src/services/diSharedPool';

const baseBuild = {
  effectiveBuildIdentity: 'build-1',
  moduleInstanceToken: Symbol('mod'),
  pluginPackageName: 'pkg',
  scopeId: 'host',
};

it('closes an uninterruptible late acquisition once and rejects callers after retire', async () => {
  const events: string[] = [];
  const incarnation = Symbol('gen-1');
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const releaseAcquire = yield* Deferred.make<void>();
        const binding = yield* makeFencedDiServiceBinding({
          generationId: 1,
          incarnation,
          loader: Effect.succeed('meta'),
          acquire: () =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                events.push('acquire:start');
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(releaseAcquire);
                return yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    events.push('open');
                    return 'late-value';
                  }),
                  () =>
                    Effect.sync(() => {
                      events.push('close');
                    }),
                );
              }),
            ),
        });

        const caller = yield* Effect.forkChild(Effect.scoped(Effect.flip(binding.proxy.resource)));
        yield* Deferred.await(started);
        yield* binding.retire;
        yield* Deferred.succeed(releaseAcquire, undefined);
        const error = yield* Fiber.join(caller);

        expect(error._tag).toBe('DiServiceBindingRetired');
        if (error._tag === 'DiServiceBindingRetired') {
          expect(error.reason).toBe('retired');
          expect(error.generationId).toBe(1);
          expect(error.incarnation).toBe(incarnation);
        }
        expect(events).toEqual(['acquire:start', 'open', 'close']);

        const postRetire = yield* Effect.scoped(Effect.flip(binding.proxy.resource));
        expect(postRetire._tag).toBe('DiServiceBindingRetired');
        expect(yield* Effect.scoped(binding.proxy.loader)).toBe('meta');
      }),
    ),
  );
});

it('discards superseded uninterruptible acquisition on releaseIdle and reacquires cleanly on next demand', async () => {
  const events: string[] = [];
  let attempt = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const binding = yield* makeFencedDiServiceBinding({
          loader: Effect.succeed('meta'),
          acquire: () => {
            const current = ++attempt;
            return Effect.uninterruptible(
              Effect.gen(function* () {
                if (current === 1) {
                  yield* Deferred.succeed(firstStarted, undefined);
                  yield* Deferred.await(releaseFirst);
                }
                return yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    events.push('open:' + current);
                    return current;
                  }),
                  () =>
                    Effect.sync(() => {
                      events.push('close:' + current);
                    }),
                );
              }),
            );
          },
        });

        const fiber = yield* Effect.forkChild(Effect.scoped(Effect.flip(binding.proxy.resource)));
        yield* Deferred.await(firstStarted);
        yield* binding.releaseIdle;
        yield* Deferred.succeed(releaseFirst, undefined);
        const error = yield* Fiber.join(fiber);

        expect(error._tag).toBe('DiServiceBindingRetired');
        if (error._tag === 'DiServiceBindingRetired') {
          expect(error.reason).toBe('superseded');
        }
        expect(events).toEqual(['open:1', 'close:1']);

        expect(yield* Effect.scoped(binding.proxy.resource)).toBe(2);
        expect(events).toEqual(['open:1', 'close:1', 'open:2', 'close:2']);
      }),
    ),
  );
});

it('transparently discards stale acquisition and reacquires on legacy makeDiServiceBinding invalidate', async () => {
  const events: string[] = [];
  let attempt = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const binding = yield* makeDiServiceBinding({
          loader: Effect.succeed('meta'),
          acquire: () => {
            const current = ++attempt;
            return Effect.uninterruptible(
              Effect.gen(function* () {
                if (current === 1) {
                  yield* Deferred.succeed(firstStarted, undefined);
                  yield* Deferred.await(releaseFirst);
                }
                return yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    events.push('open:' + current);
                    return current;
                  }),
                  () =>
                    Effect.sync(() => {
                      events.push('close:' + current);
                    }),
                );
              }),
            );
          },
        });

        const fiber = yield* Effect.forkChild(Effect.scoped(binding.proxy.resource));
        yield* Deferred.await(firstStarted);
        yield* binding.invalidate;
        yield* Deferred.succeed(releaseFirst, undefined);
        const value = yield* Fiber.join(fiber);

        expect(value).toBe(2);
        expect(events).toEqual(['open:1', 'close:1', 'open:2', 'close:2']);
      }),
    ),
  );
});

it('lets existing leases drain after retire while rejecting new callers immediately', async () => {
  const events: string[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const binding = yield* makeFencedDiServiceBinding({
          loader: Effect.succeed('meta'),
          acquire: () =>
            Effect.acquireRelease(
              Effect.sync(() => {
                events.push('open');
                return 'live';
              }),
              () =>
                Effect.sync(() => {
                  events.push('close');
                }),
            ),
        });

        const heldScope = yield* Scope.make();
        expect(yield* Scope.provide(binding.proxy.resource, heldScope)).toBe('live');
        yield* binding.retire;
        expect(events).toEqual(['open']);

        const denied = yield* Effect.scoped(Effect.flip(binding.proxy.resource));
        expect(denied._tag).toBe('DiServiceBindingRetired');
        expect(events).toEqual(['open']);

        yield* Scope.close(heldScope, Exit.void);
        expect(events).toEqual(['open', 'close']);
      }),
    ),
  );
});

it('fences acquisition start and completion via external isCurrent predicate and coalesces 100 callers', async () => {
  let current = false;
  let opens = 0;
  let closes = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const blocked = yield* makeFencedDiServiceBinding({
          loader: Effect.succeed('meta'),
          isCurrent: () => current,
          acquire: () =>
            Effect.sync(() => {
              opens++;
              return 'never';
            }),
        });
        const startDenied = yield* Effect.scoped(Effect.flip(blocked.proxy.resource));
        expect(startDenied._tag).toBe('DiServiceBindingRetired');
        expect(opens).toBe(0);

        current = true;
        const shared = yield* makeFencedDiServiceBinding({
          loader: Effect.succeed('meta'),
          isCurrent: () => current,
          acquire: () =>
            Effect.acquireRelease(
              Effect.sync(() => {
                opens++;
                return { id: opens };
              }),
              () =>
                Effect.sync(() => {
                  closes++;
                }),
            ),
        });
        const results = yield* Effect.scoped(
          Effect.all(
            Array.from({ length: 100 }, () => shared.proxy.resource),
            { concurrency: 'unbounded' },
          ),
        );
        expect(opens).toBe(1);
        expect(closes).toBe(1);
        expect(new Set(results).size).toBe(1);
      }),
    ),
  );
});

it('isolates generation MemoMaps by staged dependency fingerprint', async () => {
  class Token extends Context.Service<Token, { readonly id: number }>()('test/Token') {}
  let builds = 0;
  const layer = Layer.effect(
    Token,
    Effect.sync(() => ({ id: ++builds })),
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const cache = yield* makeDiGenerationLayerCache();
        const a1 = yield* cache.build('fp-a', layer, scope);
        const a2 = yield* cache.build('fp-a', layer, scope);
        const b1 = yield* cache.build('fp-b', layer, scope);
        expect(Context.get(a1, Token)).toBe(Context.get(a2, Token));
        expect(Context.get(a1, Token)).not.toBe(Context.get(b1, Token));
        expect(yield* cache.size).toBe(2);
        yield* cache.invalidate;
        expect(yield* cache.size).toBe(0);
      }),
    ),
  );
});

it('fences DiSharedPool borrow, inspect and resource acquire by incarnation and isCurrent', async () => {
  const pool = new DiSharedPool();
  const inc1 = Symbol('inc-1');
  const inc2 = Symbol('inc-2');
  const key = { ownerScopeId: 'host', nodeKey: 'svc', ownerGenerationId: 1, ownerIncarnation: inc1 };
  const reservation = pool.reserve({
    ...baseBuild,
    ...key,
    dependencyFingerprint: 'fp',
    authorityKey: 'auth',
    coveredLevels: ['host'],
    stopFirst: false,
  });
  reservation.publish(Context.empty() as Context.Context<never>);
  reservation.commit();

  expect(pool.inspect({ ownerScopeId: 'host', nodeKey: 'svc', ownerGenerationId: 1 })).toBeUndefined();
  expect(pool.inspect({ ...key, ownerIncarnation: inc2 })).toBeUndefined();
  expect(() => pool.borrow({ ...key, ownerIncarnation: inc2 }, 'h')).toThrow('Unknown generation');

  const lease = pool.borrow(key, 'holder-1');
  expect(pool.inspect(key)?.activeLeaseCount).toBe(1);
  lease.release();
  expect(pool.inspect(key)?.activeLeaseCount).toBe(0);
  reservation.retire();
  reservation.finish();
  expect(pool.heldCount).toBe(0);

  let active = true;
  const disposed: number[] = [];
  await expect(
    pool.acquire(
      { ...baseBuild, isCurrent: () => false },
      'k',
      () => 1,
      (v) => {
        disposed.push(v);
      },
    ),
  ).rejects.toThrow('Superseded resource owner');
  expect(disposed).toEqual([]);

  const pending = pool.acquire(
    { ...baseBuild, isCurrent: () => active },
    'k',
    () => 42,
    (v) => {
      disposed.push(v);
    },
  );
  active = false;
  await expect(pending).rejects.toThrow('Superseded resource owner');
  expect(disposed).toEqual([42]);
  expect(pool.resourceCount).toBe(0);

  const d1 = { contractId: 'c', scopeId: 'w', generationId: 1, structuralVersion: 0, incarnation: 'i1' };
  const d2 = { ...d1, incarnation: 'i2' };
  const l1 = await pool.acquire(baseBuild, 'p', () => ({}), undefined, { dependsOn: [d1] });
  const l2 = await pool.acquire(baseBuild, 'p', () => ({}), undefined, { dependsOn: [d2] });
  expect(l1.value).not.toBe(l2.value);
  await l1.release();
  await l2.release();
  expect(pool.resourceCount).toBe(0);
});
