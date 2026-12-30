/**
 * BrowserCapacity Unit Tests
 *
 * Tests the standalone Effect 4.2.1 scoped browser permit ledger:
 * finite process count, bounded FIFO pending queue, abort/interruption safety,
 * owner isolation, and quarantine-on-failed-close semantics.
 */

import { Data, Deferred, Effect, Exit, Fiber, Scope } from 'effect';
import { describe, expect, it } from 'vitest';

import type { BrowserCapacityError } from '../../src/dataTypes/BrowserCapacityError.js';
import {
  BrowserCapacity,
  browserCapacityLayer,
  DEFAULT_MAX_BROWSER_PENDING,
  DEFAULT_MAX_BROWSER_PROCESSES,
  makeBrowserCapacity,
} from '../../src/services/BrowserCapacity.js';

class TestBoomError extends Data.TaggedError('TestBoomError')<{ readonly message: string }> {}

describe('BrowserCapacity', () => {
  describe('configuration', () => {
    it('should apply default finite limits', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity());
      const snap = await Effect.runPromise(capacity.snapshot);

      expect(snap).toEqual({
        maxProcesses: DEFAULT_MAX_BROWSER_PROCESSES,
        maxPending: DEFAULT_MAX_BROWSER_PENDING,
        active: 0,
        quarantined: 0,
        occupied: 0,
        available: DEFAULT_MAX_BROWSER_PROCESSES,
        pending: 0,
      });
    });

    it('should reject invalid maxProcesses and maxPending values', async () => {
      for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(Effect.runPromise(makeBrowserCapacity({ maxProcesses: bad }))).rejects.toThrow(RangeError);
      }
      for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(Effect.runPromise(makeBrowserCapacity({ maxPending: bad }))).rejects.toThrow(RangeError);
      }
    });

    it('should expose service through browserCapacityLayer and Context.Service', async () => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const capacity = yield* BrowserCapacity;
          const permit = yield* capacity.acquire({ ownerId: 'owner-layer' });
          const state = yield* permit.state;
          const during = yield* capacity.snapshot;
          return { permitId: permit.id, ownerId: permit.ownerId, state, during };
        }).pipe(Effect.scoped, Effect.provide(browserCapacityLayer({ maxProcesses: 2, maxPending: 4 }))),
      );

      expect(result.ownerId).toBe('owner-layer');
      expect(result.state).toBe('active');
      expect(result.during.active).toBe(1);
      expect(result.during.available).toBe(1);
    });
  });

  describe('scoped acquire and release', () => {
    it('should release permit automatically when scope closes', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 2 }));

      const permit = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const acquired = yield* capacity.acquire({ ownerId: 'alpha' });
            expect(yield* capacity.snapshot).toMatchObject({ active: 1, available: 0, pending: 0 });
            return acquired;
          }),
        ),
      );

      expect(await Effect.runPromise(permit.state)).toBe('released');
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 0,
        available: 1,
        pending: 0,
      });
    });

    it('should release permit automatically when scoped body fails', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 0 }));

      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* () {
            yield* capacity.acquire({ ownerId: 'alpha' });
            return yield* new TestBoomError({ message: 'boom' });
          }),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 0, available: 1, pending: 0 });
    });
  });

  describe('finite capacity and bounded FIFO pending queue', () => {
    it('should grant queued waiters in FIFO order up to maxProcesses', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 3 }));
      const order: string[] = [];

      const scope1 = Scope.makeUnsafe();
      await Effect.runPromise(capacity.acquire({ ownerId: 'first' }).pipe(Effect.provideService(Scope.Scope, scope1)));

      const w1Started = Deferred.makeUnsafe<void>();
      const w2Started = Deferred.makeUnsafe<void>();

      const f1 = Effect.runFork(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Deferred.succeed(w1Started, undefined);
            yield* capacity.acquire({ ownerId: 'second' });
            order.push('second');
          }),
        ),
      );
      await Effect.runPromise(Deferred.await(w1Started));

      const f2 = Effect.runFork(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Deferred.succeed(w2Started, undefined);
            yield* capacity.acquire({ ownerId: 'third' });
            order.push('third');
          }),
        ),
      );
      await Effect.runPromise(Deferred.await(w2Started));

      // Wait until both waiters are queued (microtask yield).
      await Promise.resolve();
      await Promise.resolve();
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 1,
        available: 0,
        pending: 2,
      });

      await Effect.runPromise(Scope.close(scope1, Exit.void));
      await Effect.runPromise(Fiber.joinAll([f1, f2]));

      expect(order).toEqual(['second', 'third']);
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 0,
        available: 1,
        pending: 0,
      });
    });

    it('should fail immediately with queue-full when pending queue is saturated', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 1 }));
      const scope1 = Scope.makeUnsafe();
      await Effect.runPromise(capacity.acquire({ ownerId: 'holder' }).pipe(Effect.provideService(Scope.Scope, scope1)));

      const queuedFiber = Effect.runFork(Effect.scoped(capacity.acquire({ ownerId: 'waiter-1' })));
      await Promise.resolve();
      await Promise.resolve();

      const error: BrowserCapacityError = await Effect.runPromise(
        Effect.flip(Effect.scoped(capacity.acquire({ ownerId: 'waiter-2' }))),
      );
      expect(error._tag).toBe('BrowserCapacityError');
      expect(error.reason).toBe('queue-full');

      await Effect.runPromise(Scope.close(scope1, Exit.void));
      await Effect.runPromise(Fiber.join(queuedFiber));
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 0, available: 1, pending: 0 });
    });

    it('should reject immediately when maxPending is 0 and capacity is full', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 0 }));
      const scope1 = Scope.makeUnsafe();
      await Effect.runPromise(capacity.acquire({ ownerId: 'holder' }).pipe(Effect.provideService(Scope.Scope, scope1)));

      const error: BrowserCapacityError = await Effect.runPromise(
        Effect.flip(Effect.scoped(capacity.acquire({ ownerId: 'rejected' }))),
      );
      expect(error._tag).toBe('BrowserCapacityError');
      expect(error.reason).toBe('queue-full');

      await Effect.runPromise(Scope.close(scope1, Exit.void));
    });
  });

  describe('abort and interruption safety', () => {
    it('should fail immediately without consuming capacity when AbortSignal is already aborted', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 2 }));
      const controller = new AbortController();
      controller.abort();

      const error: BrowserCapacityError = await Effect.runPromise(
        Effect.flip(Effect.scoped(capacity.acquire({ ownerId: 'aborted-owner', signal: controller.signal }))),
      );
      expect(error._tag).toBe('BrowserCapacityError');
      expect(error.reason).toBe('aborted');
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 0, available: 1, pending: 0 });
    });

    it('should remove aborted waiter from queue and preserve capacity for subsequent waiters', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 2 }));
      const scope1 = Scope.makeUnsafe();
      await Effect.runPromise(capacity.acquire({ ownerId: 'holder' }).pipe(Effect.provideService(Scope.Scope, scope1)));

      const controller = new AbortController();
      const abortedFiber = Effect.runFork(
        Effect.scoped(capacity.acquire({ ownerId: 'owner-a', signal: controller.signal })),
      );
      const survivingFiber = Effect.runFork(
        Effect.scoped(
          Effect.gen(function* () {
            const p = yield* capacity.acquire({ ownerId: 'owner-b' });
            return p.ownerId;
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 1, pending: 2 });

      controller.abort();
      const abortedExit = await Effect.runPromise(Fiber.await(abortedFiber));
      expect(Exit.isFailure(abortedExit)).toBe(true);

      expect(await Effect.runPromise(capacity.ownerSnapshot('owner-a'))).toEqual({
        ownerId: 'owner-a',
        active: 0,
        quarantined: 0,
        pending: 0,
      });
      expect(await Effect.runPromise(capacity.ownerSnapshot('owner-b'))).toEqual({
        ownerId: 'owner-b',
        active: 0,
        quarantined: 0,
        pending: 1,
      });

      await Effect.runPromise(Scope.close(scope1, Exit.void));
      expect(await Effect.runPromise(Fiber.join(survivingFiber))).toBe('owner-b');
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 0, available: 1, pending: 0 });
    });

    it('should remove interrupted fiber waiter from queue without leaking permits', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 2 }));
      const scope1 = Scope.makeUnsafe();
      await Effect.runPromise(capacity.acquire({ ownerId: 'holder' }).pipe(Effect.provideService(Scope.Scope, scope1)));

      const waiter = Effect.runFork(Effect.scoped(capacity.acquire({ ownerId: 'interrupted-owner' })));
      await Promise.resolve();
      await Promise.resolve();
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 1, pending: 1 });

      await Effect.runPromise(Fiber.interrupt(waiter));
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 1, pending: 0 });
      expect(await Effect.runPromise(capacity.ownerSnapshot('interrupted-owner'))).toEqual({
        ownerId: 'interrupted-owner',
        active: 0,
        quarantined: 0,
        pending: 0,
      });

      await Effect.runPromise(Scope.close(scope1, Exit.void));
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 0, available: 1, pending: 0 });
    });
  });

  describe('owner isolation', () => {
    it('should reject empty or whitespace ownerId', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 1 }));
      for (const badOwner of ['', '   ']) {
        const error: BrowserCapacityError = await Effect.runPromise(
          Effect.flip(Effect.scoped(capacity.acquire({ ownerId: badOwner }))),
        );
        expect(error._tag).toBe('BrowserCapacityError');
        expect(error.reason).toBe('invalid-owner');
      }
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({ active: 0, available: 1, pending: 0 });
    });

    it('should reject confirmTerminated when called with a different ownerId', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 1 }));
      const scope1 = Scope.makeUnsafe();
      const permit = await Effect.runPromise(
        capacity.acquire({ ownerId: 'owner-a' }).pipe(Effect.provideService(Scope.Scope, scope1)),
      );
      await Effect.runPromise(permit.markCloseFailed(new Error('SIGKILL pending')));
      await Effect.runPromise(Scope.close(scope1, Exit.void));

      const error: BrowserCapacityError = await Effect.runPromise(
        Effect.flip(capacity.confirmTerminated(permit.id, 'owner-b')),
      );
      expect(error._tag).toBe('BrowserCapacityError');
      expect(error.reason).toBe('owner-mismatch');

      // Slot must still be held for owner-a.
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 1,
        occupied: 1,
        available: 0,
      });

      expect(await Effect.runPromise(capacity.confirmTerminated(permit.id, 'owner-a'))).toBe(true);
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 0,
        occupied: 0,
        available: 1,
      });
    });
  });

  describe('failed close quarantine', () => {
    it('should hold capacity across scope close until termination is confirmed and then wake next waiter', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 2 }));
      let waiterAcquired = false;

      const scope1 = Scope.makeUnsafe();
      const permit = await Effect.runPromise(
        capacity.acquire({ ownerId: 'owner-a' }).pipe(Effect.provideService(Scope.Scope, scope1)),
      );

      // Simulate LIFO resource finalizer marking close failed inside scope close.
      await Effect.runPromise(Scope.addFinalizer(scope1, permit.markCloseFailed(new Error('browser close timed out'))));

      const waiterFiber = Effect.runFork(
        Effect.scoped(
          Effect.gen(function* () {
            yield* capacity.acquire({ ownerId: 'owner-b' });
            waiterAcquired = true;
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();

      await Effect.runPromise(Scope.close(scope1, Exit.void));

      // Waiter must still be blocked because close failed.
      await Promise.resolve();
      await Promise.resolve();
      expect(waiterAcquired).toBe(false);
      expect(await Effect.runPromise(permit.state)).toBe('quarantined');
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 1,
        occupied: 1,
        available: 0,
        pending: 1,
      });

      // Confirm termination releases the slot and wakes the queued waiter.
      expect(await Effect.runPromise(permit.confirmTerminated)).toBe(true);
      await Effect.runPromise(Fiber.join(waiterFiber));
      expect(waiterAcquired).toBe(true);
      expect(await Effect.runPromise(permit.state)).toBe('released');
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 0,
        occupied: 0,
        available: 1,
        pending: 0,
      });
    });

    it('should be idempotent on repeated markCloseFailed and confirmTerminated calls', async () => {
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses: 1, maxPending: 0 }));
      const scope1 = Scope.makeUnsafe();
      const permit = await Effect.runPromise(
        capacity.acquire({ ownerId: 'owner-a' }).pipe(Effect.provideService(Scope.Scope, scope1)),
      );

      // confirmTerminated while active must not release an in-use permit.
      expect(await Effect.runPromise(permit.confirmTerminated)).toBe(false);
      expect(await Effect.runPromise(permit.state)).toBe('active');

      await Effect.runPromise(permit.markCloseFailed('first'));
      await Effect.runPromise(permit.markCloseFailed('second'));
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 1,
        available: 0,
      });

      expect(await Effect.runPromise(permit.confirmTerminated)).toBe(true);
      expect(await Effect.runPromise(permit.confirmTerminated)).toBe(false);
      await Effect.runPromise(Scope.close(scope1, Exit.void));

      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        active: 0,
        quarantined: 0,
        available: 1,
        pending: 0,
      });
    });
  });

  describe('concurrency invariants', () => {
    it('should never exceed maxProcesses or leak permits across 100 overlapping operations', async () => {
      const maxProcesses = 4;
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses, maxPending: 100 }));
      let peakActive = 0;

      const tasks = Array.from({ length: 100 }, (_, i) => {
        const ownerId = `owner-${i % 7}`;
        const controller = new AbortController();
        if (i % 10 === 0) {
          controller.abort();
        }
        return Effect.scoped(
          Effect.gen(function* () {
            yield* capacity.acquire({ ownerId, signal: controller.signal });
            const snap = yield* capacity.snapshot;
            expect(snap.occupied).toBeLessThanOrEqual(maxProcesses);
            peakActive = Math.max(peakActive, snap.active);
            yield* Effect.yieldNow;
          }),
        ).pipe(Effect.ignore);
      });

      await Effect.runPromise(Effect.all(tasks, { concurrency: 'unbounded' }));

      expect(peakActive).toBeLessThanOrEqual(maxProcesses);
      expect(peakActive).toBeGreaterThan(0);
      expect(await Effect.runPromise(capacity.snapshot)).toMatchObject({
        maxProcesses,
        active: 0,
        quarantined: 0,
        occupied: 0,
        available: maxProcesses,
        pending: 0,
      });
    });

    it('should never exceed maxProcesses, orphan quarantined slots, or lose permits across 1,000 overlapping launch/cancel/close/reload cycles', async () => {
      const maxProcesses = 4;
      const owners = ['browse', 'style-system', 'canvas'] as const;
      const capacity = await Effect.runPromise(makeBrowserCapacity({ maxProcesses, maxPending: 32 }));
      let peakOccupied = 0;
      let completed = 0;
      let cancelled = 0;
      let rejected = 0;
      let quarantinedReleased = 0;

      // 10 reload waves x 100 overlapping requests = 1,000 cycles across Browse, Style System, and Canvas.
      for (let wave = 0; wave < 10; wave++) {
        const tasks = Array.from({ length: 100 }, (_, i) => {
          const cycle = wave * 100 + i;
          const ownerId = `${owners[cycle % owners.length]}-gen-${wave}`;
          const controller = new AbortController();
          const preAbort = cycle % 10 === 0;
          const midAbort = cycle % 10 === 3;
          const failClose = cycle % 17 === 0;
          if (preAbort) {
            controller.abort();
          }

          return Effect.scoped(
            Effect.gen(function* () {
              const permit = yield* capacity.acquire({ ownerId, signal: controller.signal });
              const snap = yield* capacity.snapshot;
              expect(snap.occupied).toBeLessThanOrEqual(maxProcesses);
              peakOccupied = Math.max(peakOccupied, snap.occupied);
              if (midAbort) {
                controller.abort();
              }
              yield* Effect.yieldNow;
              if (failClose) {
                yield* permit.markCloseFailed(new Error('close failed'));
                quarantinedReleased += 1;
                return permit;
              }
              completed += 1;
              return undefined;
            }),
          ).pipe(
            Effect.tap((quarantinedPermit) => (quarantinedPermit ? quarantinedPermit.confirmTerminated : Effect.void)),
            Effect.catch((error) => {
              if (error.reason === 'aborted') {
                cancelled += 1;
              } else {
                rejected += 1;
              }
              return Effect.void;
            }),
          );
        });

        await Effect.runPromise(Effect.all(tasks, { concurrency: 'unbounded' }));
        const afterWave = await Effect.runPromise(capacity.snapshot);
        expect(afterWave).toMatchObject({
          maxProcesses,
          active: 0,
          quarantined: 0,
          occupied: 0,
          available: maxProcesses,
          pending: 0,
        });
      }

      expect(peakOccupied).toBeGreaterThan(0);
      expect(peakOccupied).toBeLessThanOrEqual(maxProcesses);
      expect(completed + cancelled + rejected + quarantinedReleased).toBe(1_000);
      expect(cancelled).toBeGreaterThanOrEqual(100);
      expect(quarantinedReleased).toBeGreaterThan(0);
    });
  });
});
