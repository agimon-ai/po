import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import type { Browser, BrowserContext } from 'playwright';
import { expect, it, vi } from 'vitest';

import { BrowserProcessAdmission, processCapacity } from '../../src/services/BrowserProcessAdmission.js';

it.each([
  ['context', 32],
  ['page', 64],
] as const)('bounds pending and open %s resources across callers', async (kind, limit) => {
  const [first, second] = admission();
  const create = vi.fn(
    async () => Object.assign(new EventEmitter(), { isClosed: () => false }) as unknown as BrowserContext,
  );
  const pending = Array.from({ length: limit }, () => first.open(kind, create));
  await expect(second.open(kind, create)).rejects.toThrow('capacity exhausted');
  expect(create).toHaveBeenCalledTimes(limit);
  const opened = await Promise.all(pending);
  (opened[0] as unknown as EventEmitter).emit('close');
  await expect(
    second.open(kind, async () => {
      throw new Error('creation failed');
    }),
  ).rejects.toThrow('creation failed');
  await second.open(kind, create);
  await expect(first.open(kind, create)).rejects.toThrow('capacity exhausted');
});

function admission(maxPending = 0) {
  const capacity = processCapacity({ browserCapacity: { maxProcesses: 1, maxPending } })!;
  return [new BrowserProcessAdmission(capacity), new BrowserProcessAdmission(capacity)] as const;
}

it('shares one slot across Playwright, persistent contexts and spawned processes until termination', async () => {
  const [normal, stealth] = admission();
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    close: async () => {
      throw new Error('still running');
    },
  });
  await normal.launch(async () => browser as unknown as Browser);
  await expect(browser.close()).rejects.toThrow('still running');
  await expect(stealth.reserveSpawn()).rejects.toMatchObject({ reason: 'queue-full' });
  browser.emit('disconnected');
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  (await stealth.reserveSpawn())(() => child as unknown as ChildProcess);
  child.emit('error', new Error('kill failed'));
  await expect(normal.reserveSpawn()).rejects.toMatchObject({ reason: 'queue-full' });
  child.emit('exit');
  const context = Object.assign(new EventEmitter(), { isClosed: () => false });
  await normal.launch(async () => context as unknown as BrowserContext);
  await expect(stealth.reserveSpawn()).rejects.toMatchObject({ reason: 'queue-full' });
  context.emit('close');
  const failed = new EventEmitter();
  (await stealth.reserveSpawn())(() => failed as unknown as ChildProcess);
  failed.emit('error', new Error('spawn failed'));
  await expect(
    normal.launch(async () => {
      throw new Error('launch failed');
    }),
  ).rejects.toThrow('launch failed');
});

it('aborts only queued work on stop and fences a grant raced by shutdown', async () => {
  const [holder, waiter] = admission(1);
  const child = new EventEmitter();
  (await holder.reserveSpawn())(() => child as unknown as ChildProcess);
  const pending = waiter.reserveSpawn();
  waiter.stop();
  await expect(pending).rejects.toMatchObject({ reason: 'aborted' });
  waiter.reopen();
  const next = waiter.reserveSpawn();
  child.emit('exit');
  waiter.stop();
  await expect(next).rejects.toThrow();
  const spawn = vi.fn(() => {
    throw new Error('no binary');
  });
  const start = await holder.reserveSpawn();
  expect(() => start(spawn)).toThrow('no binary');
  expect(spawn).toHaveBeenCalledOnce();
});
