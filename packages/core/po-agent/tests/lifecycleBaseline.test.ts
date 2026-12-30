import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';

import { it, expect } from 'vitest';

import { Harness, MemoryStorage, InboxDoc, LiveDoc, createRegistry } from '../src/exports';
import { agent, ctx, reply, scriptedModels, reopenable, type Turn } from './harnessFixture';

const cases = ['idle', 'stream', 'mixed', 'tool', 'stop', 'recovery'] as const;
type Scenario = (typeof cases)[number];

async function exercise(kind: Scenario, content: string, depth: number, calls: Record<string, number>) {
  let interrupted = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const registry = createRegistry();
  registry.install({
    name: 'probe',
    tools: [
      {
        name: 'probe',
        description: 'Wait for steer',
        parameters: { type: 'object', properties: {} },
        async execute() {
          entered.resolve();
          await release.promise;
          return { output: [{ type: 'text', text: 'ok' }] };
        },
      },
    ],
  });
  const turn: Turn = (stream, options) => {
    if (kind === 'tool') {
      stream.push({
        type: 'done',
        reason: 'toolUse',
        message: reply('', {
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'call', name: 'probe', arguments: {} }],
        }),
      });
      return;
    }
    stream.push({ type: 'start', partial: reply('partial') });
    options?.signal?.addEventListener(
      'abort',
      () => {
        interrupted = true;
        stream.push({ type: 'error', reason: 'aborted', error: reply('partial', { stopReason: 'aborted' }) });
      },
      { once: true },
    );
    entered.resolve();
  };
  const { models, requests } = scriptedModels(kind === 'idle' ? [] : [turn]);
  const storage = new Proxy(reopenable(new MemoryStorage()), {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const k = String(key);
        calls[k] = (calls[k] ?? 0) + 1;
        return Reflect.apply(value, target, args);
      };
    },
  });
  const open = () =>
    Harness.open(
      storage,
      { registry, models, settings: { steeringMode: 'all', followUpMode: 'all', afterFailedRun: 'continue' } },
      ctx,
    );
  let harness = await open();
  try {
    const lane = await harness.root(ctx, {
      agent: { ...agent, extensions: [registry.snapshot().extension('probe')!] },
    });
    const prompt = await lane.submit({ type: 'input', content }, ctx);
    if (kind === 'idle') {
      await prompt.wait(ctx);
      return requests.length;
    }
    await entered.promise;
    const runId = (await harness.snapshot(LiveDoc, lane.id, ctx))!.run!.runId!;
    if (kind === 'stop') {
      const committing = Promise.withResolvers<void>();
      const stop = lane.abortRun(runId, ctx, async () => {
        committing.resolve();
        await release.promise;
      });
      await committing.promise;
      if (interrupted || requests.length !== 1) throw Error('unexpected request before commit');
      release.resolve();
      await stop;
      if ((await prompt.wait(ctx)).status !== 'unanswered') throw Error('Stop lost');
    } else if (kind === 'recovery') {
      const queued = await lane.submit({ type: 'input', content: 'later', whenBusy: 'followUp', onAbort: 'keep' }, ctx);
      await lane.abort(ctx, { wait: 'reached' });
      await lane.commit(async (tx) => {
        (await tx.doc(LiveDoc, lane.id)).pendingBoundary = { failedRunId: runId, reason: 'faulted' };
      }, ctx);
      await harness.close(ctx);
      harness = await open();
      if ((await (await harness.submission(queued.id, ctx))!.wait(ctx)).status !== 'done')
        throw Error('recovery failed');
    } else {
      if (depth)
        await lane.commit(async (tx) => {
          const inbox = await tx.doc(InboxDoc, lane.id);
          for (let i = 0; i < depth; i++) {
            const { id } = await tx.createSubmission({ conversationId: lane.id, type: 'input', status: 'queued' });
            inbox.items.push({ id, content: String(i), mode: i % 2 ? 'followUp' : 'steer' });
          }
        }, ctx);
      await lane.submit({ type: 'input', content: 'only-first', whenBusy: 'steer', expectedRunId: runId }, ctx);
      if (kind === 'tool') release.resolve();
      else if (process.env.PO_MANUAL_PREEMPT === '1') await lane.preemptRun(runId, ctx);
      await lane.waitForIdle(ctx);
      if (requests[1]?.filter((x) => x === 'only-first').length !== 1 || requests[1].includes('1'))
        throw Error('wrong placement');
    }
    return requests.length;
  } finally {
    release.resolve();
    await harness.close(ctx);
  }
}

it.each(cases)('lifecycle barriers: %s', async (kind) => {
  expect(await exercise(kind, 'first', kind === 'mixed' ? 4 : 0, {})).toBe(
    kind === 'idle' || kind === 'stop' ? 1 : kind === 'mixed' ? 3 : 2,
  );
});

const output = process.env.PO_LIFECYCLE_OUTPUT;
it.runIf(output)(
  'warmed lifecycle measurements',
  async () => {
    if (!global.gc) throw Error('run with --expose-gc');
    const rows = [];
    function sum(node: { selfSize: number; children: (typeof node)[] }): number {
      return node.selfSize + node.children.reduce((n, c) => n + sum(c), 0);
    }
    const rounds = Number(process.env.PO_ROUNDS ?? 20);
    for (const kind of cases) {
      for (const [bytes, depth, concurrency] of [
        [32, 0, 1],
        [8192, 0, 1],
        [32, 0, 10],
        [32, 0, 100],
        ...(kind === 'mixed'
          ? [
              [32, 100, 1],
              [32, 1000, 1],
            ]
          : []),
      ]) {
        const steady = process.env.PO_STEADY === '1';
        const iterations = steady ? Math.ceil(rounds / concurrency! / (depth ? depth / 10 : 1)) : rounds;
        const payload = 'x'.repeat(bytes!);
        const calls: Record<string, number> = {};
        const latencyMs: number[] = [];
        let requests = 0;
        const batch = async () =>
          Promise.all(
            Array.from({ length: concurrency! }, async () => {
              const start = performance.now();
              const count = await exercise(kind, payload, kind === 'mixed' ? depth || 10 : 0, calls);
              requests += count;
              latencyMs.push(performance.now() - start);
            }),
          );
        for (let i = 0; i < (steady ? Math.ceil(iterations / 2) : 1); i++) await batch();
        latencyMs.length = 0;
        requests = 0;
        for (const key of Object.keys(calls)) calls[key] = 0;
        global.gc();
        const heap = process.memoryUsage().heapUsed;
        const cpu = process.cpuUsage();
        const start = performance.now();
        for (let i = 0; i < iterations; i++) await batch();
        const ms = performance.now() - start;
        const { user, system } = process.cpuUsage(cpu);
        global.gc();
        const retained = process.memoryUsage().heapUsed - heap;
        const n = latencyMs.length;
        const sorted = latencyMs.toSorted((a, b) => a - b);
        const result = {
          kind,
          bytes,
          depth: kind === 'mixed' ? depth || 10 : 0,
          concurrency,
          requests,
          n,
          ms,
          cpuUsPerOp: (user + system) / n,
          opsPerSec: (n * 1000) / ms,
          p50: sorted[Math.ceil(n * 0.5) - 1],
          p95: sorted[Math.ceil(n * 0.95) - 1],
          retained,
          postGcHeap: heap + retained,
          calls: { ...calls },
          latencyMs: [...latencyMs],
        };
        const profiler = new Session();
        profiler.connect();
        try {
          await profiler.post('HeapProfiler.startSampling', {
            samplingInterval: 32768,
            includeObjectsCollectedByMajorGC: true,
            includeObjectsCollectedByMinorGC: true,
          });
          await batch();
          const { profile } = await profiler.post('HeapProfiler.stopSampling');
          rows.push({ ...result, sampledBytesPerOp: sum(profile.head) / concurrency! });
        } finally {
          profiler.disconnect();
        }
        writeFileSync(
          output!,
          JSON.stringify({
            node: process.version,
            arch: process.arch,
            manualPreempt: process.env.PO_MANUAL_PREEMPT === '1',
            rounds,
            rows,
          }),
        );
      }
    }
  },
  600000,
);
