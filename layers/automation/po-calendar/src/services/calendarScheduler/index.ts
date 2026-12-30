import { Cause, Clock, Effect, Queue, Option } from 'effect';

import type { CalendarScheduler, CalendarSchedulerOptions } from './type';

const MAX_TIMEOUT = 2147483647;
const ADMISSION_POLL_MS = 1000;
/** Only deadlines are replaceable. Claims and deliveries always remain in SQLite. */
export const makeCalendarAlarm = Effect.gen(function* () {
  const deadlines = yield* Queue.sliding<number | undefined>(1);
  return {
    arm(this: void, at: number | undefined) {
      Queue.offerUnsafe(deadlines, at);
    },
    run(tick: () => Promise<void>, onError: (error: unknown) => void) {
      return Effect.gen(function* () {
        let at = yield* Queue.take(deadlines);
        while (true) {
          if (at === undefined) {
            at = yield* Queue.take(deadlines);
            continue;
          }
          const delay = at - (yield* Clock.currentTimeMillis);
          if (delay > 0) {
            const update = yield* Queue.take(deadlines).pipe(Effect.timeoutOption(Math.min(MAX_TIMEOUT, delay)));
            if (Option.isSome(update)) at = update.value;
            continue;
          }
          // A failed rearm must not strand an already-due event.
          const result = yield* Effect.tryPromise({ try: tick, catch: (cause) => new Cause.UnknownError(cause) }).pipe(
            Effect.result,
          );
          if (result._tag === 'Failure') {
            onError(result.failure.cause);
            at = (yield* Clock.currentTimeMillis) + ADMISSION_POLL_MS;
          } else at = undefined;
        }
      });
    },
  };
});

/** One timer owns due times and busy-session admission polling. Settled turns never block it. */
export function createCalendarScheduler(options: CalendarSchedulerOptions): CalendarScheduler {
  const { store, onError } = options;
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let generation = 0;
  let chain: Promise<void> = Promise.resolve();
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const serial = (operation: () => Promise<void>) => {
    const result = chain.then(operation);
    chain = result.catch(onError);
    return result;
  };
  const fire = (event: Parameters<typeof options.dispatch>[0], occurrence: Parameters<typeof options.dispatch>[1]) => {
    void options.dispatch(event, occurrence).catch(onError);
  };
  const arm = async () => {
    clear();
    if (!active) return;
    let earliest = (await store.nextDeadline()) ?? Infinity;
    if (options.hasPending?.()) earliest = Math.min(earliest, now() + ADMISSION_POLL_MS);
    const retry = await options.nextRetry?.();
    if (retry !== undefined) earliest = Math.min(earliest, retry);
    if (!active) return;
    if (options.arm) {
      await options.arm(Number.isFinite(earliest) ? earliest : undefined);
      return;
    }
    if (!Number.isFinite(earliest)) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        void scheduler.tick().catch(onError);
      },
      Math.min(MAX_TIMEOUT, Math.max(0, earliest - now())),
    );
    timer.unref?.();
  };
  let change: Promise<void> | undefined;
  const scheduler: CalendarScheduler = {
    start: () => {
      const startingGeneration = generation;
      return serial(async () => {
        if (active) return;
        await store.recover(now());
        if (generation !== startingGeneration) return;
        active = true;
        await arm();
      });
    },
    resume: (timestamp = now()) =>
      serial(async () => {
        const resumingGeneration = generation;
        await store.resume(timestamp);
        if (generation !== resumingGeneration) return;
        active = true;
        for (const { event, occurrence } of await store.queued()) {
          if (!active) return;
          await options.dispatch(event, occurrence);
        }
        await arm();
      }),
    // Share the queued read, not an in-progress one: a write during a read needs another pass.
    changed: () =>
      (change ??= serial(() => {
        change = undefined;
        return arm();
      })),
    tick: () =>
      serial(async () => {
        clear();
        if (!active) return;
        try {
          const timestamp = now();
          await store.maintainQueue?.(timestamp);
          for (const eventId of await store.dueIds(timestamp)) {
            if (!active) return;
            const claim = await store.claim(eventId, timestamp);
            if (!claim?.occurrence.centralJob && claim?.occurrence.state === 'queued' && active) {
              if (claim.event.target.hostId && claim.event.target.hostId !== claim.event.homeHostId)
                await options.dispatch(claim.event, claim.occurrence);
              else fire(claim.event, claim.occurrence);
            }
          }
          if (active && options.drain) await options.drain();
        } finally {
          await arm();
        }
      }),
    async runNow(eventId) {
      if (!active) throw new Error('Calendar scheduler is stopped');
      const claim = await store.runNow(eventId, now());
      if (!active) throw new Error('Calendar scheduler is stopped');
      // A busy skip is recorded and reported, never dispatched.
      if (!claim.occurrence.centralJob && claim.occurrence.state === 'queued') {
        if (claim.event.target.hostId && claim.event.target.hostId !== claim.event.homeHostId)
          await options.dispatch(claim.event, claim.occurrence);
        else fire(claim.event, claim.occurrence);
      }
      await scheduler.changed();
      return claim.occurrence;
    },
    stop() {
      generation++;
      active = false;
      clear();
    },
  };
  return scheduler;
}
