import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { transcriptDrain } from '../../../src/services/transcriptDrain';

function fixture() {
  let next = 0;
  const requestId = 'private-key';
  const sessionId = 'owner';
  const head = {
    sessionId,
    requestId,
    content: 'private-output',
    customType: 'po-task-notify',
    display: true,
    count: 1,
    createdAt: Date.now(),
  };
  const store = {
    transcriptCount: 1,
    peekTranscript: vi.fn(async () => (next === 0 ? head : undefined)),
    ackTranscript: vi.fn(async (key: string) => {
      if (key === requestId) next++;
    }),
  };
  const receipts = new Set<string>();
  const append = vi.fn(async (_type: string, _data: unknown, key: string) => {
    receipts.add(key);
    return 'entry';
  });
  const report = vi.fn();
  const controller = new AbortController();
  const input = {
    invocation: { runExit: Effect.runPromiseExit },
    store,
    sessionId,
    signal: controller.signal,
    append,
    report,
  };
  return { store, receipts, input, controller, append, report, kick: transcriptDrain(input) };
}

describe('committed Task transcript recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('measures a burst behind one consumer', async () => {
    vi.useRealTimers();
    const times: number[] = [];
    for (let i = 0; i < 23; i++) {
      const { kick, store, append, controller } = fixture();
      const start = performance.now();
      for (let j = 0; j < 1000; j++) kick();
      await new Promise<void>((resolve) => setImmediate(resolve));
      times.push(performance.now() - start);
      expect(store.peekTranscript).toHaveBeenCalledTimes(2);
      expect(append).toHaveBeenCalledOnce();
      expect(store.ackTranscript).toHaveBeenCalledOnce();
      controller.abort();
    }
    const sorted = times.slice(3).sort((a, b) => a - b);
    console.info(JSON.stringify({ kicks: 1000, peeks: 2, burstMs: [(sorted[9] + sorted[10]) / 2, sorted[18]] }));
  });

  it('coalesces a kick during an empty read without losing the arriving record', async () => {
    const { kick, store, append } = fixture();
    store.peekTranscript.mockResolvedValueOnce(undefined);
    kick();
    kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(append).toHaveBeenCalledOnce();
    expect(store.ackTranscript).toHaveBeenCalledOnce();
  });

  it.each(['read', 'append', 'ack'] as const)(
    'retries %s failure without advancing early or leaking content',
    async (stage) => {
      const { kick, store, append, report, receipts } = fixture();
      ({ read: store.peekTranscript, append, ack: store.ackTranscript })[stage].mockRejectedValueOnce(
        new Error('private-output'),
      );
      kick();
      await vi.advanceTimersByTimeAsync(249);
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ stage, failures: 1, count: 1 }));
      expect(JSON.stringify(report.mock.calls)).not.toContain('private');
      for (let i = 0; i < 1000; i++) kick();
      expect(store.peekTranscript).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect([...receipts]).toEqual(['private-key']);
      expect(append).toHaveBeenCalledTimes(stage === 'read' ? 1 : 2);
      expect(await store.peekTranscript()).toBeUndefined();
    },
  );

  it('reports a permanent stall without accumulating waiters or repeating the host call', async () => {
    const { kick, store, append, report, controller } = fixture();
    append.mockImplementation(() => new Promise<string>(() => {}));
    kick();
    await vi.advanceTimersByTimeAsync(0);
    store.transcriptCount = 1000;
    for (let i = 0; i < 1000; i++) kick();
    await vi.advanceTimersByTimeAsync(120000);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ stalled: true, ageMs: 30000, count: 1000 }));
    expect(append).toHaveBeenCalledOnce();
    expect(store.peekTranscript).toHaveBeenCalledOnce();
    expect(store.ackTranscript).not.toHaveBeenCalled();
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves a confirmed but unacknowledged write to the replacement owner', async () => {
    const { kick, store, input, controller, append, receipts } = fixture();
    let resolve!: (id: string) => void;
    const gate = new Promise<string>((done) => {
      resolve = done;
    });
    append.mockImplementationOnce(async (_type, _data, key) => {
      receipts.add(key);
      return gate;
    });
    kick();
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    transcriptDrain({ ...input, signal: new AbortController().signal })();
    await vi.advanceTimersByTimeAsync(0);
    resolve('entry');
    await vi.advanceTimersByTimeAsync(0);
    expect(append).toHaveBeenCalledTimes(2);
    expect(receipts.size).toBe(1);
    expect(store.ackTranscript).toHaveBeenCalledOnce();
  });

  it.each(['owner', 'unsupported'] as const)('retains a blocked head with capped retries: %s', async (stage) => {
    const { input, controller, report, store, append } = fixture();
    const kick = transcriptDrain(
      stage === 'owner' ? { ...input, sessionId: 'other' } : { ...input, append: undefined },
    );
    kick();
    await vi.advanceTimersByTimeAsync(31750);
    expect(report).toHaveBeenCalledTimes(8);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ stage, failures: 8 }));
    await vi.advanceTimersByTimeAsync(30000);
    expect(report).toHaveBeenCalledTimes(9);
    controller.abort();
    kick();
    await vi.advanceTimersByTimeAsync(60000);
    expect(report).toHaveBeenCalledTimes(9);
    expect(append).not.toHaveBeenCalled();
    expect(store.ackTranscript).not.toHaveBeenCalled();
  });
});
