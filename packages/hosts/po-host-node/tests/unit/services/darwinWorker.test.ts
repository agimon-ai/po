import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';

import { expect, it, vi } from 'vitest';

import { createDarwinDriver } from '../../../src/services/nodeDirectoryWatch/physicalWatchDriver';

it('multiplexes readiness, rejects pending operations on exit, and ignores stale generations', async () => {
  const threads: EventEmitter[] = [];
  const restart = vi.fn();
  const driver = createDarwinDriver('info', restart, () => {
    const thread = Object.assign(new EventEmitter(), {
      ref: vi.fn(),
      unref: vi.fn(),
      postMessage: vi.fn(),
      terminate: vi.fn(),
    });
    threads.push(thread);
    return thread as unknown as Worker;
  });
  const sink = { onEvent: vi.fn(), onError: vi.fn() };
  const request = { path: 'dir', recursive: false };
  expect(threads).toHaveLength(0);
  const first = driver.open(request, sink);
  const second = driver.open(request, sink);
  const third = driver.open(request, sink);
  expect(threads).toHaveLength(1);
  const original = threads[0]!;
  for (const watchId of [1, 2]) original.emit('message', { type: 'ready', watchId, workerGeneration: 1 });
  const closing = (await first).close();
  await second;
  original.emit('exit', 1);
  await expect(closing).rejects.toThrow('exited');
  await expect(third).rejects.toThrow('exited');
  expect(sink.onError).toHaveBeenCalledOnce();
  expect(threads).toHaveLength(1);
  const next = driver.open(request, sink);
  await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
  const fresh = threads[1]!;
  fresh.emit('message', { type: 'ready', watchId: 4, workerGeneration: 2 });
  fresh.emit('message', { type: 'event', watchId: 4, workerGeneration: 1 });
  expect(sink.onEvent).not.toHaveBeenCalled();
  const done = vi.fn();
  const closed = (await next).close().then(done);
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  fresh.emit('message', { type: 'closed', watchId: 4, workerGeneration: 2 });
  await closed;
  expect(done).toHaveBeenCalledOnce();
  await driver.shutdown();
});
