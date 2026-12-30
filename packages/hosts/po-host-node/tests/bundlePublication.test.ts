import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';

import { createPluginBundlePublication } from '../src/services/bundlePublication';

const started: SigningWorker[] = [];
class SigningWorker extends EventEmitter {
  readonly id: string;
  constructor(_url: URL, options: { workerData: { assetsDir: string } }) {
    super();
    this.id = options.workerData.assetsDir;
    if (this.id === 'invalid') throw new Error('worker startup failed');
    started.push(this);
  }
  finish() {
    this.emit('message', { assetsDir: this.id, signed: { manifest: { revision: 1 } } });
    this.emit('exit', 0);
  }
  async terminate() {
    this.emit('exit', 1);
    return 1;
  }
}
vi.mock('node:worker_threads', async (original) => ({
  ...(await original<typeof import('node:worker_threads')>()),
  get Worker() {
    return SigningWorker;
  },
}));

function fixture() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'po-publication-'));
  const notice = vi.fn();
  const publisher = createPluginBundlePublication(state, notice, undefined, new URL('file:///worker.js'));
  onTestFinished(async () => {
    await publisher.close();
    fs.rmSync(state, { recursive: true, force: true });
    started.length = 0;
  });
  return { publisher, notice, submit: (id: string) => publisher.prepare(id, id) };
}

it('bounds a stalled flood, coalesces even at capacity and drains FIFO before retry', async () => {
  const { submit, notice } = fixture();
  const ids = Array.from({ length: 34 }, (_, i) => String(i));
  const jobs = ids.map(submit);
  expect(started).toHaveLength(2);
  expect(submit('0')).toBe(jobs[0]);
  expect(submit('33')).toBe(jobs[33]);
  for (let i = 0; i < 500; i++) expect(await submit(`extra-${String(i)}`)).toBeUndefined();
  expect(notice).toHaveBeenCalledTimes(500);
  for (const [i, job] of jobs.entries()) {
    expect(started).toHaveLength(Math.min(i + 2, jobs.length));
    started[i].finish();
    expect((await job)?.assetsDir).toBe(ids[i]);
  }
  for (let i = 0; i < 500; i++) {
    const id = `extra-${String(i)}`;
    const retry = submit(id);
    started[jobs.length + i].finish();
    expect((await retry)?.assetsDir).toBe(id);
  }
  expect(started).toHaveLength(534);
});

it('unlinks released jobs, survives startup failure and cancels queued jobs on close', async () => {
  const { publisher, submit } = fixture();
  const active = [submit('a'), submit('b')];
  const released = submit('c');
  publisher.release('c');
  expect(await released).toBeUndefined();
  const failed = submit('invalid');
  const remaining = [submit('c'), submit('d')];
  started[0].finish();
  await expect(failed).rejects.toThrow('worker startup failed');
  expect(started.map((worker) => worker.id)).toEqual(['a', 'b', 'c']);
  await publisher.close();
  expect(await Promise.all([active[1], ...remaining])).toEqual([undefined, undefined, undefined]);
  expect(started).toHaveLength(3);
});
