import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { Effect, Fiber, Stream, SubscriptionRef } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  type AgentCommitBatch,
  type ConversationId,
  type ConversationView,
  FOLLOWER_BUFFER,
  type Harness,
  openConversationTransport,
} from '../src/exports';
import { CONTROL_HARD_LIMIT_FACTOR } from '../src/services/transport';

const CONVERSATION = 1 as ConversationId;
const BURST = FOLLOWER_BUFFER * 2;
const SLOW_FOLLOWER_MS = 1;

type Observer = Parameters<Harness['observeConversation']>[1];

function view(inbox: number, run?: number): ConversationView {
  return {
    conversation: { id: CONVERSATION } as ConversationView['conversation'],
    entries: [],
    docs: {
      'pi.inbox': { items: Array.from({ length: inbox }, (_, id) => ({ id, mode: 'followUp' })) },
      'pi.live': run === undefined ? {} : { run: { taskId: run, inputs: [run] } },
    } as unknown as ConversationView['docs'],
  };
}

async function fixture() {
  let observer: Observer | undefined;
  const harness = {
    observeConversation: async (_id: ConversationId, next: Observer) => {
      observer = next;
      return { value: view(0, 1), detach: () => {} };
    },
  } as unknown as Harness;
  const transport = await openConversationTransport(harness, CONVERSATION, BACKGROUND_CONTEXT);
  let revision = 0;
  const commit = (next: ConversationView): void =>
    observer!.advance({ kind: 'value', value: next, ops: [], retired: false } as never, BACKGROUND_CONTEXT);
  return { transport, commit, next: () => view(++revision, 1) };
}

describe('conversation transport', () => {
  it('publishes without waiting for a blocked control subscriber, flags overload once, and drops nothing below the hard cap', async () => {
    const { transport, commit, next } = await fixture();
    const delivered: AgentCommitBatch[] = [];
    const overloads: number[] = [];
    const { promise: unblocked, resolve: unblock } = Promise.withResolvers<void>();
    const stop = transport.subscribeControl(
      async (batch) => {
        await unblocked;
        delivered.push(batch);
      },
      (error) => {
        throw error;
      },
      // Soft limit crossed, hard limit (CONTROL_HARD_LIMIT_FACTOR times) not reached.
      { maxQueueDepth: BURST, onQueueOverload: ({ depth }) => overloads.push(depth) },
    );
    // A listener that waits on the writer would deadlock a blocking publish; this one returns at once.
    for (let index = 0; index < BURST; index++) commit(next());
    commit(view(0));
    expect(overloads).toEqual([BURST + 1]);
    unblock();
    await stop();
    expect(delivered.map((batch) => batch.conversationSeq)).toEqual(
      Array.from({ length: BURST + 1 }, (_, index) => index + 1),
    );
    expect(delivered.at(-1)!.events.map((event) => event.type)).toContain('run_end');
    expect(Effect.runSync(SubscriptionRef.get(transport.inbox))?.items).toEqual([]);
    await transport.close();
  });

  it('quarantines a control subscriber that never drains, reports it once, and lets close finish', async () => {
    const { transport, commit, next } = await fixture();
    const reported: unknown[] = [];
    let calls = 0;
    const stop = transport.subscribeControl(
      async () => {
        calls++;
        await new Promise<never>(() => undefined);
      },
      (error) => reported.push(error),
      { maxQueueDepth: 2 },
    );
    // The listener takes the first batch and never finishes it; the rest pile up behind it.
    commit(next());
    await new Promise((resolve) => setImmediate(resolve));
    for (let index = 0; index < 9; index++) commit(next());
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ _tag: 'OverloadError', depth: 2 * CONTROL_HARD_LIMIT_FACTOR });
    await stop();
    await transport.close();
  });

  it('bounds aggregate pending bytes across stalled controls and drains every admitted batch', async () => {
    const { transport, commit } = await fixture();
    const budget = { used: 0 };
    const limit = 512 * 1024;
    const gate = Promise.withResolvers<void>();
    const reports: unknown[] = [];
    const deliveries: AgentCommitBatch[][] = [[], []];
    for (const batches of deliveries) {
      transport.subscribeControl(
        async (batch) => {
          batches.push(batch);
          await gate.promise;
        },
        (error) => reports.push(error),
        { queueBudget: budget, maxQueueBytes: limit },
      );
    }
    commit(view(1, 1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(deliveries.map((batches) => batches.length)).toEqual([1, 1]);
    const mode = '界'.repeat(8192);
    const base = view(1, 1);
    let peak = 0;
    for (let id = 2; id <= 513; id++) {
      commit({ ...base, docs: { ...base.docs, 'pi.inbox': { items: [{ id, mode }] } } });
      peak = Math.max(peak, budget.used);
    }
    expect(peak).toBeGreaterThan(limit - 32 * 1024);
    expect(peak).toBeLessThanOrEqual(limit);
    expect(budget.used).toBe(peak);
    expect(reports).toMatchObject(Array.from({ length: 2 }, () => ({ _tag: 'OverloadError', estimatedBytes: peak })));
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(budget.used).toBe(0);
    let drained = 0;
    for (const batches of deliveries) {
      expect(batches.map((batch) => batch.conversationSeq)).toEqual(
        Array.from({ length: batches.length }, (_, i) => i + 1),
      );
      for (const batch of batches.slice(1)) drained += Buffer.byteLength(JSON.stringify(batch.events));
    }
    expect(drained).toBe(peak);
    const recovered: number[] = [];
    const stop = transport.subscribeControl(
      async (batch) => {
        recovered.push(batch.conversationSeq);
      },
      (error) => reports.push(error),
      { queueBudget: budget, maxQueueBytes: limit },
    );
    commit(view(0));
    await stop();
    expect(recovered).toEqual([514]);
    expect(budget.used).toBe(0);
    await transport.close();
  });

  it('counts a shared picture once, but still bounds the same amount of text', async () => {
    const data = 'A'.repeat(5_700_000);
    for (const [type, overloaded] of [
      ['image', 0],
      ['text', 1],
    ] as const) {
      const { transport, commit } = await fixture();
      const gate = Promise.withResolvers<void>();
      const overloads: number[] = [];
      const reports: unknown[] = [];
      transport.subscribeControl(
        () => gate.promise,
        (error) => reports.push(error),
        {
          queueBudget: { used: 0 },
          onQueueOverload: ({ estimatedBytes }) => overloads.push(estimatedBytes),
        },
      );
      const base = view(1, 1);
      for (let id = 1; id <= 4; id++)
        commit({
          ...base,
          docs: { ...base.docs, 'pi.inbox': { items: [{ id, mode: { type, data } }] } },
        } as never);
      expect(overloads.length > 0 ? 1 : 0).toBe(overloaded);
      expect(reports.length > 0 ? 1 : 0).toBe(overloaded);
      gate.resolve();
      await transport.close();
    }
  });

  it('checks UTF-8 against downstream reservations before admitting another control batch', async () => {
    const { transport, commit } = await fixture();
    const budget = { used: 200 };
    const delivered: number[] = [];
    const reported: unknown[] = [];
    transport.subscribeControl(
      async (batch) => {
        delivered.push(batch.conversationSeq);
      },
      (error) => reported.push(error),
      {
        queueBudget: budget,
        maxQueueBytes: 512,
      },
    );
    commit(view(1, 1));
    const admitted = budget.used;
    expect(admitted).toBeGreaterThan(200);
    const next = view(2, 1);
    commit({ ...next, docs: { ...next.docs, 'pi.inbox': { items: [{ id: 2, mode: '界'.repeat(80) }] } } });
    expect(budget.used).toBe(admitted);
    expect(reported).toMatchObject([{ _tag: 'OverloadError', estimatedBytes: admitted }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(delivered).toEqual([1]);
    expect(budget.used).toBe(200);
    await transport.close();
  });

  it('gives a slow follower a bounded resync instead of the batches that slid out', async () => {
    const { transport, commit, next } = await fixture();
    const fiber = Effect.runFork(
      transport.subscribeFollower().pipe(
        // A follower busy with each batch, as a socket writer is.
        Stream.mapEffect((batch) => Effect.as(Effect.sleep(SLOW_FOLLOWER_MS), batch)),
        Stream.takeUntil((batch) => batch.resync !== undefined),
        Stream.runCollect,
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    commit(next());
    await new Promise((resolve) => setImmediate(resolve));
    for (let index = 1; index < BURST; index++) commit(next());
    const batches = await Effect.runPromise(Fiber.join(fiber));
    expect(batches.length).toBeLessThan(BURST);
    const last = batches.at(-1)!;
    expect(last.conversationSeq).toBe(BURST);
    expect(last.resync).toMatchObject({ entries: [], truncated: false });
    expect(last.resync!.inbox?.items).toHaveLength(BURST);
    expect(batches.slice(0, -1).every((batch) => batch.resync === undefined)).toBe(true);
    await transport.close();
  });
});
