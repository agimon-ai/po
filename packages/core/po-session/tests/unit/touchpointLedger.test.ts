import { createSession, MemoryStorage } from '@agimon-ai/po-agent';
import { LifecycleScheduler, LifecycleSchedulerTest } from '@agimon-ai/po-core/headless';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';

import {
  makeTouchpointLedger,
  touchpointRetryDelayMs,
  type TouchpointDeliveryOutcome,
  type TouchpointLedgerOptions,
  type TouchpointLookupResult,
  type TouchpointRecord,
} from '../../src/services/durableTouchpointLedger';

const HOUR = 60 * 60 * 1000;

const testLayer = LifecycleScheduler.layerTest.pipe(Layer.provideMerge(TestClock.layer()));
const run = <A, E>(program: Effect.Effect<A, E, LifecycleScheduler | LifecycleSchedulerTest>) =>
  Effect.runPromise(program.pipe(Effect.provide(testLayer), Effect.scoped));

function harness(outcomes: TouchpointDeliveryOutcome[] = ['delivered'], lookups: TouchpointLookupResult[] = []) {
  const sent: TouchpointRecord[] = [];
  const asked: TouchpointRecord[] = [];
  const options = (overrides: Partial<TouchpointLedgerOptions> = {}): TouchpointLedgerOptions => ({
    storage: createSession(new MemoryStorage()),
    sessionKey: 'session-a',
    deliver: (record) =>
      Effect.sync(() => {
        sent.push(record);
        return outcomes.shift() ?? 'delivered';
      }),
    lookup: (record) =>
      Effect.sync(() => {
        asked.push(record);
        return lookups.shift() ?? 'absent';
      }),
    ...overrides,
  });
  return { sent, asked, options };
}

const submission = (requestId: string) => ({ requestId, kind: 'task-notice', payload: { text: requestId } });

describe('touchpoint retry schedule', () => {
  it('is exponential from one second and capped at thirty seconds', async () => {
    const delays = await Effect.runPromise(Effect.forEach([1, 2, 3, 4, 5, 6, 7, 20], touchpointRetryDelayMs));
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });
});

describe('TouchpointLedger', () => {
  it('delivers exactly once by request id, across repeat and concurrent submissions', async () => {
    const { sent, options } = harness();
    const result = await run(
      Effect.gen(function* () {
        const ledger = yield* makeTouchpointLedger(options());
        const records = yield* Effect.all(
          Array.from({ length: 4 }, () => ledger.submit(submission('r1'))),
          { concurrency: 'unbounded' },
        );
        const again = yield* ledger.submit(submission('r1'));
        return { records, again, stored: yield* ledger.lookup('r1') };
      }),
    );
    expect(sent.map((record) => record.requestId)).toEqual(['r1']);
    expect(result.again.state).toBe('delivered');
    expect(result.stored).toMatchObject({ requestId: 'r1', state: 'delivered', attempts: 1 });
    expect(result.stored?.nextAt).toBeUndefined();
  });

  it('retries definite refusals on the host scheduler with capped exponential backoff', async () => {
    const { sent, options } = harness(['retry', 'retry', 'retry', 'delivered']);
    const result = await run(
      Effect.gen(function* () {
        const control = yield* LifecycleSchedulerTest;
        const ledger = yield* makeTouchpointLedger(options());
        yield* ledger.submit(submission('r1'));
        const arms = [yield* control.scheduled];
        yield* TestClock.adjust(999);
        expect(yield* control.runDue).toBe(0);
        yield* TestClock.adjust(1);
        expect(yield* control.runDue).toBe(1);
        arms.push(yield* control.scheduled);
        yield* TestClock.adjust(2_000);
        yield* control.runDue;
        arms.push(yield* control.scheduled);
        yield* TestClock.adjust(4_000);
        yield* control.runDue;
        return { arms, record: yield* ledger.lookup('r1'), left: yield* control.scheduled };
      }),
    );
    expect(result.arms).toEqual([
      [{ slot: 'touchpoint-retry', key: 'session-a:r1', at: 1_000 }],
      [{ slot: 'touchpoint-retry', key: 'session-a:r1', at: 3_000 }],
      [{ slot: 'touchpoint-retry', key: 'session-a:r1', at: 7_000 }],
    ]);
    expect(sent).toHaveLength(4);
    expect(sent.map((record) => record.state)).toEqual(['uncertain', 'uncertain', 'uncertain', 'uncertain']);
    expect(result.record).toMatchObject({ state: 'delivered', attempts: 4 });
    expect(result.left).toEqual([]);
  });

  it('looks up an uncertain delivery before retrying and never re-sends one that landed', async () => {
    const { sent, asked, options } = harness(['uncertain'], ['unknown', 'delivered']);
    const record = await run(
      Effect.gen(function* () {
        const control = yield* LifecycleSchedulerTest;
        const ledger = yield* makeTouchpointLedger(options());
        expect((yield* ledger.submit(submission('r1'))).state).toBe('uncertain');
        yield* TestClock.adjust(1_000);
        yield* control.runDue; // lookup says unknown: defer without sending
        expect(sent).toHaveLength(1);
        yield* TestClock.adjust(1_000);
        yield* control.runDue; // lookup says delivered
        return yield* ledger.lookup('r1');
      }),
    );
    expect(sent).toHaveLength(1);
    expect(asked).toHaveLength(2);
    expect(record).toMatchObject({ state: 'delivered', attempts: 1 });
  });

  it('treats a failed delivery effect as uncertain', async () => {
    const { asked, options } = harness();
    let calls = 0;
    const record = await run(
      Effect.gen(function* () {
        const control = yield* LifecycleSchedulerTest;
        const ledger = yield* makeTouchpointLedger(
          options({ deliver: () => (calls++ === 0 ? Effect.fail('socket closed') : Effect.succeed('delivered')) }),
        );
        expect((yield* ledger.submit(submission('r1'))).state).toBe('uncertain');
        yield* TestClock.adjust(1_000);
        yield* control.runDue;
        return yield* ledger.lookup('r1');
      }),
    );
    expect(asked).toHaveLength(1);
    expect(calls).toBe(2);
    expect(record?.state).toBe('delivered');
  });

  it('drops records after the 24h TTL and never retries them', async () => {
    const outcomes: TouchpointDeliveryOutcome[] = Array.from({ length: 10_000 }, () => 'retry');
    const { sent, options } = harness(outcomes);
    const result = await run(
      Effect.gen(function* () {
        const control = yield* LifecycleSchedulerTest;
        const ledger = yield* makeTouchpointLedger(options());
        yield* ledger.submit(submission('r1'));
        yield* TestClock.adjust(1_000);
        yield* control.runDue;
        const before = sent.length;
        yield* TestClock.adjust(24 * HOUR);
        yield* control.runDue;
        return { before, record: yield* ledger.lookup('r1'), left: yield* control.scheduled };
      }),
    );
    expect(sent).toHaveLength(result.before);
    expect(result.record).toBeUndefined();
    expect(result.left).toEqual([]);
  });

  it('caps records per session and evicts the oldest along with its armed retry', async () => {
    const { options } = harness(['retry', 'delivered', 'delivered']);
    const result = await run(
      Effect.gen(function* () {
        const control = yield* LifecycleSchedulerTest;
        const ledger = yield* makeTouchpointLedger(options({ maxEntries: 2 }));
        yield* ledger.submit(submission('r1'));
        yield* TestClock.adjust(1);
        yield* ledger.submit(submission('r2'));
        yield* ledger.submit(submission('r3'));
        return {
          ids: yield* Effect.forEach(['r1', 'r2', 'r3'], (id) => ledger.lookup(id)),
          left: yield* control.scheduled,
        };
      }),
    );
    expect(result.ids.map((record) => record?.requestId)).toEqual([undefined, 'r2', 'r3']);
    expect(result.left).toEqual([]);
  });

  it('re-arms unsettled records from storage after a restart, looking up an interrupted send first', async () => {
    const storage = createSession(new MemoryStorage());
    const first = harness(['uncertain']);
    const second = harness(['delivered'], ['absent']);
    const result = await run(
      Effect.gen(function* () {
        const control = yield* LifecycleSchedulerTest;
        const before = yield* makeTouchpointLedger(first.options({ storage }));
        yield* before.submit(submission('r1'));
        // A fresh ledger on the same storage stands in for the restarted session.
        const after = yield* makeTouchpointLedger(second.options({ storage }));
        expect(yield* after.resume).toBe(1);
        yield* TestClock.adjust(1_000);
        yield* control.runDue;
        return yield* after.lookup('r1');
      }),
    );
    expect(second.asked).toHaveLength(1);
    expect(second.sent).toHaveLength(1);
    expect(result).toMatchObject({ state: 'delivered', attempts: 2 });
  });

  it('rejects an unbounded request id', async () => {
    const { options } = harness();
    const exit = await run(
      Effect.gen(function* () {
        const ledger = yield* makeTouchpointLedger(options());
        return yield* Effect.exit(ledger.submit(submission('')));
      }),
    );
    expect(exit._tag).toBe('Failure');
  });

  it('runs retries through the Node timer-wheel Layer on the Effect Clock', async () => {
    const { sent, options } = harness(['retry', 'delivered']);
    const record = await Effect.runPromise(
      Effect.gen(function* () {
        const ledger = yield* makeTouchpointLedger(options());
        yield* ledger.submit(submission('r1'));
        yield* TestClock.adjust(1_000);
        // Delivery commits are promise-backed; let them settle after the wake fires.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
        return yield* ledger.lookup('r1');
      }).pipe(Effect.provide(LifecycleScheduler.layerNode.pipe(Layer.provideMerge(TestClock.layer()))), Effect.scoped),
    );
    expect(sent).toHaveLength(2);
    expect(record?.state).toBe('delivered');
  });
});
