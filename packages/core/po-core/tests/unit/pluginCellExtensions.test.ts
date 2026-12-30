import { Data, Deferred, Effect, Exit, Option, Scope } from 'effect';
import { describe, expect, it } from 'vitest';

import { makePluginCell } from '../../src/server/pluginCell';

class TestFailure extends Data.TaggedError('TestFailure')<{ readonly message: string }> {}

// Step 3 (asyncRetire, split lease bounds, per-swap stop-first with beforeAcquire) and Step 5 (confirm/rollback).

const build = (value: string, events: string[]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      events.push(`start ${value}`);
      return value;
    }),
    () => Effect.sync(() => void events.push(`stop ${value}`)),
  );

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

describe('makePluginCell extensions', () => {
  it('asyncRetire commits the swap at once while a lease keeps the old generation draining', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'p', asyncRetire: true, leaseDrainTimeoutMs: 10_000 });
        yield* cell.swap(build('v1', events));
        const leaseScope = yield* Scope.make();
        const held = yield* Scope.provide(cell.lease, leaseScope);
        expect(held).toBe('v1');
        const result = yield* cell.swap(build('v2', events));
        expect(result.retiring).toBe(true);
        // The swap returned although v1 still has a lease; v2 is current, v1 not stopped yet.
        expect(Option.getOrUndefined(yield* cell.current)).toBe('v2');
        expect(events).toEqual(['start v1', 'start v2']);
        // A second swap does not wait behind the draining v1.
        yield* cell.swap(build('v3', events));
        // v2 had no lease, so its asynchronous retirement finishes on its own fiber shortly after.
        yield* Effect.sleep(10);
        expect(events).toContain('stop v2');
        expect(events).not.toContain('stop v1');
        yield* Scope.close(leaseScope, Exit.void);
        yield* cell.stop;
        expect(events).toContain('stop v1');
        expect(events).toContain('stop v3');
      }),
    );
  });

  it('a failed beforeAcquire step on a stop-first swap restores the previous recipe', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'p' });
        yield* cell.swap(build('v1', events));
        const exit = yield* Effect.exit(
          cell.swap(build('v2', events), {
            exclusive: true,
            beforeAcquire: Effect.fail(new TestFailure({ message: 'migration failed' })),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(Option.getOrUndefined(yield* cell.current)).toBe('v1');
        // v1 stopped first, then its recipe ran again; v2 never started.
        expect(events).toEqual(['start v1', 'stop v1', 'start v1']);
      }),
    );
  });

  it('a stop-first swap waits for leases only up to its bound', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'p', stopFirstLeaseDrainTimeoutMs: 20 });
        yield* cell.swap(build('v1', events));
        const leaseScope = yield* Scope.make();
        yield* Scope.provide(cell.lease, leaseScope);
        const result = yield* cell.swap(build('v2', events), { exclusive: true });
        expect(result.drained?.kind).toBe('timeout');
        expect(Option.getOrUndefined(yield* cell.current)).toBe('v2');
        yield* Scope.close(leaseScope, Exit.void);
      }),
    );
  });

  it('rollback returns to the confirmed build without rebuilding the faulty one', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'p', requireConfirm: true });
        const v1 = build('v1', events);
        yield* cell.swap(v1);
        expect(yield* cell.probation).toBe(true);
        yield* cell.confirm;
        expect(yield* cell.probation).toBe(false);
        yield* cell.swap(build('v2', events));
        expect(yield* cell.probation).toBe(true);
        yield* cell.rollback();
        expect(Option.getOrUndefined(yield* cell.current)).toBe('v1');
        expect(events).toEqual(['start v1', 'start v2', 'stop v1', 'start v1', 'stop v2']);
        // Rolling back onto the confirmed build itself is refused.
        expect(Exit.isFailure(yield* Effect.exit(cell.rollback()))).toBe(true);
      }),
    );
  });

  it('a failed exclusive swap restores the confirmed recipe, not the probationary replacement', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, Error>({ id: 'p', requireConfirm: true });
        yield* cell.swap(build('v1', events));
        yield* cell.confirm;
        yield* cell.swap(build('v2', events));
        const failed = yield* Effect.exit(
          cell.swap(Effect.fail(new TestFailure({ message: 'broken' })), { exclusive: true }),
        );
        expect(Exit.isFailure(failed)).toBe(true);
        expect(yield* cell.current).toEqual(Option.some('v1'));
        expect(yield* cell.probation).toBe(false);
        expect(events).toEqual(['start v1', 'start v2', 'stop v1', 'stop v2', 'start v1']);
      }),
    );
  });

  it('fences exclusive acquisition until an opaque timed-out finalizer really drains', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const cell = yield* makePluginCell<string, never>({ id: 'p', exclusive: true, drainTimeoutMs: 10 });
        yield* cell.swap(Effect.acquireRelease(Effect.succeed('v1'), () => Deferred.await(gate)));
        const failed = yield* Effect.exit(cell.swap(build('v2', events)));
        expect(Exit.isFailure(failed)).toBe(true);
        expect(events).toEqual([]);
        expect(yield* cell.current).toEqual(Option.none());
        yield* Deferred.succeed(gate, undefined);
        yield* Effect.sleep(1);
        yield* cell.swap(build('v3', events));
        expect(events).toEqual(['start v3']);
      }),
    );
  });

  it('does not restore over a failed exclusive candidate still holding resources', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const cell = yield* makePluginCell<string, Error>({ id: 'p', exclusive: true, drainTimeoutMs: 10 });
        yield* cell.swap(build('v1', events));
        const candidate = Effect.andThen(
          Effect.acquireRelease(Effect.void, () => Deferred.await(gate)),
          Effect.fail(new TestFailure({ message: 'broken' })),
        );
        expect(Exit.isFailure(yield* Effect.exit(cell.swap(candidate)))).toBe(true);
        expect(yield* cell.current).toEqual(Option.none());
        expect(events).toEqual(['start v1', 'stop v1']);
        yield* Deferred.succeed(gate, undefined);
      }),
    );
  });

  it('without requireConfirm every started build counts as confirmed', async () => {
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'p' });
        yield* cell.swap(build('v1', events));
        expect(yield* cell.probation).toBe(false);
        expect(Exit.isFailure(yield* Effect.exit(cell.rollback()))).toBe(true);
      }),
    );
  });

  it('stop awaits every asynchronous retirement', async () => {
    const events: string[] = [];
    const gate = await Effect.runPromise(Deferred.make<void>());
    await run(
      Effect.gen(function* () {
        const cell = yield* makePluginCell<string, never>({ id: 'p', asyncRetire: true });
        yield* cell.swap(
          Effect.acquireRelease(Effect.succeed('slow'), () =>
            Deferred.await(gate).pipe(Effect.tap(() => Effect.sync(() => void events.push('stop slow')))),
          ),
        );
        yield* cell.swap(build('v2', events));
        expect(events).not.toContain('stop slow');
        yield* Deferred.succeed(gate, undefined);
        yield* cell.stop;
        expect(events).toContain('stop slow');
        expect(events).toContain('stop v2');
      }),
    );
  });
});
