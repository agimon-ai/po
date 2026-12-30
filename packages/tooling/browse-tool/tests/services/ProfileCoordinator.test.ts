import { Deferred, Effect, Exit, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';

import { ProfileCoordinatorError } from '../../src/dataTypes/profileCoordinatorErrors.js';
import {
  canonicalProfileKey,
  makeProfileCoordinator,
  ProfileCoordinator,
  profileCoordinatorLayer,
} from '../../src/services/ProfileCoordinator.js';

describe('ProfileCoordinator', () => {
  it('builds canonical collision-free partition keys', () => {
    const a = canonicalProfileKey({ profilesDir: '/profiles/root/', name: 'default', environmentId: 'env-1' });
    const b = canonicalProfileKey({ profilesDir: '/profiles/root', name: 'default', environmentId: 'env-1' });
    expect(a).toBeDefined();
    expect(a).toBe(b);

    // Distinct environments, directories, and names never collide.
    expect(canonicalProfileKey({ profilesDir: '/profiles/root', name: 'default', environmentId: 'env-2' })).not.toBe(a);
    expect(canonicalProfileKey({ profilesDir: '/profiles/other', name: 'default', environmentId: 'env-1' })).not.toBe(
      a,
    );
    expect(canonicalProfileKey({ profilesDir: '/profiles/root', name: 'other', environmentId: 'env-1' })).not.toBe(a);
    expect(canonicalProfileKey({ profilesDir: '/profiles/root', name: 'default' })).not.toBe(a);

    // Separator characters cannot forge collisions across tuple boundaries.
    expect(canonicalProfileKey({ profilesDir: '/a:b', name: 'c' })).not.toBe(
      canonicalProfileKey({ profilesDir: '/a', name: 'b:c' }),
    );
    expect(canonicalProfileKey({ profilesDir: '/', name: 'root' })).toBeDefined();
  });

  it('rejects invalid keys and options explicitly', async () => {
    expect(canonicalProfileKey({ profilesDir: '   ', name: 'work' })).toBeUndefined();
    expect(canonicalProfileKey({ profilesDir: '/profiles', name: '   ' })).toBeUndefined();
    expect(canonicalProfileKey({ profilesDir: '/profiles', name: 'work', environmentId: '  ' })).toBeUndefined();

    await expect(Effect.runPromise(makeProfileCoordinator({ maxPendingPerKey: 0 }))).rejects.toThrow(RangeError);
    await expect(Effect.runPromise(makeProfileCoordinator({ maxPendingPerKey: 1.5 }))).rejects.toThrow(RangeError);

    const coordinator = await Effect.runPromise(makeProfileCoordinator());
    const exit = await Effect.runPromiseExit(
      coordinator.withLock({ profilesDir: '', name: 'work' }, Effect.succeed('ok')),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const error = await Effect.runPromise(Effect.flip(coordinator.keyFor({ profilesDir: '/profiles', name: '' })));
    expect(error).toBeInstanceOf(ProfileCoordinatorError);
    expect(error.reason).toBe('invalid-key');
  });

  it('serializes concurrent operations on the same key in FIFO order and prunes idle keys', async () => {
    const coordinator = await Effect.runPromise(makeProfileCoordinator());
    const key = { profilesDir: '/profiles/root', name: 'work', environmentId: 'env-a' };

    let active = 0;
    let maxActive = 0;
    const order: number[] = [];

    const tasks = Array.from({ length: 25 }, (_, i) =>
      coordinator.withPromise(key, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(i);
        await new Promise((resolve) => setTimeout(resolve, i % 3 === 0 ? 5 : 1));
        active -= 1;
        return i;
      }),
    );

    const results = await Promise.all(tasks);
    expect(results).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(order).toEqual(Array.from({ length: 25 }, (_, i) => i));
    expect(maxActive).toBe(1);

    const snap = await Effect.runPromise(coordinator.snapshot);
    expect(snap.activeKeys).toBe(0);
    expect(snap.totalPending).toBe(0);
  });

  it('allows concurrent operations across isolated profiles, environments, and roots', async () => {
    const coordinator = await Effect.runPromise(makeProfileCoordinator());
    const keys = [
      { profilesDir: '/profiles/root', name: 'work', environmentId: 'env-a' },
      { profilesDir: '/profiles/root', name: 'work', environmentId: 'env-b' },
      { profilesDir: '/profiles/root', name: 'personal', environmentId: 'env-a' },
      { profilesDir: '/profiles/other', name: 'work', environmentId: 'env-a' },
    ];

    let active = 0;
    let maxActive = 0;
    const allEntered = Deferred.makeUnsafe<void>();

    await Effect.runPromise(
      Effect.forEach(
        keys,
        (key) =>
          coordinator.withLock(
            key,
            Effect.gen(function* () {
              active += 1;
              maxActive = Math.max(maxActive, active);
              if (active === keys.length) {
                yield* Deferred.succeed(allEntered, undefined);
              }
              yield* Deferred.await(allEntered);
              active -= 1;
            }),
          ),
        { concurrency: 'unbounded' },
      ),
    );

    expect(maxActive).toBe(keys.length);
    const snap = await Effect.runPromise(coordinator.snapshot);
    expect(snap.activeKeys).toBe(0);
    expect(snap.totalPending).toBe(0);
  });

  it('releases the permit on failure, preserves original errors, and recovers', async () => {
    const coordinator = await Effect.runPromise(makeProfileCoordinator());
    const key = { profilesDir: '/profiles/root', name: 'flaky' };
    const boom = new SyntaxError('corrupt profile JSON');

    await expect(
      coordinator.withPromise(key, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);

    const recovered = await coordinator.withPromise(key, async () => 'recovered');
    expect(recovered).toBe('recovered');

    const snap = await Effect.runPromise(coordinator.snapshot);
    expect(snap.activeKeys).toBe(0);
    expect(snap.totalPending).toBe(0);
  });

  it('handles queued fiber interruption cleanly without leaking permits or map entries', async () => {
    const coordinator = await Effect.runPromise(makeProfileCoordinator());
    const key = { profilesDir: '/profiles/root', name: 'interrupt-test' };

    const entered = Deferred.makeUnsafe<void>();
    const releaseFirst = Deferred.makeUnsafe<void>();

    const first = Effect.runFork(
      coordinator.withLock(
        key,
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(releaseFirst);
          return 'first';
        }),
      ),
    );

    await Effect.runPromise(Deferred.await(entered));

    let queuedRan = false;
    const queued = Effect.runFork(
      coordinator.withLock(
        key,
        Effect.sync(() => {
          queuedRan = true;
          return 'queued';
        }),
      ),
    );

    // Wait until queued waiter is registered.
    while ((await Effect.runPromise(coordinator.pendingFor(key))) < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    await Effect.runPromise(Fiber.interrupt(queued));
    expect(queuedRan).toBe(false);
    expect(await Effect.runPromise(coordinator.pendingFor(key))).toBe(1);

    await Effect.runPromise(Deferred.succeed(releaseFirst, undefined));
    expect(await Effect.runPromise(Fiber.join(first))).toBe('first');

    const after = await coordinator.withPromise(key, async () => 'after');
    expect(after).toBe('after');
    const snap = await Effect.runPromise(coordinator.snapshot);
    expect(snap.activeKeys).toBe(0);
    expect(snap.totalPending).toBe(0);
  });

  it('honors AbortSignal before acquisition and while queued', async () => {
    const coordinator = await Effect.runPromise(makeProfileCoordinator());
    const key = { profilesDir: '/profiles/root', name: 'abort-test' };

    const preAborted = new AbortController();
    preAborted.abort();
    let ran = false;
    const preError = await Effect.runPromise(
      Effect.flip(
        coordinator.withLock(
          key,
          Effect.sync(() => {
            ran = true;
          }),
          { signal: preAborted.signal },
        ),
      ),
    );
    expect(preError).toBeInstanceOf(ProfileCoordinatorError);
    expect(preError.reason).toBe('aborted');
    expect(ran).toBe(false);

    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const holder = Effect.runFork(
      coordinator.withLock(
        key,
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }),
      ),
    );
    await Effect.runPromise(Deferred.await(entered));

    const controller = new AbortController();
    let waiterRan = false;
    const waiter = Effect.runFork(
      coordinator.withLock(
        key,
        Effect.sync(() => {
          waiterRan = true;
        }),
        { signal: controller.signal },
      ),
    );
    while ((await Effect.runPromise(coordinator.pendingFor(key))) < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    controller.abort();
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(Fiber.join(holder));

    const waiterExit = await Effect.runPromise(Fiber.await(waiter));
    expect(Exit.isFailure(waiterExit)).toBe(true);
    expect(waiterRan).toBe(false);
    expect((await Effect.runPromise(coordinator.snapshot)).activeKeys).toBe(0);
  });

  it('enforces maxPendingPerKey and recovers after draining', async () => {
    const coordinator = await Effect.runPromise(makeProfileCoordinator({ maxPendingPerKey: 2 }));
    const key = { profilesDir: '/profiles/root', name: 'bounded' };

    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();

    const first = Effect.runFork(
      coordinator.withLock(
        key,
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return 'first';
        }),
      ),
    );
    await Effect.runPromise(Deferred.await(entered));

    const second = Effect.runFork(coordinator.withLock(key, Effect.succeed('second')));
    while ((await Effect.runPromise(coordinator.pendingFor(key))) < 2) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    const overflow = await Effect.runPromise(Effect.flip(coordinator.withLock(key, Effect.succeed('third'))));
    expect(overflow).toBeInstanceOf(ProfileCoordinatorError);
    expect(overflow.reason).toBe('queue-full');

    await Effect.runPromise(Deferred.succeed(release, undefined));
    expect(await Effect.runPromise(Fiber.join(first))).toBe('first');
    expect(await Effect.runPromise(Fiber.join(second))).toBe('second');

    expect(await coordinator.withPromise(key, async () => 'ok')).toBe('ok');
    expect((await Effect.runPromise(coordinator.snapshot)).activeKeys).toBe(0);
  });

  it('provides Context.Service via profileCoordinatorLayer', async () => {
    const value = await Effect.runPromise(
      Effect.gen(function* () {
        const coordinator = yield* ProfileCoordinator;
        return yield* coordinator.withLock({ profilesDir: '/root', name: 'layer-test' }, Effect.succeed(42));
      }).pipe(Effect.provide(profileCoordinatorLayer())),
    );
    expect(value).toBe(42);
  });
});
