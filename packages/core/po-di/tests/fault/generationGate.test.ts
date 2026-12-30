import { AsyncLocalStorage } from 'node:async_hooks';

import { Deferred, Effect, Exit, Fiber, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it, vi } from 'vitest';

import { DiReadyLeaseError, DiReloadingError } from '../../src/dataTypes/diGenerationGateErrors';
import {
  awaitDiPreEntry,
  DiPreEntryBarrier,
  acquireDiReadyLease,
  DiGenerationGate,
  makeDiGenerationIdentity,
  sameDiGenerationIdentity,
  type DiInvocationContext,
} from '../../src/services/diGenerationGate';

function setup() {
  const storage = new AsyncLocalStorage<DiInvocationContext | undefined>();
  const carrier = { run: storage.run.bind(storage), current: () => storage.getStore() };
  const gate = (generationId: number) => new DiGenerationGate({ carrier, generationId, leaseDrainMs: 100 });
  return { consumer: gate(1), provider: gate(2), carrier };
}

it('consumes only the matching outer activation across await, not nested or concurrent requests', async () => {
  const { consumer, provider, carrier } = setup();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const classify = (_: AbortSignal, kind: string) => kind;
  const lifetime = provider.activate('one', async () => {
    const signal = AbortSignal.any([provider.activationSignal, new AbortController().signal]);
    await ready;
    expect(await consumer.invoke(classify)).toBe('request');
    await provider.invoke(
      async (_, kind) => {
        expect(kind).toBe('electedHost');
        expect(provider.classACount).toBe(0);
        expect(carrier.current()).toBeUndefined();
        await Promise.resolve();
        expect(await provider.invoke(classify)).toBe('request');
      },
      { signal },
    );
    expect(await provider.invoke(classify)).toBe('request');
  });
  expect(await provider.invoke(classify)).toBe('request');
  release();
  await lifetime;
});

it('pins once through outer streaming release and stops B1 before B2', async () => {
  const { consumer, provider } = setup();
  const stream = consumer.admitRequest()!;
  await stream.run(() =>
    consumer.invoke(() => {
      expect(provider.admitBorrow()).toBe(true);
      expect(provider.admitBorrow()).toBe(true);
    }),
  );
  expect(provider.borrowLeaseCount).toBe(1);
  const background = await provider.invoke((signal) => signal, { classification: 'background' });
  const retirement = provider.retire();
  expect(background.aborted).toBe(true);
  expect(provider.activationSignal.aborted).toBe(false);
  expect(stream.run(() => provider.isPinnedByActiveBorrowLease())).toBe(true);
  expect(await consumer.invoke(() => provider.admitBorrow())).toBe(false);
  await expect(provider.invoke(() => 0)).rejects.toBeInstanceOf(DiReloadingError);
  stream.release();
  stream.release();
  await retirement;
  expect(provider.borrowLeaseCount).toBe(0);
  expect(provider.activationSignal.aborted).toBe(true);
});

it('revocation interrupts a borrowed request and both drains without waiting for release', async () => {
  const { consumer, provider } = setup();
  const stream = consumer.admitRequest()!;
  stream.run(() => provider.admitBorrow());
  const handoff = provider.drainBorrows(100);
  const retiring = provider.retire();
  provider.revoke('auth_revoked');
  expect(stream.signal.reason).toBe('auth_revoked');
  expect(provider.activationSignal.aborted).toBe(true);
  expect(stream.run(() => provider.admitBorrow())).toBe(false);
  await Promise.all([handoff, retiring]);
  stream.release();
});

it('bounds handoff without aborting the request before physical retirement', async () => {
  vi.useFakeTimers();
  try {
    const { consumer, provider } = setup();
    const stream = consumer.admitRequest()!;
    stream.run(() => provider.admitBorrow());
    const handoff = provider.drainBorrows(20);
    const retirement = provider.drain(100);
    await vi.advanceTimersByTimeAsync(20);
    await handoff;
    expect(stream.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(80);
    expect(await retirement).toEqual({ drained: false, abandoned: 1 });
    expect(stream.signal.aborted).toBe(true);
    stream.release();
  } finally {
    vi.useRealTimers();
  }
});

it('releases on pre-abort and thrown callbacks', async () => {
  const { consumer, provider } = setup();
  const operation = vi.fn();
  await expect(consumer.invoke(operation, { signal: AbortSignal.abort('cancel') })).rejects.toBe('cancel');
  expect(operation).not.toHaveBeenCalled();
  await expect(
    consumer.invoke(() => {
      provider.admitBorrow();
      throw new Error('fault');
    }),
  ).rejects.toThrow('fault');
  expect(consumer.classACount).toBe(0);
  expect(provider.borrowLeaseCount).toBe(0);
});

it('drains request and provider pins independently before stopping an activation', async () => {
  const { consumer, provider } = setup();
  const direct = provider.admitRequest()!;
  const borrowed = consumer.admitRequest()!;
  borrowed.run(() => provider.admitBorrow());
  const retirement = provider.retire();
  expect(provider.retire()).toBe(retirement);
  borrowed.release();
  await provider.drainBorrows(10);
  expect(provider.activationSignal.aborted).toBe(false);
  expect(provider.classACount).toBe(1);
  direct.release();
  await retirement;
  expect(provider.activationSignal.aborted).toBe(true);
});

it('rejects late access from a retained request context after release', async () => {
  const { consumer, provider } = setup();
  const request = consumer.admitRequest()!;
  const late = request.run(async () => {
    await Promise.resolve();
    expect(provider.admitBorrow()).toBe(false);
    expect(provider.admitRequest()).toBeUndefined();
  });
  request.release();
  await late;
});

it('wakes pending drains when a shorter drain forces retirement without releasing the reader', async () => {
  vi.useFakeTimers();
  try {
    const { consumer, provider } = setup();
    const request = consumer.admitRequest()!;
    request.run(() => provider.admitBorrow());
    const handoff = provider.drainBorrows(100);
    const retirement = provider.retire();
    const forced = provider.drain(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all([handoff, retirement, forced]);
    expect(provider.borrowLeaseCount).toBe(1);
    request.release();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps concurrent cancellation and cleanup failure visible and releases every pin', async () => {
  const { consumer, provider, carrier } = setup();
  const controller = new AbortController();
  const cleanup = new Error('cleanup');
  const operation = consumer.invoke(
    async (signal) => {
      provider.admitBorrow();
      const context = carrier.current();
      if (context?.kind !== 'request') throw Error('missing request');
      context.scope.onRelease(() => {
        throw cleanup;
      });
      await Promise.resolve();
      signal.throwIfAborted();
    },
    { signal: controller.signal },
  );
  controller.abort(new Error('cancel'));
  await expect(operation).rejects.toMatchObject({ errors: [controller.signal.reason, { errors: [cleanup] }] });
  expect(consumer.classACount + provider.borrowLeaseCount).toBe(0);
});

it('isolates compound generation identities when two nodes share the same numeric generationId', async () => {
  const storage = new AsyncLocalStorage<DiInvocationContext | undefined>();
  const carrier = { run: storage.run.bind(storage), current: () => storage.getStore() };
  const nodeA = new DiGenerationGate({
    carrier,
    scopeId: 'session:1',
    nodeKey: 'plugin-a',
    generationId: 7,
    leaseDrainMs: 100,
  });
  const nodeB = new DiGenerationGate({
    carrier,
    scopeId: 'session:1',
    nodeKey: 'plugin-b',
    generationId: 7,
    leaseDrainMs: 100,
  });
  const nodeAReplaced = new DiGenerationGate({
    carrier,
    scopeId: 'session:1',
    nodeKey: 'plugin-a',
    generationId: 7,
    leaseDrainMs: 100,
  });

  expect(sameDiGenerationIdentity(nodeA.identity, nodeB.identity)).toBe(false);
  expect(sameDiGenerationIdentity(nodeA.identity, nodeAReplaced.identity)).toBe(false);

  const classify = (_: AbortSignal, kind: string) => kind;
  await nodeA.activate('a-boot', async () => {
    // Different node with identical numeric generationId must NOT consume nodeA's electedHost activation.
    expect(await nodeB.invoke(classify)).toBe('request');
    // Distinct incarnation of the same (scopeId, nodeKey, generationId) must NOT consume nodeA's activation.
    expect(await nodeAReplaced.invoke(classify)).toBe('request');
    // Only the exact owning gate instance consumes its own activation once.
    expect(await nodeA.invoke(classify)).toBe('electedHost');
    expect(await nodeA.invoke(classify)).toBe('request');
  });
  expect(nodeA.classACount + nodeB.classACount + nodeAReplaced.classACount).toBe(0);
});

it('acquires DiReadyLease atomically, deduplicates diamonds, and releases unconditionally', async () => {
  const { consumer, provider } = setup();
  const providerIdentity = provider.identity;
  const consumerIdentity = consumer.identity;

  const program = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const lease = yield* acquireDiReadyLease({
      scopeId: 'session:1',
      nodeKey: 'op',
      placementKey: 'p1',
      expectedPlacementKey: 'p1',
      environmentRevision: 3,
      expectedEnvironmentRevision: 3,
      closure: [
        { identity: providerIdentity, gate: provider },
        { identity: consumerIdentity, gate: consumer },
        { identity: providerIdentity, gate: provider },
      ],
    }).pipe(Scope.provide(scope));

    expect(lease.identities).toHaveLength(2);
    expect(provider.classACount).toBe(1);
    expect(consumer.classACount).toBe(1);
    expect(lease.isCurrent()).toBe(true);
    expect(lease.run(() => provider.isPinnedByActiveBorrowLease())).toBe(false);

    yield* Scope.close(scope, Exit.void);
    expect(lease.active).toBe(false);
    expect(lease.isCurrent()).toBe(false);
    expect(() => lease.run(() => 1)).toThrow(DiReadyLeaseError);
  });

  await Effect.runPromise(program);
  expect(provider.classACount + consumer.classACount).toBe(0);
});

it('rejects DiReadyLease without pinning any member on partial failure, mismatch, or validateTx rejection', async () => {
  const { consumer, provider } = setup();
  provider.closeAdmission();

  // One retiring member rejects the whole closure with zero leaked pins on open members.
  const retiringExit = await Effect.runPromiseExit(
    Effect.scoped(
      acquireDiReadyLease({
        scopeId: 's',
        nodeKey: 'op',
        closure: [
          { identity: consumer.identity, gate: consumer },
          { identity: provider.identity, gate: provider },
        ],
      }),
    ),
  );
  expect(Exit.isFailure(retiringExit)).toBe(true);
  expect(consumer.classACount + provider.classACount).toBe(0);

  // Stale identity rejects before pinning.
  const stale = makeDiGenerationIdentity({
    scopeId: consumer.identity.scopeId,
    nodeKey: consumer.identity.nodeKey,
    generationId: consumer.identity.generationId,
    incarnation: consumer.identity.incarnation + 99,
  });
  const staleExit = await Effect.runPromiseExit(
    Effect.scoped(
      acquireDiReadyLease({
        scopeId: 's',
        nodeKey: 'op',
        closure: [{ identity: stale, gate: consumer }],
      }),
    ),
  );
  expect(Exit.isFailure(staleExit)).toBe(true);
  expect(consumer.classACount).toBe(0);

  // Placement / environment revision mismatch and validateTx failure leave zero pins.
  const envExit = await Effect.runPromiseExit(
    Effect.scoped(
      acquireDiReadyLease({
        scopeId: 's',
        nodeKey: 'op',
        placementKey: 'p2',
        expectedPlacementKey: 'p1',
        closure: [{ identity: consumer.identity, gate: consumer }],
      }),
    ),
  );
  expect(Exit.isFailure(envExit)).toBe(true);
  const validateExit = await Effect.runPromiseExit(
    Effect.scoped(
      acquireDiReadyLease({
        scopeId: 's',
        nodeKey: 'op',
        closure: [{ identity: consumer.identity, gate: consumer }],
        validateTx: Effect.succeed({ ok: false, reason: 'not_ready' as const, detail: 'closure pending' }),
      }),
    ),
  );
  expect(Exit.isFailure(validateExit)).toBe(true);
  expect(consumer.classACount).toBe(0);
});

it('drains and times out via STM and Effect TestClock without polling', async () => {
  const { consumer } = setup();
  const lease = consumer.admitRequest()!;

  const timeoutProgram = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(consumer.awaitDrainedEffect(true, 250));
    yield* TestClock.adjust('250 millis');
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

  expect(await Effect.runPromise(timeoutProgram)).toEqual({ drained: false, abandoned: 1 });

  const drainProgram = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(consumer.awaitDrainedEffect(true, 10_000));
    yield* Effect.sync(() => lease.release());
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

  expect(await Effect.runPromise(drainProgram)).toEqual({ drained: true, abandoned: 0 });
  expect(consumer.classACount).toBe(0);
});

it('defers pre-entry via awaitDiPreEntry with ready, abort, and TestClock timeout outcomes', async () => {
  const readyProgram = Effect.gen(function* () {
    const deferred = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(awaitDiPreEntry(Deferred.await(deferred), { timeoutMs: 5_000 }));
    yield* Deferred.succeed(deferred, undefined);
    return yield* Fiber.join(fiber);
  });
  expect(await Effect.runPromise(readyProgram)).toEqual({ _tag: 'ready' });

  const preAborted = await Effect.runPromise(
    awaitDiPreEntry(Effect.never, { timeoutMs: 5_000, signal: AbortSignal.abort('cancel') }),
  );
  expect(preAborted).toEqual({ _tag: 'aborted', reason: 'cancel' });

  const controller = new AbortController();
  const inFlightAbort = Effect.runPromise(
    awaitDiPreEntry(Effect.never, { timeoutMs: 5_000, signal: controller.signal }),
  );
  controller.abort('stop');
  expect(await inFlightAbort).toEqual({ _tag: 'aborted', reason: 'stop' });

  const timedOutProgram = Effect.gen(function* () {
    const deferred = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(awaitDiPreEntry(Deferred.await(deferred), { timeoutMs: 200 }));
    yield* TestClock.adjust('200 millis');
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));
  expect(await Effect.runPromise(timedOutProgram)).toEqual({ _tag: 'timeout' });
});

it('snapshots only currently active tickets in DiPreEntryBarrier across out-of-order settlement', async () => {
  const barrier = new DiPreEntryBarrier();
  expect(barrier.pending).toBe(false);
  const t1 = barrier.enter();
  const t2 = barrier.enter();
  expect(barrier.pending).toBe(true);
  const snapshot = barrier.snapshotTx();
  const t3 = barrier.enter();

  const waitPromise = Effect.runPromise(Effect.tx(snapshot));
  let resolved = false;
  void waitPromise.then(() => {
    resolved = true;
  });

  barrier.settle(t2);
  await Promise.resolve();
  expect(resolved).toBe(false);

  // Settling t1 completes the snapshot even though t3 (entered later) is still active.
  barrier.settle(t1);
  await waitPromise;
  expect(resolved).toBe(true);
  expect(barrier.pending).toBe(true);

  barrier.settle(t3);
  expect(barrier.pending).toBe(false);
});

it('distinguishes stale request scope from closing live provider in borrowRejectionReason', () => {
  const { consumer, provider } = setup();
  expect(provider.borrowRejectionReason()).toBe('no_request');

  const request = consumer.admitRequest()!;
  expect(request.run(() => provider.borrowRejectionReason())).toBeUndefined();

  provider.closeAdmission();
  expect(request.run(() => provider.borrowRejectionReason())).toBe('reloading');

  request.release();
  // Simulates stale ALS holding a released request scope after handoff.
  expect(
    consumer.runInScope({ active: false, signal: new AbortController().signal, onRelease: () => undefined }, () =>
      provider.borrowRejectionReason(),
    ),
  ).toBe('stale_request');

  provider.revoke('revoked');
  const fresh = consumer.admitRequest()!;
  expect(fresh.run(() => provider.borrowRejectionReason())).toBe('revoked');
  fresh.release();
});
