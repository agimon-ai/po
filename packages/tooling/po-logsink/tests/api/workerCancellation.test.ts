import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { createAsyncLogQueryReader } from '../../src/api/queries.js';
import { createNodeLogStorageHost } from '../../src/bin/nodeHost.js';
import { LogStorageService } from '../../src/services/LogStorageService.js';

const entry = new URL('../../dist/api/queryWorker.mjs', import.meta.url);
const search = {
  startTime: '2023-11-14T00:00:00Z',
  endTime: '2023-11-15T00:00:00Z',
  query: 'needle',
  mode: 'fts',
  limit: 1,
} as const;
let directory: string;
let dbPath: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'po-worker-cancel-'));
  dbPath = join(directory, 'logs.db');
  const storage = new LogStorageService(createNodeLogStorageHost());
  try {
    await storage.initializeDatabase(dbPath);
  } finally {
    await storage.disconnect();
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i<100000)
INSERT INTO logs(id,timestamp,level,message,service,session_id,created_at)
SELECT i,1700000000000+i,'info','needle','test','present',1700000000000+i FROM rows`);
  } finally {
    db.close();
  }
}, 30000);
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});
async function cpu(worker: Worker) {
  const { user, system } = await worker.cpuUsage();
  return (user + system) / 1000;
}

it.each(['matching', 'post-filtered', 'deadline'])(
  'stops real worker CPU on %s FTS cancellation',
  async (scenario) => {
    const workers: Worker[] = [];
    const reader = createAsyncLogQueryReader({
      dbPath,
      workerFactory: (_, options) => {
        const worker = new Worker(entry, options);
        workers.push(worker);
        return worker;
      },
    });
    try {
      await expect(reader.search(search)).resolves.toMatchObject({ count: 1 });
      const worker = workers[0]!;
      const posts = vi.spyOn(worker, 'postMessage');
      const ack = once(worker, 'message', { signal: AbortSignal.timeout(1500) }).then(([response]) => ({
        response,
        at: performance.now(),
      }));
      const start = await cpu(worker);
      const controller = new AbortController();
      const deadline = scenario === 'deadline';
      const signal = Object.assign(controller.signal, deadline ? { deadlineAt: Date.now() + 40 } : {});
      let cancelledAt = performance.now() + 40;
      const result = expect(
        reader.search(
          {
            ...search,
            includeTotal: scenario !== 'post-filtered',
            ...(scenario === 'post-filtered' ? { agentName: 'absent' } : {}),
          },
          signal,
        ),
      ).rejects.toThrow(deadline ? 'timed out' : 'cancel active');
      const queued = new AbortController();
      const waiting = expect(reader.search(search, queued.signal)).rejects.toThrow('cancel queued');
      const queuedAt = performance.now();
      queued.abort(new Error('cancel queued'));
      await waiting;
      const queuedMs = performance.now() - queuedAt;
      // Observe actual worker scheduling rather than assuming 10ms of wall time implies CPU time.
      let busyMs = 0;
      const sampleUntil = performance.now() + 35;
      do {
        await delay(3);
        busyMs = (await cpu(worker)) - start;
      } while (busyMs <= 1 && performance.now() < sampleUntil);
      if (!deadline) {
        cancelledAt = performance.now();
        controller.abort(new Error('cancel active'));
      }
      const [, { response, at }] = await Promise.all([result, ack]);
      // Allow the reply turn to finish within the cancellation budget before sampling idle CPU.
      await delay(50);
      expect(performance.now() - cancelledAt).toBeLessThan(250);
      const stopped = await cpu(worker);
      await delay(100);
      const idleMs = (await cpu(worker)) - stopped;
      console.info({ scenario, busyMs, queuedMs, ackMs: at - cancelledAt, idleMs });
      expect(response.ok).toBe(false);
      expect(busyMs).toBeGreaterThan(1);
      expect(idleMs).toBeLessThan(5);
      expect(posts).toHaveBeenCalledTimes(1);
      await expect(reader.search(search)).resolves.toMatchObject({ count: 1 });
      expect(workers).toHaveLength(1);
    } finally {
      await reader.close();
    }
  },
  15_000,
);

it('bounds quarantine while native SQLite calls delay actual thread exit', async () => {
  // Deliberately omit the cooperative UDF in the first two workers.
  const blocked = `const {parentPort}=require('node:worker_threads');
const db=new (require('node:sqlite').DatabaseSync)(':memory:');
parentPort.once('message',()=>{
 parentPort.postMessage('started');
 db.exec('WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<10000000) SELECT sum(i) FROM r');
});`;
  const workers: Worker[] = [];
  const exits: number[] = [];
  const retired: number[] = [];
  let live = 0;
  let peak = 0;
  const reader = createAsyncLogQueryReader({
    dbPath,
    workerFactory: (_, options) => {
      const worker =
        workers.length < 2 ? new Worker(blocked, { eval: true, execArgv: [] }) : new Worker(entry, options);
      workers.push(worker);
      peak = Math.max(peak, ++live);
      worker.once('exit', () => {
        live--;
        exits.push(performance.now());
      });
      const terminate = worker.terminate.bind(worker);
      vi.spyOn(worker, 'terminate').mockImplementation(() => {
        retired.push(performance.now());
        return terminate();
      });
      return worker;
    },
  });
  try {
    const aborts: number[] = [];
    for (let i = 0; i < 2; i++) {
      const controller = new AbortController();
      const result = expect(reader.search(search, controller.signal)).rejects.toThrow('cancel native');
      await once(workers[i]!, 'message');
      aborts.push(performance.now());
      controller.abort(new Error('cancel native'));
      await result;
      await vi.waitFor(() => expect(retired).toHaveLength(i + 1));
    }
    await expect(reader.search(search)).resolves.toMatchObject({ count: 1 });
    expect(peak).toBe(2);
    await vi.waitFor(() => expect(exits).toHaveLength(2), { timeout: 5000 });
    console.info({
      peak,
      quarantineMs: retired.map((t, i) => t - aborts[i]!),
      exitMs: exits.map((t, i) => t - aborts[i]!),
    });
  } finally {
    await reader.close();
  }
}, 10000);
