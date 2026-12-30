import { Effect, Exit, Scope } from 'effect';
import { expect, it, vi } from 'vitest';

import {
  createBoundedResourcePool,
  createSharedResourcePool,
  scopedSessionResources,
  sessionResources,
} from '../../../src/services/sharedResources';

it('releases an acquisition that settles after its session closes', async () => {
  const session = sessionResources(createSharedResourcePool());
  let finish!: (value: string) => void;
  const opened = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const create = vi.fn(() => opened);
  const dispose = vi.fn();
  const pending = session.resources.acquire('renderer', create, dispose);
  await session.release();
  finish('renderer');
  await expect(pending).rejects.toThrow('session resources are closed');
  await expect(session.resources.acquire('renderer', create, dispose)).rejects.toThrow('session resources are closed');
  expect(create).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledExactlyOnceWith('renderer');
});

it('retries failed creation, shares one lease, and attempts all releases after failure', async () => {
  const pool = createSharedResourcePool();
  const first = sessionResources(pool);
  const second = sessionResources(pool);
  const create = vi
    .fn(() => 'renderer')
    .mockImplementationOnce(() => {
      throw new Error('could not create renderer');
    });
  const closeRenderer = vi.fn(async () => {
    throw new Error('could not close renderer');
  });
  const closeBrowser = vi.fn();
  await expect(first.resources.acquire('renderer', create, closeRenderer)).rejects.toThrow('could not create renderer');
  await second.resources.acquire('browser', () => 'browser', closeBrowser);
  await expect(
    Promise.all([
      first.resources.acquire('renderer', create, closeRenderer),
      second.resources.acquire('renderer', create, closeRenderer),
    ]),
  ).resolves.toEqual(['renderer', 'renderer']);
  expect(create).toHaveBeenCalledTimes(2);
  await first.release();
  expect(closeRenderer).not.toHaveBeenCalled();
  await expect(second.release()).rejects.toThrow('could not close renderer');
  expect(closeRenderer).toHaveBeenCalledExactlyOnceWith('renderer');
  expect(closeBrowser).toHaveBeenCalledExactlyOnceWith('browser');
});

it('retires a pending scope without disposing the surviving session’s browser', async () => {
  const pool = createSharedResourcePool();
  const first = Scope.makeUnsafe();
  const second = Scope.makeUnsafe();
  const a = await Effect.runPromise(Scope.provide(scopedSessionResources(pool), first));
  const b = await Effect.runPromise(Scope.provide(scopedSessionResources(pool), second));
  let finish!: (value: string) => void;
  const create = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const dispose = vi.fn();
  const pending = a.acquire('browser', create, dispose);
  const survivor = b.acquire('browser', create, dispose);
  await Effect.runPromise(Scope.close(first, Exit.void));
  finish('browser');
  await expect(pending).rejects.toThrow('session resources are closed');
  await expect(survivor).resolves.toBe('browser');
  expect(create).toHaveBeenCalledOnce();
  expect(dispose).not.toHaveBeenCalled();
  const renderer = vi.fn(async () => {
    throw new Error('renderer failed');
  });
  await b.acquire('renderer', () => 'renderer', renderer);
  await expect(Effect.runPromise(Scope.close(second, Exit.void))).rejects.toThrow('renderer failed');
  expect(renderer).toHaveBeenCalledBefore(dispose);
  expect(dispose).toHaveBeenCalledExactlyOnceWith('browser');
});

it('bounds pooled entries, evicts LRU idle entries, isolates keys, applies backpressure, and cancels waiters', async () => {
  const disposed: string[] = [];
  const created: string[] = [];
  const pool = createBoundedResourcePool<string>({ maxEntries: 2, idleMs: 60_000 });
  expect(pool.size).toBe(0);

  let releaseA!: () => void;
  let releaseB!: () => void;
  const holdA = pool.use(
    ['root-a', 'env-1'],
    () => {
      created.push('a');
      return 'a';
    },
    (value) => {
      disposed.push(value);
    },
    () =>
      new Promise<string>((resolve) => {
        releaseA = () => resolve('done-a');
      }),
  );
  const holdB = pool.use(
    ['root-a', 'env-2'],
    () => {
      created.push('b');
      return 'b';
    },
    (value) => {
      disposed.push(value);
    },
    () =>
      new Promise<string>((resolve) => {
        releaseB = () => resolve('done-b');
      }),
  );

  // Wait for both active entries to occupy the 2 slots.
  await Promise.resolve();
  await Promise.resolve();
  expect(pool.size).toBe(2);

  // Cancelled waiter must not hold the queue or create a third entry.
  const abort = new AbortController();
  const cancelled = pool.use(
    ['root-c', 'env-1'],
    () => 'c',
    undefined,
    async (v) => v,
    abort.signal,
  );
  abort.abort(new Error('wait cancelled'));
  await expect(cancelled).rejects.toThrow('wait cancelled');

  // Queued waiter proceeds after A finishes and evicts idle A (LRU) to create C.
  const waitingC = pool.use(
    ['root-c', 'env-1'],
    () => {
      created.push('c');
      return 'c';
    },
    (value) => {
      disposed.push(value);
    },
    async (value) => value,
  );
  releaseA();
  await expect(holdA).resolves.toBe('done-a');
  await expect(waitingC).resolves.toBe('c');
  expect(disposed).toEqual(['a']);

  releaseB();
  await expect(holdB).resolves.toBe('done-b');
  expect(created).toEqual(['a', 'b', 'c']);
  await pool.close();
  expect(disposed).toEqual(['a', 'c', 'b']);
  await expect(
    pool.use(
      ['root-a', 'env-1'],
      () => 'x',
      undefined,
      async (v) => v,
    ),
  ).rejects.toThrow('closed');
});

it('disposes idle entries after idleMs and drains active work on close', async () => {
  vi.useFakeTimers();
  try {
    const dispose = vi.fn();
    const pool = createBoundedResourcePool<string>({ maxEntries: 2, idleMs: 100 });
    await pool.use(
      ['root', 'env'],
      () => 'warm',
      dispose,
      async (v) => v,
    );
    expect(pool.size).toBe(1);
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(dispose).toHaveBeenCalledExactlyOnceWith('warm');
    expect(pool.size).toBe(0);
    await pool.close();
  } finally {
    vi.useRealTimers();
  }
});
