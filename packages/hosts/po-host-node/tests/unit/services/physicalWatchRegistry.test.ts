import { join } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { createNodePhysicalWatchRegistry } from '../../../src/services/nodeDirectoryWatch';
import type {
  PhysicalWatchDriver,
  PhysicalWatchHandle,
  PhysicalWatchSink,
} from '../../../src/services/nodeDirectoryWatch/physicalWatchDriver';

function fixture(platform: NodeJS.Platform = 'darwin') {
  const close = vi.fn(async () => {});
  const open = vi.fn<PhysicalWatchDriver['open']>(async () => ({ close }));
  const shutdown = vi.fn(async () => {});
  const stat = vi.fn(async () => ({ dev: 1, ino: 1, isDirectory: () => true }));
  const registry = createNodePhysicalWatchRegistry({ driver: { open, shutdown }, platform, stat, shutdownMs: 100 });
  const acquire = (
    path = 'dir',
    recursive = false,
    sink: PhysicalWatchSink = { onEvent: vi.fn(), onError: vi.fn() },
    signal?: AbortSignal,
  ) => registry.acquire({ path, recursive }, sink, signal);
  return { open, close, registry, acquire, shutdown, stat };
}
afterEach(() => {
  vi.useRealTimers();
});
it('coalesces normalized paths, ignores independently aborted waiters and acknowledges late handles', async () => {
  const { registry, acquire, open, close } = fixture('linux');
  const gate = Promise.withResolvers<PhysicalWatchHandle>();
  open.mockReturnValueOnce(gate.promise);
  const controller = new AbortController();
  const aborted = acquire('./dir', false, undefined, controller.signal);
  const many = Promise.all(Array.from({ length: 50 }, () => acquire()));
  await Promise.resolve();
  controller.abort();
  await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
  expect(open).toHaveBeenCalledTimes(1);
  gate.resolve({ close });
  for (const lease of await many) {
    lease.release();
    lease.release();
  }
  expect(close).toHaveBeenCalledTimes(1);
  const late = Promise.withResolvers<PhysicalWatchHandle>();
  open.mockReturnValueOnce(late.promise);
  const pending = acquire();
  await Promise.resolve();
  const stopping = registry.shutdown();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  late.resolve({ close });
  await stopping;
  expect(registry.stats()).toMatchObject({
    physicalIdle: 0,
    logicalSubscriptions: 0,
    pendingOpens: 0,
    acknowledgedCloses: 2,
  });
  await expect(acquire()).rejects.toThrow('shut down');
});
it('keeps shallow coverage on failure, upgrades before close and filters direct children', async () => {
  const { registry, acquire, open, close } = fixture();
  const shallow = { onEvent: vi.fn(), onError: vi.fn() };
  await acquire('dir', false, shallow);
  open.mockRejectedValueOnce(new Error('denied'));
  await expect(acquire('dir', true)).rejects.toThrow('denied');
  expect(registry.stats().upgradeFailures).toBe(1);
  const gate = Promise.withResolvers<PhysicalWatchHandle>();
  open.mockReturnValueOnce(gate.promise);
  const upgrade = acquire('dir', true);
  await Promise.resolve();
  expect(close).not.toHaveBeenCalled();
  gate.resolve({ close });
  (await upgrade).release();
  expect(close).toHaveBeenCalledOnce();
  const sink = open.mock.calls[2]![1];
  for (const filename of [join('nested', 'file'), 'direct', null]) sink.onEvent({ eventType: 'change', filename });
  await vi.waitFor(() =>
    expect(shallow.onEvent.mock.calls.map(([event]) => event.filename)).toEqual([null, 'direct', null]),
  );
  expect(registry.stats().physicalActive).toBe(1);
  await registry.shutdown();
});
it('limits parked entries, refreshes LRU, expires and rechecks identity', async () => {
  vi.useFakeTimers();
  const { registry, acquire, stat } = fixture();
  for (let i = 0; i < 30; i++) (await acquire()).release();
  expect(registry.stats()).toMatchObject({ opens: 1, idleHits: 29 });
  stat.mockResolvedValueOnce({ dev: 1, ino: 2, isDirectory: () => true });
  (await acquire()).release();
  expect(registry.stats().opens).toBe(2);
  for (let i = 0; i < 64; i++) (await acquire(String(i))).release();
  (await acquire('0')).release();
  (await acquire('64')).release();
  expect(registry.stats()).toMatchObject({ physicalIdle: 64, evictions: 2, idleHits: 30 });
  (await acquire('0')).release();
  expect(registry.stats().idleHits).toBe(31);
  await vi.advanceTimersByTimeAsync(5000);
  expect(registry.stats().physicalIdle).toBe(0);
  await registry.shutdown();
  expect(vi.getTimerCount()).toBe(0);
});
it.each(['EMFILE', 'ENOSPC'])('evicts parked watches before retrying %s once', async (code) => {
  const { registry, acquire, open, close } = fixture();
  (await acquire()).release();
  open.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
  await acquire('other');
  expect(open).toHaveBeenCalledTimes(3);
  expect(close).toHaveBeenCalledOnce();
  await registry.shutdown();
});
it('isolates throwing and blocked subscribers and signals overflow', async () => {
  const { registry, acquire, open } = fixture();
  const gate = Promise.withResolvers<void>();
  const slow = vi.fn(() => gate.promise);
  const fast = vi.fn();
  for (const onEvent of [
    slow,
    fast,
    () => {
      throw new Error('consumer');
    },
  ])
    await acquire('dir', false, { onEvent, onError: vi.fn() });
  const sink = open.mock.calls[0]![1];
  for (let i = 0; i < 300; i++) {
    sink.onEvent({ eventType: 'change', filename: 'file' });
    await Promise.resolve();
  }
  expect(fast).toHaveBeenCalledTimes(300);
  expect(slow).toHaveBeenCalledOnce();
  gate.resolve();
  await vi.waitFor(() => expect(slow).toHaveBeenCalledWith({ eventType: 'overflow', filename: null }));
  await registry.shutdown();
});
it('reports a hung close and terminates the driver', async () => {
  vi.useFakeTimers();
  const { registry, acquire, close, shutdown } = fixture();
  close.mockReturnValueOnce(new Promise(() => {}));
  await acquire();
  const check = expect(registry.shutdown()).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(100);
  await check;
  expect(shutdown).toHaveBeenCalledOnce();
  expect(registry.stats().physicalClosing).toBe(1);
});

it('closes a late open after its last waiter cancels without parking it', async () => {
  const { registry, acquire, open, close } = fixture();
  const gate = Promise.withResolvers<PhysicalWatchHandle>();
  open.mockReturnValueOnce(gate.promise);
  const controller = new AbortController();
  const pending = acquire('dir', false, undefined, controller.signal);
  await Promise.resolve();
  expect(open).toHaveBeenCalledOnce();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  gate.resolve({ close });
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(registry.stats()).toMatchObject({ physicalActive: 0, physicalIdle: 0, logicalSubscriptions: 0 });
  await registry.shutdown();
});

it('invalidates missing and failed watches without reusing their handles', async () => {
  const { registry, acquire, open, stat, close } = fixture();
  (await acquire()).release();
  stat.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
  await expect(acquire()).rejects.toMatchObject({ code: 'ENOENT' });
  expect(close).toHaveBeenCalledOnce();
  const sink = { onEvent: vi.fn(), onError: vi.fn() };
  await acquire('dir', false, sink);
  const stale = open.mock.calls[1]![1];
  stale.onError(new Error('lost'));
  stale.onError(new Error('duplicate'));
  await acquire();
  expect(sink.onError).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledTimes(3);
  await registry.shutdown();
});
