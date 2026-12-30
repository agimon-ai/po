import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { BrowserLifecycleError } from '../../src/dataTypes/BrowserLifecycleError.js';
import { BrowserLifecycle, BrowserLifecycleLive, makeBrowserLifecycle } from '../../src/services/BrowserLifecycle.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('BrowserLifecycle', () => {
  it('enforces explicit generation state machine transitions and rejects invalid ones', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const gen = lifecycle.reserveSync<{ id: string }>({ key: 'env-a:default', browserId: 'browser-env-a-default' });

    expect(gen.state()).toBe('Reserved');
    expect(gen.isCurrent()).toBe(true);
    expect(() => gen.markReady({ id: 'nope' })).not.toThrow();
    expect(gen.markReady({ id: 'nope' })).toBe(false);

    gen.beginLaunch();
    expect(gen.state()).toBe('Launching');

    expect(gen.markReady({ id: 'b1' })).toBe(true);
    expect(gen.state()).toBe('Ready');
    expect(() => gen.beginLaunch()).toThrow(BrowserLifecycleError);

    expect(gen.beginClose()).toBe(true);
    expect(gen.state()).toBe('Closing');

    gen.markClosed();
    expect(gen.state()).toBe('Closed');
    expect(gen.isCurrent()).toBe(false);
    expect(lifecycle.getByKeySync('env-a:default')).toBeUndefined();
    expect(lifecycle.getByBrowserIdSync('browser-env-a-default')).toBeUndefined();

    const snap = await Effect.runPromise(lifecycle.snapshot);
    expect(snap.closed).toBe(1);
    expect(snap.activeKeys).toBe(0);
    expect(snap.activeBrowserIds).toBe(0);
  });

  it('coalesces 100 concurrent equivalent launches into exactly 1 launch', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const gate = deferred<{ id: string }>();
    const launcher = vi.fn(() => gate.promise);

    const waiters = Array.from({ length: 100 }, () =>
      lifecycle.coalesceLaunchPromise({ key: 'env-a:shared-extension' }, launcher),
    );

    expect(launcher).toHaveBeenCalledTimes(1);
    expect(lifecycle.snapshotSync().launching).toBe(1);
    expect(lifecycle.snapshotSync().pinned).toBe(1);

    const instance = { id: 'single-browser' };
    gate.resolve(instance);

    const results = await Promise.all(waiters);
    expect(results).toHaveLength(100);
    expect(results.every((r) => r === instance)).toBe(true);
    expect(launcher).toHaveBeenCalledTimes(1);
    expect(lifecycle.snapshotSync().ready).toBe(1);
    expect(lifecycle.snapshotSync().pinned).toBe(0);
  });

  it('retries cleanly after a failed launch with a new generation', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const seenGenerations: number[] = [];
    let attempt = 0;

    const runLaunch = async (handle: { generation: number }) => {
      seenGenerations.push(handle.generation);
      attempt++;
      if (attempt === 1) {
        throw new Error('transient launch failure');
      }
      return { id: `ok-${attempt}` };
    };

    const firstWave = Array.from({ length: 10 }, () =>
      lifecycle.coalesceLaunchPromise({ key: 'env-a:flaky' }, runLaunch).catch((e) => e),
    );
    const firstResults = await Promise.all(firstWave);
    expect(firstResults.every((r) => r instanceof Error && r.message === 'transient launch failure')).toBe(true);
    expect(lifecycle.snapshotSync().failed).toBe(1);
    expect(lifecycle.snapshotSync().activeKeys).toBe(0);

    const retried = await lifecycle.coalesceLaunchPromise({ key: 'env-a:flaky' }, runLaunch);
    expect(retried).toEqual({ id: 'ok-2' });
    expect(seenGenerations).toHaveLength(2);
    expect(seenGenerations[1]).toBeGreaterThan(seenGenerations[0]);
    expect(lifecycle.snapshotSync().ready).toBe(1);
  });

  it('does not hold a lock over external waits and isolates distinct keys/environments', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const envAGate = deferred<{ env: string }>();

    const envAPromise = lifecycle.coalesceLaunchPromise({ key: 'env-a:default' }, () => envAGate.promise);
    // env-b must complete immediately even while env-a is stuck in external launch await.
    const envBResult = await lifecycle.coalesceLaunchPromise({ key: 'env-b:default' }, async () => ({ env: 'b' }));
    expect(envBResult).toEqual({ env: 'b' });

    envAGate.resolve({ env: 'a' });
    expect(await envAPromise).toEqual({ env: 'a' });
    expect(lifecycle.snapshotSync().activeKeys).toBe(2);
  });

  it('isolates an individual waiter abort without cancelling the shared launch', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const gate = deferred<{ id: string }>();
    const launcher = vi.fn(() => gate.promise);
    const controller = new AbortController();

    const abortedWaiter = lifecycle.coalesceLaunchPromise({ key: 'env-a:shared', signal: controller.signal }, launcher);
    const survivors = Array.from({ length: 5 }, () =>
      lifecycle.coalesceLaunchPromise({ key: 'env-a:shared' }, launcher),
    );

    controller.abort(new Error('caller cancelled'));
    await expect(abortedWaiter).rejects.toMatchObject({ reason: 'aborted' });

    gate.resolve({ id: 'shared-ok' });
    const results = await Promise.all(survivors);
    expect(results).toHaveLength(5);
    expect(results.every((r) => r.id === 'shared-ok')).toBe(true);
    expect(launcher).toHaveBeenCalledTimes(1);
  });

  it('cleans up late results after cancellation and never publishes into a replacement generation', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const lateGate = deferred<{ id: string }>();
    const cleanedUp: string[] = [];

    const first = lifecycle.coalesceLaunchPromise(
      {
        key: 'env-a:cancel-test',
        onLateResult: async (val) => {
          cleanedUp.push(val.id);
        },
      },
      () => lateGate.promise,
    );

    expect(lifecycle.cancelKeySync('env-a:cancel-test', new Error('cancelled by test'))).toBe(true);
    expect(lifecycle.snapshotSync().pinned).toBe(1);

    lateGate.resolve({ id: 'stale-browser' });
    await expect(first).rejects.toThrow('cancelled by test');
    await lifecycle.awaitPinned();

    expect(cleanedUp).toEqual(['stale-browser']);
    expect(lifecycle.snapshotSync().activeKeys).toBe(0);
    expect(lifecycle.snapshotSync().pinned).toBe(0);

    const replacement = await lifecycle.coalesceLaunchPromise({ key: 'env-a:cancel-test' }, async () => ({
      id: 'fresh-browser',
    }));
    expect(replacement).toEqual({ id: 'fresh-browser' });
  });

  it('quarantines failed close and fences stale confirmations against replacement generations', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const gen1 = lifecycle.reserveSync({ key: 'env-a:p1', browserId: 'b-p1' });
    gen1.beginLaunch();
    gen1.markReady();

    await expect(
      lifecycle.closeGenerationPromise(gen1.generation, async () => {
        throw new Error('process still alive');
      }),
    ).rejects.toThrow('process still alive');

    expect(gen1.state()).toBe('Quarantined');
    expect(lifecycle.snapshotSync().quarantined).toBe(1);
    expect(() => lifecycle.reserveSync({ key: 'env-a:p1' })).toThrow(BrowserLifecycleError);

    // Retry close is allowed from Quarantined without throwing invalid-transition.
    expect(gen1.beginClose()).toBe(true);
    expect(gen1.state()).toBe('Quarantined');

    expect(lifecycle.confirmTerminatedSync(gen1.generation)).toBe(true);
    expect(gen1.state()).toBe('Closed');
    expect(lifecycle.snapshotSync().quarantined).toBe(0);

    // Allocate replacement generation with same key & browserId.
    const gen2 = lifecycle.reserveSync({ key: 'env-a:p1', browserId: 'b-p1' });
    gen2.beginLaunch();
    gen2.markReady();

    // Stale confirmation on gen1 must NOT affect gen2.
    expect(gen1.confirmTerminated()).toBe(false);
    expect(gen2.isCurrent()).toBe(true);
    expect(lifecycle.getByKeySync('env-a:p1')?.generation).toBe(gen2.generation);
  });

  it('coalesces concurrent close calls on the same generation', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const gen = lifecycle.reserveSync({ key: 'env-a:close-coalesce' });
    gen.beginLaunch();
    gen.markReady();

    const gate = deferred<void>();
    const closeFn = vi.fn(() => gate.promise);

    const closes = Array.from({ length: 10 }, () => lifecycle.closeGenerationPromise(gen.generation, closeFn));
    expect(closeFn).toHaveBeenCalledTimes(1);

    gate.resolve();
    await Promise.all(closes);
    expect(gen.state()).toBe('Closed');
    expect(closeFn).toHaveBeenCalledTimes(1);
  });

  it('fences admission during shutdown and permanently seals after dispose', async () => {
    const lifecycle = await Effect.runPromise(makeBrowserLifecycle());
    const gate = deferred<string>();

    const inFlight = lifecycle.coalesceLaunchPromise({ key: 'env-a:shutdown' }, () => gate.promise);
    lifecycle.beginShutdownSync();

    await expect(
      lifecycle.coalesceLaunchPromise({ key: 'env-a:after-shutdown' }, async () => 'nope'),
    ).rejects.toMatchObject({ reason: 'shutting-down' });

    gate.resolve('drained-during-shutdown');
    expect(await inFlight).toBe('drained-during-shutdown');
    await lifecycle.awaitPinned();

    lifecycle.endShutdownSync();
    expect(await lifecycle.coalesceLaunchPromise({ key: 'env-a:reopened' }, async () => 'ok')).toBe('ok');

    lifecycle.markDisposedSync();
    lifecycle.endShutdownSync();
    await expect(
      lifecycle.coalesceLaunchPromise({ key: 'env-a:after-dispose' }, async () => 'nope'),
    ).rejects.toMatchObject({ reason: 'disposed' });
  });

  it('works as an Effect Context.Service via BrowserLifecycleLive', async () => {
    const program = Effect.gen(function* () {
      const lifecycle = yield* BrowserLifecycle;
      const value = yield* lifecycle.coalesceLaunch({ key: 'env-live:test' }, () => Effect.succeed('ready'));
      const snap = yield* lifecycle.snapshot;
      return { value, snap };
    }).pipe(Effect.provide(BrowserLifecycleLive));

    const result = await Effect.runPromise(program);
    expect(result.value).toBe('ready');
    expect(result.snap.ready).toBe(1);
  });
});
