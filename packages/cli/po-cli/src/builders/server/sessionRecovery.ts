import { Data, Effect, Result } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';

class RecoveryWaitFailure extends Data.TaggedError('RecoveryWaitFailure')<{ readonly cause: unknown }> {}

interface BatchOptions {
  signal?: AbortSignal;
  onError?: (id: string, error: unknown) => void;
}

export async function runRecoveryBatch(
  ids: readonly string[],
  task: (id: string) => Promise<unknown>,
  concurrency: number | 'unbounded',
  options: BatchOptions,
): Promise<string[]> {
  const results = await cliHost.run(
    Effect.forEach(
      ids,
      (id) => {
        if (options.signal?.aborted) return Effect.succeed(false);
        return Effect.map(
          Effect.result(Effect.tryPromise({ try: () => task(id), catch: (error) => ({ error }) })),
          (result) => {
            if (Result.isSuccess(result)) return true;
            if (!options.signal?.aborted) options.onError?.(id, result.failure.error);
            return false;
          },
        );
      },
      { concurrency },
    ),
  );
  return ids.filter((_, index) => results[index]);
}

type Fields = Record<string, string | number>;

export function recoveryReporter(record: (fields: Fields) => Promise<unknown>) {
  // Include dropped reports in the next sample without sending exporter errors back to the sink.
  let dropped = 0;
  return (fields: Fields) => {
    try {
      void record(dropped ? { ...fields, dropped_count: dropped } : fields).catch(() => {
        dropped++;
      });
      dropped = 0;
    } catch {
      dropped++;
    }
  };
}

// Lifecycle allocates IDs only after admission. Retain the original timestamps until
// then, using zero for work that never reached lifecycle.begin.
export function recoveryTiming(
  sessionId: string,
  trigger: 'boot' | 'retry',
  report: ReturnType<typeof recoveryReporter>,
  queued = Date.now(),
  workspacesSettled = Date.now(),
) {
  let attemptId = 0;
  let failed = false;
  let waiting = queued;
  let acquired: number | undefined;
  let aborted: number | undefined;
  let abortOutcome: 'recovery_timeout' | 'cancelled' = 'cancelled';
  let maxLag = 0;
  let samples = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const emit = (phase: string, start: number, end: number, outcome: string, extra?: Fields) =>
    report({
      session_id: sessionId,
      attempt_id: attemptId,
      trigger,
      phase,
      outcome,
      started_at_ms: start,
      duration_ms: Math.max(0, end - start),
      ...extra,
    });
  const admission = (outcome: string) => {
    emit('queue', queued, queued, 'entered');
    emit('workspace_settlement', queued, workspacesSettled, 'success');
    emit('recovery_permit', waiting, acquired ?? Date.now(), acquired === undefined ? outcome : 'success', {
      queue_ms: Math.max(0, waiting - queued),
    });
  };
  return {
    sessionId,
    trigger,
    waiting() {
      waiting = Date.now();
    },
    acquired() {
      acquired = Date.now();
      let expected = acquired + 100;
      timer = setInterval(() => {
        const now = Date.now();
        maxLag = Math.max(maxLag, now - expected);
        expected = now + 100;
        if (++samples >= 600) clearInterval(timer);
      }, 100);
      timer.unref();
    },
    bind(id: number) {
      attemptId = id;
      admission('success');
    },
    fail() {
      failed = true;
    },
    abort(outcome: typeof abortOutcome = 'cancelled') {
      abortOutcome = outcome;
      aborted ??= Date.now();
    },
    finish(outcome: 'success' | 'failure' | 'cancelled') {
      const end = Date.now();
      clearInterval(timer);
      if (!attemptId) admission(outcome);
      if (acquired === undefined) return;
      emit('recovery_execution', acquired, end, aborted !== undefined ? abortOutcome : failed ? 'failure' : outcome, {
        lag_samples: samples,
        max_event_loop_lag_ms: maxLag,
      });
      if (aborted !== undefined) emit('abort_to_permit_release', aborted, end, 'released');
    },
  };
}

type RecoveryTiming = ReturnType<typeof recoveryTiming>;
type RecoveryPriority = 'wake' | 'boot' | 'retry';

interface RecoveryWaiter {
  readonly sessionId: string | undefined;
  priority: RecoveryPriority;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
  readonly grant: () => void;
  settled: boolean;
}

export function createSessionRecovery(concurrency = 2) {
  const shutdown = new AbortController();
  const owner = cliHost.asyncContext.create<{ active: boolean; timing?: RecoveryTiming }>();
  const jobs = new Set<Promise<unknown>>();
  const queues: Record<RecoveryPriority, RecoveryWaiter[]> = {
    wake: [],
    boot: [],
    retry: [],
  };
  let active = 0;
  let preferRetry = false;

  const removeWaiter = (waiter: RecoveryWaiter) => {
    const queue = queues[waiter.priority];
    const index = queue.indexOf(waiter);
    if (index !== -1) queue.splice(index, 1);
  };

  const nextWaiter = (): RecoveryWaiter | undefined => {
    if (queues.wake.length > 0) return queues.wake.shift();
    if (queues.boot.length > 0 && queues.retry.length > 0) {
      const choice = preferRetry ? queues.retry.shift() : queues.boot.shift();
      preferRetry = !preferRetry;
      return choice;
    }
    if (queues.boot.length > 0) return queues.boot.shift();
    if (queues.retry.length > 0) return queues.retry.shift();
    return undefined;
  };

  const drain = () => {
    while (active < concurrency) {
      const waiter = nextWaiter();
      if (waiter === undefined) break;
      waiter.settled = true;
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      active++;
      waiter.grant();
    }
  };

  const acquire = async (
    signal: AbortSignal,
    sessionId: string | undefined,
    priority: RecoveryPriority,
  ): Promise<void> => {
    if (signal.aborted) throw signal.reason;
    if (active < concurrency) {
      active++;
      return;
    }
    const outcome = await cliHost.run(
      Effect.callback<void, RecoveryWaitFailure>((resume) => {
        const waiter: RecoveryWaiter = {
          sessionId,
          priority,
          signal,
          settled: false,
          onAbort: () => {
            if (waiter.settled) return;
            waiter.settled = true;
            removeWaiter(waiter);
            signal.removeEventListener('abort', waiter.onAbort);
            resume(Effect.fail(new RecoveryWaitFailure({ cause: signal.reason })));
          },
          grant: () => {
            resume(Effect.void);
          },
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
        queues[priority].push(waiter);
        return Effect.sync(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          removeWaiter(waiter);
          signal.removeEventListener('abort', waiter.onAbort);
        });
      }).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
  };

  function promote(sessionId: string): boolean {
    let promoted = false;
    for (const source of ['boot', 'retry'] as const) {
      const queue = queues[source];
      for (let i = 0; i < queue.length;) {
        const waiter = queue[i]!;
        if (waiter.sessionId === sessionId && !waiter.settled) {
          queue.splice(i, 1);
          waiter.priority = 'wake';
          queues.wake.push(waiter);
          promoted = true;
        } else {
          i++;
        }
      }
    }
    if (promoted) drain();
    return promoted;
  }

  async function track<A>(run: () => Promise<A>): Promise<A> {
    shutdown.signal.throwIfAborted();
    if (owner.current()?.active) throw new Error('Nested automatic session recovery');
    const job = run();
    jobs.add(job);
    try {
      return await job;
    } finally {
      jobs.delete(job);
    }
  }

  function runAutomatic<A>(
    signal: AbortSignal | undefined,
    task: () => Promise<A>,
    timing?: RecoveryTiming,
    options?: { sessionId?: string; priority?: RecoveryPriority },
  ) {
    return track(async () => {
      const waiting = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
      const priority: RecoveryPriority = options?.priority ?? timing?.trigger ?? 'boot';
      const sessionId = options?.sessionId ?? timing?.sessionId;
      timing?.waiting();
      // Only acquisition is interruptible. The open owns its permit until settlement.
      try {
        waiting.throwIfAborted();
        await acquire(waiting, sessionId, priority);
      } catch (error) {
        timing?.finish(waiting.aborted ? 'cancelled' : 'failure');
        throw error;
      }
      const lease = { active: true, timing };
      let succeeded = false;
      try {
        waiting.throwIfAborted();
        timing?.acquired();
        const result = await owner.run(lease, task);
        succeeded = true;
        return result;
      } finally {
        lease.active = false;
        active--;
        drain();
        timing?.finish(waiting.aborted ? 'cancelled' : succeeded ? 'success' : 'failure');
      }
    });
  }

  function runBatch(ids: readonly string[], task: (id: string) => Promise<unknown>, options: BatchOptions = {}) {
    return track(() => {
      const signal = options.signal ? AbortSignal.any([options.signal, shutdown.signal]) : shutdown.signal;
      return runRecoveryBatch(
        ids,
        (id) => runAutomatic(signal, () => task(id), undefined, { sessionId: id, priority: 'boot' }),
        concurrency,
        { ...options, signal },
      );
    });
  }

  async function close() {
    shutdown.abort();
    await Promise.allSettled(jobs);
  }
  function currentTiming(sessionId: string) {
    const lease = owner.current();
    return lease?.active && lease.timing?.sessionId === sessionId ? lease.timing : undefined;
  }
  function pendingCount() {
    return queues.wake.length + queues.boot.length + queues.retry.length;
  }
  return { runAutomatic, runBatch, promote, close, currentTiming, pendingCount };
}

export function createRecoveryFlusher<A>(write: (state: A) => Promise<void>, onError: (error: unknown) => void) {
  let closed = false;
  let pending: { state: A } | undefined;
  let last: string | undefined;
  let active: Promise<void> | undefined;

  async function drain() {
    try {
      while (pending) {
        const { state } = pending;
        pending = undefined;
        try {
          const payload = JSON.stringify(state);
          if (payload === last) continue;
          await write(state);
          last = payload;
        } catch (error) {
          onError(error);
        }
      }
    } finally {
      active = undefined;
    }
  }

  function persist(state: A) {
    if (closed) return;
    pending = { state };
    active ??= Promise.resolve().then(drain);
  }
  const flush = () => active ?? Promise.resolve();
  function close() {
    closed = true;
    return flush();
  }
  return { persist, flush, close };
}
