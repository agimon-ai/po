import { expect, it, vi } from 'vitest';

import {
  createRecoveryFlusher,
  createSessionRecovery,
  recoveryReporter,
  recoveryTiming,
} from '../../src/builders/server/sessionRecovery';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it('shares the cap across batches and individual jobs, preserving ordered successes', async () => {
  const recovery = createSessionRecovery();
  const hold = gate();
  let active = 0;
  let peak = 0;
  const task = async (id: string) => {
    peak = Math.max(peak, ++active);
    await hold.promise;
    active--;
    if (id === 'b') throw new Error('locked');
  };
  const onError = vi.fn();
  const jobs = Promise.all([
    recovery.runAutomatic(undefined, () => task('single')),
    recovery.runBatch(['a', 'b', 'c', 'd'], task, { onError }),
    recovery.runBatch(['e', 'f'], task),
  ]);
  await vi.waitFor(() => expect(active).toBe(2));
  hold.release();
  expect(await jobs).toEqual([undefined, ['a', 'c', 'd'], ['e', 'f']]);
  expect(peak).toBe(2);
  expect(onError).toHaveBeenCalledWith('b', expect.any(Error));
});

it('cancels queued jobs immediately but drains active opens before closing', async () => {
  const recovery = createSessionRecovery(1);
  const started = gate();
  const hold = gate();
  const controller = new AbortController();
  const active = recovery.runAutomatic(controller.signal, () => {
    started.release();
    return hold.promise;
  });
  await started.promise;
  const task = vi.fn(async () => {});
  const cancelled = recovery.runAutomatic(controller.signal, task);
  controller.abort();
  await expect(cancelled).rejects.toBeDefined();
  const queued = recovery.runAutomatic(undefined, task);
  await new Promise((resolve) => setImmediate(resolve));
  const done = vi.fn();
  const closing = recovery.close().then(done);
  await expect(queued).rejects.toBeDefined();
  await expect(recovery.runAutomatic(undefined, task)).rejects.toBeDefined();
  expect(done).not.toHaveBeenCalled();
  expect(task).not.toHaveBeenCalled();
  hold.release();
  await Promise.all([active, closing]);
  expect(done).toHaveBeenCalledOnce();
});

it('rejects recursive admission rather than deadlocking', async () => {
  const recovery = createSessionRecovery(1);
  await expect(
    recovery.runAutomatic(undefined, () => recovery.runAutomatic(undefined, async () => {})),
  ).rejects.toThrow('Nested');
});

it('writes only the latest pending snapshot, skips duplicates and freezes before draining', async () => {
  const hold = gate();
  const started = gate();
  const write = vi.fn(async (state: number) => {
    if (state === 1) {
      started.release();
      await hold.promise;
    }
  });
  const flusher = createRecoveryFlusher(write, vi.fn());
  flusher.persist(1);
  await started.promise;
  flusher.persist(2);
  flusher.persist(3);
  expect(write).toHaveBeenCalledOnce();
  hold.release();
  await flusher.flush();
  flusher.persist(3);
  await flusher.flush();
  flusher.persist(4);
  const closing = flusher.close();
  flusher.persist(5);
  await closing;
  expect(write.mock.calls).toEqual([[1], [3], [4]]);
});

it('does not mark failed writes persisted', async () => {
  const write = vi.fn(async () => {}).mockRejectedValueOnce(new Error('full'));
  const onError = vi.fn();
  const flusher = createRecoveryFlusher<number>(write, onError);
  flusher.persist(1);
  await flusher.flush();
  flusher.persist(1);
  await flusher.close();
  expect(write).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledOnce();
});

it('stops a cancelled batch without reporting skipped candidates as failures', async () => {
  const recovery = createSessionRecovery(1);
  const hold = gate();
  const started = gate();
  const active = recovery.runAutomatic(undefined, () => {
    started.release();
    return hold.promise;
  });
  await started.promise;
  const controller = new AbortController();
  const task = vi.fn(async () => {});
  const onError = vi.fn();
  const batch = recovery.runBatch(['a', 'b', 'c'], task, { signal: controller.signal, onError });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  expect(await batch).toEqual([]);
  expect(task).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  hold.release();
  await active;
  await recovery.close();
});

it('holds the close barrier until the last write finishes', async () => {
  const hold = gate();
  const started = gate();
  const flusher = createRecoveryFlusher<number>(() => {
    started.release();
    return hold.promise;
  }, vi.fn());
  await flusher.flush();
  flusher.persist(1);
  const done = vi.fn();
  const closing = flusher.close().then(done);
  await started.promise;
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  hold.release();
  await closing;
  expect(done).toHaveBeenCalledOnce();
  await flusher.close();
});

it('attributes queue, permit and abort drain to the lifecycle attempt without leaking failure details', async () => {
  const recovery = createSessionRecovery(1);
  const events: Record<string, string | number>[] = [];
  const timing = recoveryTiming('saved', 'retry', (fields) => events.push(fields), Date.now() - 100);
  await expect(
    recovery.runAutomatic(
      undefined,
      async () => {
        expect(recovery.currentTiming('other')).toBeUndefined();
        recovery.currentTiming('saved')?.bind(8);
        timing.abort('recovery_timeout');
        throw new Error('secret');
      },
      timing,
    ),
  ).rejects.toThrow('secret');
  expect(events.map((event) => event.phase)).toEqual([
    'queue',
    'workspace_settlement',
    'recovery_permit',
    'recovery_execution',
    'abort_to_permit_release',
  ]);
  for (const event of events) expect(event).toMatchObject({ session_id: 'saved', trigger: 'retry', attempt_id: 8 });
  expect(events[2]?.queue_ms).toBeGreaterThanOrEqual(100);
  expect(events[3]?.outcome).toBe('recovery_timeout');
  expect(JSON.stringify(events)).not.toContain('secret');
  expect(recovery.currentTiming('saved')).toBeUndefined();
});

it('bounds recovery lag sampling and cleans up timers', () => {
  vi.useFakeTimers();
  try {
    const report = vi.fn();
    const timing = recoveryTiming('saved', 'boot', report);
    timing.acquired();
    timing.bind(5);
    vi.advanceTimersByTime(61_000);
    expect(vi.getTimerCount()).toBe(0);
    timing.finish('success');
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ lag_samples: 600, max_event_loop_lag_ms: 0 }));
  } finally {
    vi.useRealTimers();
  }
});

it('ignores thrown and rejected recovery telemetry without masking work or leaking permits', async () => {
  const recovery = createSessionRecovery(1);
  const record = vi
    .fn(async () => {
      throw new Error('rejected');
    })
    .mockImplementationOnce(() => {
      throw new Error('thrown');
    });
  await expect(
    recovery.runAutomatic(undefined, async () => 42, recoveryTiming('saved', 'boot', recoveryReporter(record))),
  ).resolves.toBe(42);
  expect(record).toHaveBeenCalledTimes(4);
  expect(record).toHaveBeenNthCalledWith(2, expect.objectContaining({ dropped_count: 1 }));
  await expect(recovery.runAutomatic(undefined, async () => 43)).resolves.toBe(43);
});

it('holds the only recovery permit through aborted startup cleanup and admits the next open', async () => {
  const recovery = createSessionRecovery(1);
  const controller = new AbortController();
  const entered = gate();
  const cleaning = gate();
  const cleanup = gate();
  const active = recovery.runAutomatic(controller.signal, async () => {
    entered.release();
    await new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
    cleaning.release();
    await cleanup.promise;
    controller.signal.throwIfAborted();
  });
  await entered.promise;
  controller.abort(new Error('deadline'));
  await cleaning.promise;
  const next = vi.fn(async () => 'opened');
  const queued = recovery.runAutomatic(undefined, next);
  await new Promise((resolve) => setImmediate(resolve));
  expect(next).not.toHaveBeenCalled();
  cleanup.release();
  await expect(active).rejects.toThrow('deadline');
  await expect(queued).resolves.toBe('opened');
  await recovery.close();
});

it('promotes queued automatic work to wake priority and interleaves boot and retry fairly', async () => {
  const recovery = createSessionRecovery(1);
  const hold = gate();
  const started: string[] = [];
  const blocker = recovery.runAutomatic(undefined, async () => {
    started.push('blocker');
    await hold.promise;
  });
  await vi.waitFor(() => expect(started).toEqual(['blocker']));

  const queued = [
    recovery.runAutomatic(
      undefined,
      async () => {
        started.push('boot-1');
      },
      undefined,
      { sessionId: 'boot-1', priority: 'boot' },
    ),
    recovery.runAutomatic(
      undefined,
      async () => {
        started.push('boot-2');
      },
      undefined,
      { sessionId: 'boot-2', priority: 'boot' },
    ),
    recovery.runAutomatic(
      undefined,
      async () => {
        started.push('retry-1');
      },
      undefined,
      { sessionId: 'retry-1', priority: 'retry' },
    ),
    recovery.runAutomatic(
      undefined,
      async () => {
        started.push('retry-2');
      },
      undefined,
      { sessionId: 'retry-2', priority: 'retry' },
    ),
  ];

  expect(recovery.pendingCount()).toBe(4);
  expect(recovery.promote('retry-2')).toBe(true);
  expect(recovery.promote('missing')).toBe(false);

  hold.release();
  await Promise.all([blocker, ...queued]);
  expect(started).toEqual(['blocker', 'retry-2', 'boot-1', 'retry-1', 'boot-2']);
  expect(recovery.pendingCount()).toBe(0);
  await recovery.close();
});

it('bounds a deterministic 100-session restart backlog with foreground wake arrival and cleanup', async () => {
  const recovery = createSessionRecovery();
  const gates = new Map<string, ReturnType<typeof gate>>();
  const startedOrder: string[] = [];
  let active = 0;
  let peak = 0;

  const jobs = Array.from({ length: 100 }, (_, index) => {
    const id = `session-${index}`;
    const priority = index % 4 === 0 ? 'retry' : 'boot';
    const g = gate();
    gates.set(id, g);
    return recovery.runAutomatic(
      undefined,
      async () => {
        peak = Math.max(peak, ++active);
        startedOrder.push(id);
        await g.promise;
        active--;
      },
      undefined,
      { sessionId: id, priority },
    );
  });

  await vi.waitFor(() => expect(startedOrder).toHaveLength(2));
  expect(recovery.pendingCount()).toBe(98);

  const wakeTarget = 'session-99';
  expect(recovery.promote(wakeTarget)).toBe(true);

  const cancelledController = new AbortController();
  const cancelled = recovery.runAutomatic(
    cancelledController.signal,
    async () => {
      startedOrder.push('cancelled-session');
    },
    undefined,
    { sessionId: 'cancelled-session', priority: 'boot' },
  );
  cancelledController.abort(new Error('cancelled'));
  await expect(cancelled).rejects.toThrow('cancelled');

  // Release the first in-flight slot; the promoted wake must take it immediately.
  gates.get(startedOrder[0]!)!.release();
  await vi.waitFor(() => expect(startedOrder).toContain(wakeTarget));
  const wakeIndex = startedOrder.indexOf(wakeTarget);
  expect(wakeIndex).toBe(2);

  // Release remaining sessions deterministically and verify clean drain.
  while (startedOrder.length < 100) {
    for (const id of startedOrder) gates.get(id)?.release();
    await new Promise((resolve) => setImmediate(resolve));
  }
  for (const g of gates.values()) g.release();

  await Promise.all(jobs);
  expect(peak).toBe(2);
  expect(active).toBe(0);
  expect(recovery.pendingCount()).toBe(0);
  expect(startedOrder).toHaveLength(100);
  expect(startedOrder).not.toContain('cancelled-session');
  await recovery.close();
});
