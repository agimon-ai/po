import { Clock, Deferred, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, expect, it, vi } from 'vitest';

import {
  DiReadiness,
  DiReadinessCell,
  isReadinessSatisfied,
  type DiDiscoveryResult,
} from '../../src/exports/readiness';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

it('follows absent and replaced providers without letting retired leases interfere', async () => {
  const barrier = new DiReadiness();
  const waiting = barrier.watchReady('catalog');
  const old = new DiReadinessCell(1);
  const release = barrier.bind('catalog', old);
  const next = new DiReadinessCell(2);
  barrier.bind('catalog', next);
  release();
  expect(await old.mount(async () => ({ status: 'ready' }), 'await-ready-before-commit')).toBe(true);
  expect(await next.mount(async () => ({ status: 'degraded', reason: 'offline' }), 'await-ready-before-commit')).toBe(
    false,
  );
  expect(await waiting).toEqual({ generationId: 2, status: 'degraded', reason: 'offline' });
});

it('shares discovery but not waiter cancellation and interrupts only on retirement', async () => {
  const started = deferred<AbortSignal>();
  const discovery = deferred<DiDiscoveryResult>();
  const cell = new DiReadinessCell(3);
  const barrier = new DiReadiness();
  barrier.bind('catalog', cell);
  expect(
    await cell.mount((signal) => {
      started.resolve(signal);
      return discovery.promise;
    }),
  ).toBe(true);
  const operation = await started.promise;
  const controller = new AbortController();
  const waiting = barrier.awaitProviderReady('catalog', { signal: controller.signal });
  controller.abort();
  expect(await waiting).toEqual({ status: 'aborted' });
  expect(operation.aborted).toBe(false);
  await cell.dispose();
  expect(operation.aborted).toBe(true);
  discovery.resolve({ status: 'ready' });
  expect(cell.read()).toBeUndefined();
});

it('keeps one deadline across handoff', async () => {
  vi.useFakeTimers();
  const barrier = new DiReadiness();
  const waiting = barrier.awaitProviderReady('catalog', { deadlineAt: Date.now() + 100 });
  vi.advanceTimersByTime(70);
  barrier.bind('catalog', new DiReadinessCell(5));
  vi.advanceTimersByTime(30);
  expect(await waiting).toEqual({ status: 'timeout' });
});

it('fails closed before publication on failure or disposal', async () => {
  const cell = new DiReadinessCell(1);
  expect(
    await cell.mount(async () => {
      throw new Error('offline');
    }, 'await-ready-before-commit'),
  ).toBe(false);
  expect(cell.read()).toMatchObject({ status: 'failed', reason: 'Error: offline' });
  const pending = new DiReadinessCell(2);
  const decision = pending.mount(() => new Promise(() => {}), 'await-ready-before-commit');
  await pending.dispose();
  expect(await decision).toBe(false);
});

it('settles pending readers across supersession even when discovery rejects with an unprintable value', async () => {
  const barrier = new DiReadiness();
  const old = new DiReadinessCell(1);
  barrier.bind('catalog', old);
  const controller = new AbortController();
  const canceled = barrier.watchReady('catalog', { signal: controller.signal });
  const waiting = barrier.watchReady('catalog');
  const next = new DiReadinessCell(2);
  barrier.bind('catalog', next);
  await old.dispose();
  controller.abort();
  expect(await canceled).toEqual({ status: 'aborted' });
  expect(
    await next.mount(async () => {
      throw Object.create(null);
    }, 'await-ready-before-commit'),
  ).toBe(false);
  expect(next.read()?.status).toBe('failed');
  expect(await waiting).toEqual({ generationId: 2, status: 'failed', reason: 'Discovery failed' });
});

it('distinguishes absent providers from explicitly withdrawn providers in STM waits', async () => {
  const program = Effect.gen(function* () {
    const barrier = new DiReadiness();
    const waiter = yield* Effect.forkChild(barrier.awaitOutcomeEffect('catalog', { deadlineAt: 1_000 }));
    yield* Effect.yieldNow;
    // Still absent; should not have returned yet.
    expect(barrier.readEntry('catalog')).toEqual({ kind: 'absent' });
    // Withdraw explicitly: waiter wakes immediately without waiting for deadline.
    yield* Effect.tx(barrier.withdrawTx('catalog', 'uninstalled', 7));
    const outcome = yield* Fiber.join(waiter);
    expect(outcome).toEqual({
      status: 'withdrawn',
      key: 'catalog',
      reason: 'uninstalled',
      generationId: 7,
    });
    // Clearing returns the key to absent (distinct from withdrawn).
    yield* Effect.tx(barrier.clearKeyTx('catalog'));
    expect(barrier.readEntry('catalog')).toEqual({ kind: 'absent' });
  });

  await Effect.runPromise(Effect.provide(program, TestClock.layer()));
});

it('keeps one absolute deadline across replacement using TestClock', async () => {
  const program = Effect.gen(function* () {
    const barrier = new DiReadiness();
    const start = yield* Clock.currentTimeMillis;
    const waiter = yield* Effect.forkChild(barrier.awaitOutcomeEffect('catalog', { deadlineAt: start + 100 }));
    yield* Effect.yieldNow;
    yield* TestClock.adjust('70 millis');
    const replacement = new DiReadinessCell(5);
    yield* Effect.tx(barrier.bindTx('catalog', replacement));
    yield* TestClock.adjust('30 millis');
    const outcome = yield* Fiber.join(waiter);
    expect(outcome).toEqual({
      status: 'timedOut',
      key: 'catalog',
      deadlineAt: start + 100,
    });
  });

  await Effect.runPromise(Effect.provide(program, TestClock.layer()));
});

it('reports superseded when expectedGenerationId does not match the committed owner', async () => {
  const barrier = new DiReadiness();
  const current = new DiReadinessCell(9);
  Effect.runSync(Effect.tx(Effect.all([barrier.bindTx('catalog', current), current.markReadyTx()])));
  const outcome = await Effect.runPromise(barrier.awaitOutcomeEffect('catalog', { expectedGenerationId: 4 }));
  expect(outcome).toEqual({
    status: 'superseded',
    key: 'catalog',
    generationId: 4,
    currentGenerationId: 9,
  });
});

it('evaluates readiness closures atomically with optional, degraded, and fast-failing mandatory rules', async () => {
  const program = Effect.gen(function* () {
    const barrier = new DiReadiness();
    const core = new DiReadinessCell(1);
    const cache = new DiReadinessCell(2);
    const telemetry = new DiReadinessCell(3);
    const gate = yield* Deferred.make<void>();

    yield* Effect.tx(
      Effect.all([
        barrier.bindTx('core', core),
        barrier.bindTx('cache', cache),
        barrier.bindTx('telemetry', telemetry),
        telemetry.markFailedTx('offline'),
      ]),
    );

    const closureFiber = yield* Effect.forkChild(
      barrier.awaitClosureEffect([
        { key: 'core' },
        { key: 'cache', allowDegraded: true },
        { key: 'telemetry', optional: true },
      ]),
    );

    yield* Effect.yieldNow;
    expect(Effect.runSync(Effect.tx(barrier.isClosureSatisfiedTx([{ key: 'core' }])))).toBe(false);

    yield* Effect.forkChild(
      Deferred.await(gate).pipe(
        Effect.andThen(Effect.tx(Effect.all([core.markReadyTx(), cache.markDegradedTx('read-only')]))),
      ),
    );
    yield* Deferred.succeed(gate, undefined);

    const result = yield* Fiber.join(closureFiber);
    expect(result.status).toBe('degraded');
    if (result.status === 'degraded') {
      expect(result.degradedKeys).toEqual(['cache']);
      expect(result.unavailableOptionalKeys).toEqual(['telemetry']);
    }

    // Disallowed degraded on a mandatory dependency fails immediately.
    const strictResult = yield* barrier.awaitClosureEffect([{ key: 'cache', allowDegraded: false }]);
    expect(strictResult.status).toBe('failed');
    if (strictResult.status === 'failed') {
      expect(strictResult.blockingKey).toBe('cache');
    }

    // Pure predicate matches degraded policy.
    expect(isReadinessSatisfied(cache.readState(), { allowDegraded: false })).toBe(false);
    expect(isReadinessSatisfied(cache.readState(), { allowDegraded: true })).toBe(true);
  });

  await Effect.runPromise(Effect.provide(program, TestClock.layer()));
});

it('fails closure wait fast on mandatory withdrawal even while siblings remain pending', async () => {
  const program = Effect.gen(function* () {
    const barrier = new DiReadiness();
    const pendingSibling = new DiReadinessCell(1);
    const mandatory = new DiReadinessCell(2);
    yield* Effect.tx(Effect.all([barrier.bindTx('sibling', pendingSibling), barrier.bindTx('mandatory', mandatory)]));

    const waiter = yield* Effect.forkChild(
      barrier.awaitClosureEffect([{ key: 'sibling' }, { key: 'mandatory' }], { deadlineAt: 10_000 }),
    );
    yield* Effect.yieldNow;
    yield* Effect.tx(barrier.withdrawTx('mandatory', 'removed', 2));
    const result = yield* Fiber.join(waiter);
    expect(result.status).toBe('withdrawn');
    if (result.status === 'withdrawn') {
      expect(result.blockingKey).toBe('mandatory');
      expect(result.missingKeys).toEqual(['mandatory']);
    }
  });

  await Effect.runPromise(Effect.provide(program, TestClock.layer()));
});

it('cancels only the aborted waiter without affecting sibling waiters or cell state', async () => {
  const barrier = new DiReadiness();
  const cell = new DiReadinessCell(4);
  barrier.bind('catalog', cell);
  const controller = new AbortController();
  const cancelled = barrier.awaitOutcomeEffect('catalog', { signal: controller.signal });
  const surviving = barrier.awaitOutcomeEffect('catalog');

  const program = Effect.gen(function* () {
    const f1 = yield* Effect.forkChild(cancelled);
    const f2 = yield* Effect.forkChild(surviving);
    yield* Effect.yieldNow;
    controller.abort();
    expect(yield* Fiber.join(f1)).toEqual({ status: 'cancelled', key: 'catalog' });
    yield* Effect.tx(cell.markReadyTx());
    expect(yield* Fiber.join(f2)).toEqual({ status: 'ready', generationId: 4, key: 'catalog' });
  });

  await Effect.runPromise(Effect.provide(program, TestClock.layer()));
});

it('owns discovery across caller interruption and refuses a second mount after disposal', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const cell = new DiReadinessCell(10);
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const discover = Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
        Effect.ensuring(Deferred.succeed(stopped, undefined)),
      );
      const caller = yield* Effect.forkChild(cell.mountEffect(discover, 'await-ready-before-commit'));
      yield* Deferred.await(started);
      yield* Fiber.interrupt(caller);
      expect(yield* Deferred.isDone(stopped)).toBe(false);
      expect(yield* cell.mountEffect(Effect.succeed({ status: 'ready' }))).toBe(false);
      yield* cell.disposeEffect();
      expect(yield* Deferred.isDone(stopped)).toBe(true);
      expect(yield* cell.mountEffect(Effect.succeed({ status: 'ready' }))).toBe(false);
      const neverMounted = new DiReadinessCell(11);
      yield* Effect.tx(neverMounted.markDisposedTx());
      expect(yield* neverMounted.mountEffect(Effect.succeed({ status: 'ready' }))).toBe(false);
    }),
  );
});
