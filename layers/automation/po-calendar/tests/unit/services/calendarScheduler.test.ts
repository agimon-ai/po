import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCalendarScheduler, makeCalendarAlarm } from '../../../src/services/calendarScheduler';
import { eventInput, fixtureStore } from './calendarTestSupport';

afterEach(() => vi.useRealTimers());
describe('single-timer calendar scheduler', () => {
  it('keeps one timer, survives changes and clears it on stop', async () => {
    vi.useFakeTimers();
    const { store, now, setNow } = await fixtureStore();
    const dispatch = vi.fn(async () => undefined);
    const onError = vi.fn();
    const scheduler = createCalendarScheduler({ store, dispatch, now, onError });
    try {
      const event = await store.create(eventInput());
      await scheduler.start();
      expect(vi.getTimerCount()).toBe(1);
      await scheduler.changed();
      await scheduler.changed();
      expect(vi.getTimerCount()).toBe(1);
      await scheduler.tick();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      setNow(now() + 30000);
      await scheduler.tick();
      // The first fire is still queued, so this tick is skipped as busy and never dispatched.
      expect(dispatch).toHaveBeenCalledTimes(1);
      const [fired] = await store.history(event.id);
      expect(fired).toMatchObject({ state: 'skipped', error: 'busy' });
      setNow(now() + 30000);
      for (const occurrence of await store.history(event.id))
        if (occurrence.state === 'queued') await store.setOccurrence(occurrence.id, { state: 'succeeded' }, 'queued');
      await scheduler.tick();
      expect(dispatch).toHaveBeenCalledTimes(2);
      await store.update(event.id, { status: 'paused' });
      await scheduler.changed();
      expect(vi.getTimerCount()).toBe(0);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      scheduler.stop();
      await store.close();
    }
  });
  it('does not hold the timer loop or run-now request behind a settled promise', async () => {
    vi.useFakeTimers();
    const { store, now } = await fixtureStore();
    let settle!: () => void;
    const pending = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const dispatch = vi.fn(() => pending);
    const scheduler = createCalendarScheduler({ store, dispatch, now, onError: vi.fn() });
    try {
      const first = await store.create(eventInput());
      await store.create(eventInput());
      await scheduler.start();
      await scheduler.tick();
      expect(dispatch).toHaveBeenCalledTimes(2);
      await store.update(first.id, { status: 'paused' });
      const run = await scheduler.runNow(first.id);
      expect(run.state).toBe('queued');
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      settle();
      scheduler.stop();
      await store.close();
    }
  });
  it('uses the same timer to retry busy admission, including one-off completed schedules', async () => {
    vi.useFakeTimers();
    const { store, now } = await fixtureStore();
    let pending = false;
    const drain = vi.fn(async () => undefined);
    const scheduler = createCalendarScheduler({
      store,
      now,
      dispatch: async () => {
        pending = true;
      },
      drain,
      hasPending: () => pending,
      onError: vi.fn(),
    });
    try {
      await store.create(eventInput({ schedule: { kind: 'once', at: now(), tz: 'UTC' } }));
      await scheduler.start();
      await scheduler.tick();
      expect(vi.getTimerCount()).toBe(1);
      expect(drain).toHaveBeenCalled();
      pending = false;
      await scheduler.changed();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      scheduler.stop();
      await store.close();
    }
  });
});

it('replaces stale deadlines, accepts a wake during the tick, and stops with its scope', async () => {
  const onError = vi.fn();
  const ticks: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const alarm = yield* makeCalendarAlarm;
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(
            alarm.run(async () => {
              ticks.push(ticks.length);
              if (ticks.length === 1) alarm.arm(75);
            }, onError),
          );
          alarm.arm(100);
          alarm.arm(50);
          yield* TestClock.adjust(49);
          expect(ticks).toHaveLength(0);
          yield* TestClock.adjust(1);
          expect(ticks).toHaveLength(1);
          yield* TestClock.adjust(25);
          expect(ticks).toHaveLength(2);
          alarm.arm(99);
        }),
      );
      yield* TestClock.adjust(1000);
      expect(ticks).toHaveLength(2);
      expect(onError).not.toHaveBeenCalled();
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

it('coalesces edit bursts without losing an edit while a deadline read is outstanding', async () => {
  const { store, now, poDb } = await fixtureStore();
  const arm = vi.fn();
  const scheduler = createCalendarScheduler({ store, now, arm, onError: vi.fn(), dispatch: vi.fn() });
  try {
    await scheduler.start();
    const read = vi.spyOn(store, 'nextDeadline');
    let resolve!: (at: number | undefined) => void;
    const pending = new Promise<number | undefined>((done) => {
      resolve = done;
    });
    read.mockImplementationOnce(() => pending);
    const burst = Promise.all(Array.from({ length: 50 }, () => scheduler.changed()));
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();
    await store.create(eventInput());
    const changed = scheduler.changed();
    resolve(undefined);
    await Promise.all([burst, changed]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(arm).toHaveBeenLastCalledWith(now());
  } finally {
    scheduler.stop();
    await poDb.close();
  }
});
