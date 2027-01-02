import { Context, Effect, Layer } from 'effect';
import { expect, it, vi } from 'vitest';

import { DiLayerEngine, DiSharedPool, diAcquireRelease } from '../../src/exports/lifecycle';

const build = { effectiveBuildIdentity: 'b', moduleInstanceToken: Symbol(), pluginPackageName: 'p', scopeId: 'host' };
const metadata = {
  ...build,
  ownerScopeId: 'host',
  ownerGenerationId: 1,
  nodeKey: 'p',
  dependencyFingerprint: 'a',
  coveredLevels: ['host'],
  authorityKey: 'a',
  stopFirst: false,
};

it('shares one creation across levels and siblings until exact last release', async () => {
  const pool = new DiSharedPool();
  const create = vi.fn(async () => ({}));
  const dispose = vi.fn();
  const leases = await Promise.all(
    ['host', 'workspace', 's1', 's2'].map((scopeId) => pool.acquire({ ...build, scopeId }, ['x', 1], create, dispose)),
  );
  expect(create).toHaveBeenCalledTimes(1);
  for (const lease of leases.slice(1)) {
    expect(lease.value).toBe(leases[0].value);
    await lease.release();
    await lease.release();
  }
  expect(dispose).not.toHaveBeenCalled();
  await leases[0].release();
  expect(dispose).toHaveBeenCalledOnce();
  expect(pool.resourceCount).toBe(0);
});

it('isolates builds, hubs, module identities, scoped and dependency partitions', async () => {
  const pool = new DiSharedPool();
  const create = () => ({});
  const d = { contractId: 'a', scopeId: 'w', generationId: 1, structuralVersion: 0 };
  const b = { ...d, contractId: 'b' };
  const leases = await Promise.all([
    pool.acquire(build, 'k', create),
    new DiSharedPool().acquire(build, 'k', create),
    pool.acquire({ ...build, moduleInstanceToken: Symbol() }, 'k', create),
    pool.acquire({ ...build, effectiveBuildIdentity: 'c' }, 'k', create),
    pool.acquire(build, 'k', create, undefined, { scope: 'level' }),
    pool.acquire(build, 'k', create, undefined, { scope: 'authority', authorityKey: 'a' }),
    pool.acquire(build, 'k', create, undefined, { dependsOn: [b, d] }),
    pool.acquire(build, 'k', create, undefined, { dependsOn: [b, { ...d, generationId: 2 }] }),
  ]);
  expect(new Set(leases.map((l) => l.value)).size).toBe(leases.length);
  const again = await pool.acquire(build, 'k', create, undefined, { dependsOn: [d, b] });
  expect(again.value).toBe(leases[6].value);
  await again.release();
  await Promise.all(leases.map((l) => l.release()));
  expect(pool.resourceCount).toBe(0);
});

const Service = Context.Service<object>('service');

it('isolates private layers with identical identities and settles each finalizer once', async () => {
  const dispose = vi.fn();
  const layer = Layer.effect(
    Service,
    diAcquireRelease(
      Effect.sync(() => ({})),
      (value) => Effect.sync(() => dispose(value)),
    ),
  );
  const stage = () =>
    DiLayerEngine.stageIsolated({ ...metadata, stopFirst: false }, layer, { timeoutMs: 100, report: vi.fn() });
  const [a, b] = await Promise.all([stage(), stage()]);
  const first = Context.get(a.context, Service);
  const second = Context.get(b.context, Service);
  expect(first).not.toBe(second);
  a.commit();
  expect(() => a.commit()).toThrow('Invalid layer commit');
  await Promise.all([a.retire(), a.retire()]);
  expect(dispose).toHaveBeenCalledOnce();
  expect(dispose.mock.calls[0]![0]).toBe(first);
  await b.retire();
  expect(() => b.commit()).toThrow('Invalid layer commit');
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(dispose.mock.calls[1]![0]).toBe(second);
});

it('unwinds a private generation when acquisition aborts before publication', async () => {
  const controller = new AbortController();
  const released = vi.fn();
  const report = vi.fn();
  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(released));
      controller.abort();
      return yield* Effect.never;
    }),
  );
  await expect(
    DiLayerEngine.stageIsolated({ ...metadata, stopFirst: false }, layer, {
      signal: controller.signal,
      timeoutMs: 100,
      report,
    }),
  ).rejects.toThrow();
  expect(released).toHaveBeenCalledOnce();
  expect(report).not.toHaveBeenCalled();
});
it('builds fresh overlapping generations, fences exclusive replacements and tracks structural holders', async () => {
  const pool = new DiSharedPool();
  const engine = new DiLayerEngine(pool, 'host', 100, vi.fn());
  const dispose = vi.fn();
  const layer = Layer.effect(
    Service,
    diAcquireRelease(
      Effect.sync(() => ({})),
      () => Effect.sync(dispose),
    ),
  );
  const a = await engine.stage(metadata, layer);
  a.commit();
  const entry = pool.inspect(metadata)!;
  expect(entry.activeLeaseCount).toBe(0);
  const lease = pool.borrow(metadata, 'session');
  const sibling = pool.borrow(metadata, 'session');
  expect(entry.structuralLeaseHolders.size).toBe(2);
  sibling.release();
  sibling.release();
  expect(entry.activeLeaseCount).toBe(1);
  const next = { ...metadata, ownerGenerationId: 2, dependencyFingerprint: 'b' };
  await expect(engine.stage({ ...next, stopFirst: true }, layer)).rejects.toThrow('Exclusive');
  const b = await engine.stage(next, layer);
  expect(pool.inspect(next)?.state).toBe('provisional');
  expect(Context.get(a.context, Service)).not.toBe(Context.get(b.context, Service));
  b.commit();
  await expect(a.retire()).rejects.toThrow('leases');
  expect(() => pool.borrow(metadata, 'late')).toThrow('Unavailable generation');
  lease.release();
  expect(entry.structuralLeaseHolders.size).toBe(0);
  await a.retire();
  expect(engine.current('p')).toBe(b);
  await b.retire();
  await b.retire();
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(pool.heldCount).toBe(0);
});

it('interrupts acquisition and unwinds independent cleanups', async () => {
  const pool = new DiSharedPool();
  const engine = new DiLayerEngine(pool, 'host', 100, vi.fn());
  const controller = new AbortController();
  const cleanup = vi.fn();
  const layer = Layer.effect(
    Service,
    diAcquireRelease(
      Effect.andThen(
        Effect.sync(() => controller.abort()),
        Effect.never,
      ),
      () => Effect.void,
    ),
  );
  await expect(engine.stage(metadata, layer, { signal: controller.signal, cleanups: [cleanup] })).rejects.toThrow();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(pool.heldCount).toBe(0);
});

it('keeps an exclusive fence until opaque retirement settles, continuing outer stages', async () => {
  const pool = new DiSharedPool();
  const report = vi.fn();
  const engine = new DiLayerEngine(pool, 'host', 15, report);
  let resolve!: () => void;
  const wait = new Promise<void>((r) => {
    resolve = r;
  });
  const order: number[] = [];
  const layer = Layer.effect(
    Service,
    diAcquireRelease(Effect.succeed({}), () => Effect.promise(() => wait)),
  );
  const a = await engine.stage({ ...metadata, stopFirst: true }, layer, {
    cleanups: [
      () => {
        order.push(1);
      },
      () => {
        order.push(2);
      },
    ],
  });
  a.commit();
  await expect(a.retire()).rejects.toThrow('Unresolved');
  expect(order).toEqual([2, 1]);
  expect(report).toHaveBeenCalledOnce();
  expect(engine.unresolved).toHaveLength(1);
  await expect(engine.stage({ ...metadata, ownerGenerationId: 2 }, layer)).rejects.toThrow('Exclusive');
  resolve();
  await vi.waitFor(() => expect(pool.heldCount).toBe(0));
  expect(engine.unresolved).toHaveLength(0);
});

it('evicts failed creates and disposes a late acquisition after cancellation', async () => {
  const pool = new DiSharedPool();
  const controller = new AbortController();
  const dispose = vi.fn();
  await expect(
    pool.acquire(build, 'k', () => {
      throw new Error('failed');
    }),
  ).rejects.toThrow('failed');
  expect(pool.resourceCount).toBe(0);
  const late = pool.acquire({ ...build, signal: controller.signal }, 'k', () => 1, dispose);
  controller.abort();
  await expect(late).rejects.toThrow();
  expect(dispose).toHaveBeenCalledWith(1);
  expect(pool.resourceCount).toBe(0);
});

it('keeps only the current generation over 1000 swaps', async () => {
  const pool = new DiSharedPool();
  const engine = new DiLayerEngine(pool, 'host', 100, vi.fn());
  const layer = Layer.succeed(Service, {});
  for (let i = 1; i <= 1000; i++) {
    const previous = engine.current('p');
    const next = await engine.stage({ ...metadata, ownerGenerationId: i }, layer);
    next.commit();
    await previous?.retire();
    expect(pool.heldCount).toBe(1);
  }
  await engine.current('p')?.retire();
  expect(pool.heldCount).toBe(0);
});

it('coalesces concurrent retire calls onto one disposal sequence', async () => {
  const pool = new DiSharedPool();
  const engine = new DiLayerEngine(pool, 'host', 100, vi.fn());
  const dispose = vi.fn();
  const cleanup = vi.fn();
  const layer = Layer.effect(
    Service,
    diAcquireRelease(
      Effect.sync(() => ({})),
      () => Effect.sync(dispose),
    ),
  );
  const owner = await engine.stage(metadata, layer, { cleanups: [cleanup] });
  owner.commit();
  await Promise.all([owner.retire(), owner.retire(), owner.retire()]);
  expect(dispose).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(pool.heldCount).toBe(0);
});

it('reports failing cleanup stages and continues remaining outer cleanups', async () => {
  const pool = new DiSharedPool();
  const report = vi.fn();
  const engine = new DiLayerEngine(pool, 'host', 100, report);
  const order: string[] = [];
  const layer = Layer.succeed(Service, {});
  const owner = await engine.stage(metadata, layer, {
    cleanups: [
      () => {
        order.push('first');
      },
      () => {
        order.push('failing');
        throw new Error('cleanup boom');
      },
    ],
  });
  owner.commit();
  await expect(owner.retire()).rejects.toThrow('Unresolved layer retirement');
  expect(order).toEqual(['failing', 'first']);
  expect(report).toHaveBeenCalledOnce();
  expect(engine.unresolved).toHaveLength(1);
});
