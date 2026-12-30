/**
 * Host-bound scheduler for lifecycle wakes (touchpoint retries, autocompact idle, agent wake).
 *
 * One instance per host, provided as a Layer, never a module singleton. A slot and key name one
 * pending wake: scheduling the same pair again replaces the earlier wake, which is how a Durable
 * Object alarm slot behaves. The Node Layer keeps every wake in one min-heap drained by one shared
 * timer-wheel fiber on the Effect Clock, so idle sessions park no fibers of their own. A Durable
 * Object Layer implements the same contract with named alarm slots that boot an evicted object.
 */
import { Clock, Context, Effect, Layer, Queue, Ref } from 'effect';

import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure } from '../../schemas/effectBoundary';

/** Named wake slots. Durable Object hosts map each to one alarm slot. */
export type LifecycleSlot = 'touchpoint-retry' | 'autocompact-idle' | 'agent-wake';

export const LIFECYCLE_SLOTS: readonly LifecycleSlot[] = ['touchpoint-retry', 'autocompact-idle', 'agent-wake'];

export interface LifecycleScheduleRequest {
  readonly slot: LifecycleSlot;
  /** Stable identity inside the slot, for example a request id or a session id. */
  readonly key: string;
  /** Absolute wake time in epoch milliseconds on the Effect Clock. Wins over `delayMs`. */
  readonly at?: number;
  /** Relative delay in milliseconds. Defaults to 0 when `at` is absent. */
  readonly delayMs?: number;
  /** Runs once when due. Failures and defects are contained; they never stop the scheduler. */
  readonly task: Effect.Effect<void, unknown>;
}

export interface LifecycleSchedulerShape {
  /**
   * Arm one wake and return its cancel effect. A later schedule of the same slot and key replaces it.
   * Cancel is idempotent and does nothing once the task started or a replacement was armed.
   */
  schedule(request: LifecycleScheduleRequest): Effect.Effect<Effect.Effect<void>>;
  /** Number of armed, not yet started wakes. */
  readonly pending: Effect.Effect<number>;
}

export class LifecycleScheduler extends Context.Service<LifecycleScheduler, LifecycleSchedulerShape>()(
  '@agimon-ai/po-core/LifecycleScheduler',
) {
  /** Node host: one shared timer-wheel fiber over a min-heap, scoped to the Layer. */
  static readonly layerNode = Layer.effect(
    LifecycleScheduler,
    Effect.gen(function* () {
      return LifecycleScheduler.of(yield* makeTimerWheelScheduler);
    }),
  );

  /** Tests: wakes fire only when `LifecycleSchedulerTest.runDue` is called, at the current Clock. */
  static readonly layerTest = Layer.effectContext(
    Effect.gen(function* () {
      const manual = yield* makeManualScheduler;
      return Context.make(LifecycleScheduler, LifecycleScheduler.of(manual.scheduler)).pipe(
        Context.add(LifecycleSchedulerTest, LifecycleSchedulerTest.of(manual.control)),
      );
    }),
  );
}

export interface LifecycleSchedulerTestShape {
  /** Run every wake due at the current Clock time, in due order. Returns how many ran. */
  readonly runDue: Effect.Effect<number>;
  /** Armed wakes in due order. */
  readonly scheduled: Effect.Effect<
    ReadonlyArray<{ readonly slot: LifecycleSlot; readonly key: string; readonly at: number }>
  >;
}

export class LifecycleSchedulerTest extends Context.Service<LifecycleSchedulerTest, LifecycleSchedulerTestShape>()(
  '@agimon-ai/po-core/LifecycleSchedulerTest',
) {}

interface Wake {
  readonly id: number;
  readonly slot: LifecycleSlot;
  readonly key: string;
  readonly at: number;
  readonly task: Effect.Effect<void, PoBoundaryFailure>;
}

const slotKey = (slot: LifecycleSlot, key: string) => `${slot}\u0000${key}`;
const before = (left: Wake, right: Wake) => left.at < right.at || (left.at === right.at && left.id < right.id);

/** Binary min-heap ordered by due time, then arming order. */
class WakeHeap {
  private readonly items: Wake[] = [];
  get size(): number {
    return this.items.length;
  }
  peek(): Wake | undefined {
    return this.items[0];
  }
  push(wake: Wake): void {
    const items = this.items;
    items.push(wake);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!before(items[index]!, items[parent]!)) break;
      [items[index], items[parent]] = [items[parent]!, items[index]!];
      index = parent;
    }
  }
  pop(): Wake | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length === 0 || last === undefined) return top;
    items[0] = last;
    let index = 0;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      if (left < items.length && before(items[left]!, items[smallest]!)) smallest = left;
      if (right < items.length && before(items[right]!, items[smallest]!)) smallest = right;
      if (smallest === index) break;
      [items[index], items[smallest]] = [items[smallest]!, items[index]!];
      index = smallest;
    }
    return top;
  }
}

/** Shared bookkeeping: the heap holds stale entries lazily; `live` is the authority. */
function makeTable() {
  let heap = new WakeHeap();
  const live = new Map<string, Wake>();
  // A distant deadline may sit behind a live head for weeks. Bound retained task closures.
  const compact = () => {
    if (heap.size <= live.size * 2 + 32 && live.size !== 0) return;
    heap = new WakeHeap();
    for (const wake of live.values()) heap.push(wake);
  };
  let nextId = 0;
  const arm = (request: LifecycleScheduleRequest, now: number): Wake => {
    if (!request.key) throw new TypeError('Lifecycle wake requires a non-empty key.');
    const at = request.at ?? now + Math.max(0, request.delayMs ?? 0);
    const wake: Wake = {
      id: nextId++,
      slot: request.slot,
      key: request.key,
      at,
      task: Effect.mapError(
        (request as unknown as { readonly task: Effect.Effect<void, PoBoundaryFailure> }).task,
        poBoundaryFailure,
      ),
    };
    live.set(slotKey(wake.slot, wake.key), wake);
    heap.push(wake);
    compact();
    return wake;
  };
  const cancel = (wake: Wake): void => {
    const name = slotKey(wake.slot, wake.key);
    if (live.get(name) !== wake) return;
    live.delete(name);
    compact();
  };
  const isLive = (wake: Wake) => live.get(slotKey(wake.slot, wake.key)) === wake;
  /** Next live wake, dropping cancelled or replaced heap entries. */
  const head = (): Wake | undefined => {
    let top = heap.peek();
    while (top && !isLive(top)) {
      heap.pop();
      top = heap.peek();
    }
    return top;
  };
  const take = (now: number): Wake | undefined => {
    const top = head();
    if (!top || top.at > now) return undefined;
    heap.pop();
    cancel(top);
    return top;
  };
  const ordered = () => [...live.values()].sort((left, right) => (before(left, right) ? -1 : 1));
  return { arm, cancel, head, take, ordered, live, retained: () => heap.size };
}

const contained = (wake: Wake) =>
  wake.task.pipe(
    Effect.catchCause((cause) => Effect.logWarning('Lifecycle wake failed', { slot: wake.slot, key: wake.key, cause })),
  );

/** Node timer wheel. Needs a Scope: the wheel fiber and running tasks end with it. */
export const makeTimerWheelScheduler = Effect.gen(function* () {
  const table = makeTable();
  const wakes = yield* Queue.sliding<void>(1);
  const scope = yield* Effect.scope;
  const wheel = Effect.gen(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      let due = table.take(now);
      while (due) {
        yield* Effect.forkIn(contained(due), scope);
        due = table.take(now);
      }
      const next = table.head();
      if (next === undefined) yield* Queue.take(wakes);
      else yield* Queue.take(wakes).pipe(Effect.timeoutOption(Math.max(0, next.at - now)));
    }
  });
  yield* Effect.forkIn(wheel, scope);
  const scheduler: LifecycleSchedulerShape = {
    schedule: (request) =>
      Effect.gen(function* () {
        const wake = table.arm(request, yield* Clock.currentTimeMillis);
        Queue.offerUnsafe(wakes, undefined);
        return Effect.sync(() => {
          table.cancel(wake);
          Queue.offerUnsafe(wakes, undefined);
        });
      }),
    pending: Effect.sync(() => table.live.size),
  };
  return scheduler;
});

/** Deterministic scheduler for tests: no fiber, wakes run inline from `runDue`. */
export const makeManualScheduler = Effect.gen(function* () {
  const table = makeTable();
  const running = yield* Ref.make(false);
  const scheduler: LifecycleSchedulerShape = {
    schedule: (request) =>
      Effect.gen(function* () {
        const wake = table.arm(request, yield* Clock.currentTimeMillis);
        return Effect.sync(() => table.cancel(wake));
      }),
    pending: Effect.sync(() => table.live.size),
  };
  const control: LifecycleSchedulerTestShape = {
    runDue: Effect.gen(function* () {
      // A task may re-arm its own key for a later time; one pass runs only what is due now.
      if (yield* Ref.getAndSet(running, true)) return 0;
      const now = yield* Clock.currentTimeMillis;
      let count = 0;
      let due = table.take(now);
      while (due) {
        yield* contained(due);
        count++;
        due = table.take(now);
      }
      yield* Ref.set(running, false);
      return count;
    }),
    scheduled: Effect.sync(() => table.ordered().map(({ slot, key, at }) => ({ slot, key, at }))),
  };
  return { scheduler, control, retained: Effect.sync(table.retained) };
});
