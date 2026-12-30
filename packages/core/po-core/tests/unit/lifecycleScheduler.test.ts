import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';

import {
  LifecycleScheduler,
  LifecycleSchedulerTest,
  makeManualScheduler,
  type LifecycleScheduleRequest,
  type LifecycleSchedulerShape,
} from '../../src/services/lifecycleScheduler';

/** Arm a wake whose cancel the test does not need. */
const armed = (scheduler: LifecycleSchedulerShape, request: LifecycleScheduleRequest) =>
  Effect.asVoid(scheduler.schedule(request));

const runNode = <A, E>(program: Effect.Effect<A, E, LifecycleScheduler>) =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(LifecycleScheduler.layerNode.pipe(Layer.provideMerge(TestClock.layer()))),
      Effect.scoped,
    ),
  );

describe('LifecycleScheduler Node timer wheel', () => {
  it('fires wakes in due order from one shared fiber, on the Effect Clock', async () => {
    const log = await runNode(
      Effect.gen(function* () {
        const scheduler = yield* LifecycleScheduler;
        const log: string[] = [];
        const push = (label: string) => Effect.sync(() => void log.push(label));
        yield* armed(scheduler, { slot: 'agent-wake', key: 'c', delayMs: 3_000, task: push('c') });
        yield* armed(scheduler, { slot: 'touchpoint-retry', key: 'a', delayMs: 1_000, task: push('a') });
        yield* armed(scheduler, { slot: 'autocompact-idle', key: 'b', at: 2_000, task: push('b') });
        expect(yield* scheduler.pending).toBe(3);
        yield* TestClock.adjust(999);
        expect(log).toEqual([]);
        yield* TestClock.adjust(1);
        expect(log).toEqual(['a']);
        yield* TestClock.adjust(2_000);
        expect(yield* scheduler.pending).toBe(0);
        return log;
      }),
    );
    expect(log).toEqual(['a', 'b', 'c']);
  });

  it('replaces a wake with the same slot and key, and cancel is idempotent and scoped to its own wake', async () => {
    const log = await runNode(
      Effect.gen(function* () {
        const scheduler = yield* LifecycleScheduler;
        const log: string[] = [];
        const first = yield* scheduler.schedule({
          slot: 'touchpoint-retry',
          key: 'r1',
          delayMs: 1_000,
          task: Effect.sync(() => void log.push('first')),
        });
        yield* armed(scheduler, {
          slot: 'touchpoint-retry',
          key: 'r1',
          delayMs: 5_000,
          task: Effect.sync(() => void log.push('second')),
        });
        // Same key in another slot is independent.
        const other = yield* scheduler.schedule({
          slot: 'agent-wake',
          key: 'r1',
          delayMs: 2_000,
          task: Effect.sync(() => void log.push('other')),
        });
        yield* first; // stale cancel must not touch the replacement
        yield* other;
        yield* other;
        expect(yield* scheduler.pending).toBe(1);
        yield* TestClock.adjust(10_000);
        return log;
      }),
    );
    expect(log).toEqual(['second']);
  });

  it('contains task failures and keeps serving later wakes, including wakes armed by a running task', async () => {
    const log = await runNode(
      Effect.gen(function* () {
        const scheduler = yield* LifecycleScheduler;
        const log: string[] = [];
        yield* armed(scheduler, { slot: 'agent-wake', key: 'boom', delayMs: 10, task: Effect.fail('boom') });
        yield* armed(scheduler, { slot: 'agent-wake', key: 'die', delayMs: 10, task: Effect.die('die') });
        yield* armed(scheduler, {
          slot: 'agent-wake',
          key: 'chain',
          delayMs: 20,
          task: Effect.gen(function* () {
            log.push('chain');
            yield* armed(scheduler, {
              slot: 'agent-wake',
              key: 'chain',
              delayMs: 30,
              task: Effect.sync(() => void log.push('rearmed')),
            });
          }),
        });
        yield* TestClock.adjust(20);
        expect(log).toEqual(['chain']);
        yield* TestClock.adjust(30);
        return log;
      }),
    );
    expect(log).toEqual(['chain', 'rearmed']);
  });

  it('stops the wheel and running tasks when the Layer scope closes', async () => {
    let finished = false;
    await runNode(
      Effect.gen(function* () {
        const scheduler = yield* LifecycleScheduler;
        yield* armed(scheduler, {
          slot: 'autocompact-idle',
          key: 's',
          delayMs: 1,
          task: Effect.sleep(60_000).pipe(Effect.ensuring(Effect.sync(() => (finished = true)))),
        });
        yield* TestClock.adjust(1);
      }),
    );
    expect(finished).toBe(true);
  });
});

describe('LifecycleScheduler test Layer', () => {
  it('bounds retained tasks over 30 days of hourly replacements for 100 sessions', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { scheduler, control, retained } = yield* makeManualScheduler;
        const hour = 3_600_000;
        const fired: number[] = [];
        for (let tick = 0; tick < 30 * 24; tick++) {
          for (let id = 0; id < 100; id++) {
            yield* armed(scheduler, {
              slot: 'agent-wake',
              key: String(id),
              delayMs: 31 * 24 * hour,
              task: Effect.sync(() => void fired.push(tick)),
            });
          }
          yield* TestClock.adjust(hour);
          expect(yield* scheduler.pending).toBe(100);
          expect(yield* retained).toBeLessThanOrEqual(232);
        }
        expect(yield* control.runDue).toBe(0);
        yield* TestClock.adjust(31 * 24 * hour);
        expect(yield* control.runDue).toBe(100);
        expect(fired).toEqual(Array(100).fill(719));
        expect(yield* retained).toBe(0);
      }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
    );
  });

  it('runs only due wakes, on demand, at the current Clock', async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const scheduler = yield* LifecycleScheduler;
        const control = yield* LifecycleSchedulerTest;
        const log: string[] = [];
        yield* armed(scheduler, {
          slot: 'agent-wake',
          key: 'late',
          delayMs: 500,
          task: Effect.sync(() => void log.push('late')),
        });
        yield* armed(scheduler, {
          slot: 'agent-wake',
          key: 'soon',
          delayMs: 100,
          task: Effect.sync(() => void log.push('soon')),
        });
        expect(yield* control.scheduled).toEqual([
          { slot: 'agent-wake', key: 'soon', at: 100 },
          { slot: 'agent-wake', key: 'late', at: 500 },
        ]);
        expect(yield* control.runDue).toBe(0);
        yield* TestClock.adjust(100);
        expect(log).toEqual([]);
        expect(yield* control.runDue).toBe(1);
        yield* TestClock.adjust(400);
        expect(yield* control.runDue).toBe(1);
        return log;
      }).pipe(Effect.provide(LifecycleScheduler.layerTest.pipe(Layer.provideMerge(TestClock.layer()))), Effect.scoped),
    );
    expect(result).toEqual(['soon', 'late']);
  });
});
