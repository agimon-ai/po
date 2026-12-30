import { Context, Deferred, Effect, Exit, Fiber } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { DiSharedPool, type DiLayerMetadata, type DiResourceOwner } from '../../../src/services/diSharedPool';

const baseOwner = (overrides: Partial<DiResourceOwner> = {}): DiResourceOwner => ({
  effectiveBuildIdentity: 'build-1',
  moduleInstanceToken: Symbol('mod'),
  pluginPackageName: 'plugin-a',
  scopeId: 'host',
  ...overrides,
});

const baseMetadata = (overrides: Partial<DiLayerMetadata> = {}): DiLayerMetadata => ({
  effectiveBuildIdentity: 'build-1',
  moduleInstanceToken: Symbol('mod'),
  ownerScopeId: 'host',
  ownerGenerationId: 1,
  nodeKey: 'node-a',
  dependencyFingerprint: 'fp-1',
  authorityKey: 'auth-1',
  coveredLevels: ['host'],
  stopFirst: false,
  ...overrides,
});

describe('DiSharedPool', () => {
  it('shares one creation across concurrent Effect fibers until exact last releaseEffect', async () => {
    const pool = new DiSharedPool();
    const owner = baseOwner();
    const create = vi.fn(async () => ({ id: 'res' }));
    const dispose = vi.fn();

    await Effect.runPromise(
      Effect.gen(function* () {
        const leases = yield* Effect.all(
          [
            pool.acquireEffect({ ...owner, scopeId: 's1' }, 'k', create, dispose),
            pool.acquireEffect({ ...owner, scopeId: 's2' }, 'k', create, dispose),
            pool.acquireEffect({ ...owner, scopeId: 's3' }, 'k', create, dispose),
          ],
          { concurrency: 'unbounded' },
        );
        expect(create).toHaveBeenCalledTimes(1);
        expect(leases[1].value).toBe(leases[0].value);
        expect(leases[2].value).toBe(leases[0].value);

        yield* leases[1].releaseEffect;
        yield* leases[1].releaseEffect;
        yield* leases[2].releaseEffect;
        expect(dispose).not.toHaveBeenCalled();
        expect(pool.resourceCount).toBe(1);

        yield* leases[0].releaseEffect;
        yield* leases[0].releaseEffect;
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledWith(leases[0].value);
        expect(pool.resourceCount).toBe(0);
      }),
    );
  });

  it('handles interrupted joiner without leaking holders or disposing a shared resource early', async () => {
    const pool = new DiSharedPool();
    const owner = baseOwner();
    const started = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    const dispose = vi.fn();

    await Effect.runPromise(
      Effect.gen(function* () {
        const create = () =>
          Effect.runPromise(
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return { token: 'shared' };
            }),
          );

        const first = yield* Effect.forkChild(pool.acquireEffect(owner, 'k', create, dispose));
        yield* Deferred.await(started);

        const second = yield* Effect.forkChild(pool.acquireEffect(owner, 'k', create, dispose));
        yield* Effect.yieldNow;
        const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(second));
        yield* Effect.yieldNow;

        yield* Deferred.succeed(gate, undefined);
        const secondExit = yield* Fiber.await(second);
        yield* Fiber.await(interruptFiber);
        expect(Exit.isFailure(secondExit)).toBe(true);

        const lease = yield* Fiber.join(first);
        expect(dispose).not.toHaveBeenCalled();
        expect(pool.resourceCount).toBe(1);

        yield* lease.releaseEffect;
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledWith(lease.value);
        expect(pool.resourceCount).toBe(0);
      }),
    );
  });

  it('disposes the created resource when the sole acquiring fiber is interrupted in flight', async () => {
    const pool = new DiSharedPool();
    const owner = baseOwner();
    const started = Deferred.makeUnsafe<void>();
    const gate = Deferred.makeUnsafe<void>();
    const dispose = vi.fn();

    await Effect.runPromise(
      Effect.gen(function* () {
        const create = () =>
          Effect.runPromise(
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return { token: 'sole' };
            }),
          );

        const fiber = yield* Effect.forkChild(pool.acquireEffect(owner, 'k', create, dispose));
        yield* Deferred.await(started);

        const interrupter = yield* Effect.forkChild(Fiber.interrupt(fiber));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate, undefined);

        const exit = yield* Fiber.await(fiber);
        yield* Fiber.await(interrupter);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledWith({ token: 'sole' });
        expect(pool.resourceCount).toBe(0);
      }),
    );
  });

  it('keeps a shared resource alive when one caller is cancelled after creation settles', async () => {
    const pool = new DiSharedPool();
    const owner = baseOwner();
    const controller = new AbortController();
    const dispose = vi.fn();

    const cancelled = pool.acquire({ ...owner, signal: controller.signal }, 'k', async () => ({ id: 1 }), dispose);
    const survivor = pool.acquire(owner, 'k', async () => ({ id: 2 }), dispose);
    controller.abort();

    await expect(cancelled).rejects.toThrow();
    const lease = await survivor;
    expect(lease.value).toEqual({ id: 1 });
    expect(dispose).not.toHaveBeenCalled();
    expect(pool.resourceCount).toBe(1);

    await lease.release();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledWith({ id: 1 });
    expect(pool.resourceCount).toBe(0);
  });

  it('evicts failed creates for all concurrent waiters and allows retry', async () => {
    const pool = new DiSharedPool();
    const owner = baseOwner();
    let attempt = 0;
    const create = vi.fn(async () => {
      attempt++;
      if (attempt === 1) throw new Error('boom');
      return { ok: true };
    });

    const results = await Promise.allSettled([pool.acquire(owner, 'k', create), pool.acquire(owner, 'k', create)]);
    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('rejected');
    expect(create).toHaveBeenCalledTimes(1);
    expect(pool.resourceCount).toBe(0);

    const lease = await pool.acquire(owner, 'k', create);
    expect(lease.value).toEqual({ ok: true });
    expect(create).toHaveBeenCalledTimes(2);
    await lease.release();
    expect(pool.resourceCount).toBe(0);
  });

  it('enforces synchronous held reservation lifecycle transitions and incarnation fencing', () => {
    const pool = new DiSharedPool();
    const inc1 = Symbol('inc-1');
    const inc2 = Symbol('inc-2');
    const meta = baseMetadata({ ownerIncarnation: inc1 });
    const reservation = pool.reserve(meta);

    expect(() => pool.reserve(meta)).toThrow('Duplicate held generation');
    expect(() => pool.reserve({ ...meta, ownerGenerationId: 2, stopFirst: true })).toThrow(
      'Exclusive generation still held',
    );
    expect(pool.inspect(meta)?.state).toBe('provisional');
    expect(() => pool.inspect(meta)?.context).toThrow('Layer not built');
    expect(() => pool.borrow(meta, 'early')).toThrow('Unavailable generation');
    expect(() => reservation.commit()).toThrow('Invalid layer commit');
    expect(() => reservation.finish()).toThrow('Generation still live');

    const ctx = Context.empty() as Context.Context<never>;
    reservation.publish(ctx);
    expect(() => reservation.publish(ctx)).toThrow('Invalid layer publication');
    reservation.commit();
    expect(() => reservation.commit()).toThrow('Invalid layer commit');
    expect(pool.inspect(meta)?.state).toBe('committed');
    expect(pool.inspect({ ...meta, ownerIncarnation: inc2 })).toBeUndefined();

    const lease = pool.borrow(meta, 'h1');
    expect(pool.inspect(meta)?.activeLeaseCount).toBe(1);
    expect(pool.inspect(meta)?.structuralLeaseHolders.size).toBe(1);

    // retire marks state as retiring even though a structural lease is still held
    expect(() => reservation.retire()).toThrow('Structural leases still held');
    expect(pool.inspect(meta)?.state).toBe('retiring');
    expect(() => pool.borrow(meta, 'h2')).toThrow('Unavailable generation');
    expect(() => reservation.finish()).toThrow('Generation still live');

    lease.release();
    expect(pool.inspect(meta)?.activeLeaseCount).toBe(0);
    reservation.finish();
    expect(pool.heldCount).toBe(0);
  });

  it('rejects invalid resource keys and missing authority before creating an entry', async () => {
    const pool = new DiSharedPool();
    const owner = baseOwner();
    const create = vi.fn(() => 1);

    await expect(pool.acquire(owner, ['bad', Number.NaN], create)).rejects.toThrow('Invalid resource key');
    await expect(pool.acquire(owner, 'k', create, undefined, { scope: 'authority' })).rejects.toThrow(
      'Missing resource authority',
    );
    expect(create).not.toHaveBeenCalled();
    expect(pool.resourceCount).toBe(0);
  });

  it('propagates dispose errors without leaving the resource entry registered', async () => {
    const pool = new DiSharedPool();
    const owner = baseOwner();
    const lease = await pool.acquire(
      owner,
      'k',
      () => 'v',
      () => {
        throw new Error('dispose-failed');
      },
    );

    await expect(lease.release()).rejects.toThrow('dispose-failed');
    expect(pool.resourceCount).toBe(0);
  });
});
