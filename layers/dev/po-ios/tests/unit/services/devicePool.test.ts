import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Effect, Path, Semaphore } from 'effect';
import { Digest } from 'effect/crypto';
import { Base64 } from 'effect/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
import { isIosError } from '../../../src/dataTypes/iosErrors';
const [migration] = migrations;
import type { DeviceCtl, PhysicalDevice } from '../../../src/services/devicectl/type';
import { createDevicePool, resolvePoolConfig } from '../../../src/services/devicePool';
import type { IosPool, PoolConfig } from '../../../src/services/devicePool/type';
import type { DeviceRunner } from '../../../src/services/deviceRunner/type';
import { createIosActivity } from '../../../src/services/iosActivity';
import { withPermit } from '../../../src/services/iosPermit';
import type { IosRecorder } from '../../../src/services/iosRecorder/type';
import { createPoolStore } from '../../../src/services/poolStore';
import type { PoolStore } from '../../../src/services/poolStore/type';
import type { SimHelper } from '../../../src/services/simHelper/type';
import type { ProcessProbe } from '../../../src/services/simulatorHost/type';
import { createFakeSimctl, type FakeSimctl } from '../../fixtures/fakeSimctl';

vi.mock('effect/encoding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('effect/encoding')>();
  return { ...actual, Base64: { ...actual.Base64 } };
});

const IPHONE_16 = 'com.apple.CoreSimulator.SimDeviceType.iPhone-16';
const IOS_18 = 'com.apple.CoreSimulator.SimRuntime.iOS-18-0';

interface Harness {
  probe: ProcessProbe;
  pool: IosPool;
  store: PoolStore;
  simctl: FakeSimctl;
  alive: Set<number>;
  notices: string[];
  clock: { now: number };
  close(): Promise<void>;
}

const open: Harness[] = [];

async function harness(
  config: Partial<PoolConfig> = {},
  platform = 'darwin',
  devicectl?: DeviceCtl,
  helper?: SimHelper,
  deviceRunner?: DeviceRunner,
  availability?: Record<string, 'available' | 'excluded'>,
  recorder?: IosRecorder,
): Promise<Harness> {
  const db = await createTestPoDb();
  await db.migrate(migration.prefix, migration.migrations, { ...migration, models });
  const store = createPoolStore(scopedNamespace(db.namespace(migration.prefix, migration)));
  const simctl = createFakeSimctl();
  const alive = new Set([100]);
  const notices: string[] = [];
  const clock = { now: 1_000_000 };
  const probe: ProcessProbe = {
    platform,
    pid: 100,
    isAlive: (pid) => alive.has(pid),
    startedAt: async (pid) => (alive.has(pid) ? `start-${String(pid)}` : undefined),
  };
  const pool = createDevicePool({
    invocation: { runExit: Effect.runPromiseExit },
    store,
    simctl,
    probe,
    config: resolvePoolConfig({ maxBooted: 2, maxDevices: 3, ...config }),
    serverId: 'server-1',
    ...(availability === undefined ? {} : { availability }),
    onNotice: (message) => notices.push(message),
    now: () => clock.now,
    pollMs: 5,
    janitorMs: 3_600_000,
    ...(devicectl === undefined ? {} : { devicectl }),
    ...(helper === undefined ? {} : { helper }),
    ...(deviceRunner === undefined ? {} : { deviceRunner }),
    ...(recorder === undefined ? {} : { recorder }),
  });
  await pool.start();
  await pool.tick();
  const result = {
    probe,
    pool,
    store,
    simctl,
    alive,
    notices,
    clock,
    async close() {
      await pool.dispose();
      await db.close();
    },
  };
  open.push(result);
  return result;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});

describe('resolvePoolConfig', () => {
  it('fills defaults and keeps minBooted <= maxBooted <= maxDevices', () => {
    expect(resolvePoolConfig(undefined)).toEqual({
      minBooted: 0,
      maxBooted: 2,
      maxDevices: 4,
      idleShutdownMinutes: 10,
      waitTimeoutSeconds: 120,
    });
    expect(resolvePoolConfig({ maxBooted: 5, maxDevices: 3, minBooted: 9 })).toMatchObject({
      maxBooted: 3,
      maxDevices: 3,
      minBooted: 3,
    });
  });
});

describe('device pool', () => {
  it('shares shutdown and skips late session sweeps after the store closes', async () => {
    const { pool, store } = await harness();
    const first = pool.dispose();
    expect(pool.dispose()).toBe(first);
    await first;
    const leases = vi.spyOn(store, 'leasesOf');
    await pool.releaseAll('owner');
    expect(leases).not.toHaveBeenCalled();
  });

  it('stops a sweep when disposal begins during lease enumeration', async () => {
    const { pool, store } = await harness();
    await pool.acquire('owner');
    const lookup = vi.spyOn(store, 'getLease');
    const sweep = pool.releaseAll('owner');
    await Promise.all([sweep, pool.dispose()]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('drains admitted boots before reaping the server', async () => {
    const { pool, store, simctl } = await harness();
    const started = deferred();
    const finish = deferred();
    const boot = simctl.boot;
    vi.spyOn(simctl, 'boot').mockImplementationOnce(async (udid) => {
      started.resolve();
      await finish.promise;
      await boot(udid);
    });
    const finishBoot = vi.spyOn(store, 'finishBoot');
    const reap = vi.spyOn(store, 'reapServer');
    const acquiring = pool.acquire('owner');
    await started.promise;
    const stopping = pool.dispose();
    finish.resolve();
    await Promise.all([acquiring, stopping]);
    expect(finishBoot).toHaveBeenCalledBefore(reap);
    expect(await store.allLeases()).toEqual([]);
  });

  it('still reaps and shuts down after a subordinate cleanup fails', async () => {
    const { pool, store, simctl } = await harness();
    await pool.dispose();
    simctl.calls.length = 0;
    const failure = new Error('recorder failed');
    const restarted = createDevicePool({
      invocation: { runExit: Effect.runPromiseExit },
      store,
      simctl,
      config: resolvePoolConfig(undefined),
      serverId: 'restarted',
      probe: { platform: 'darwin', pid: 101, isAlive: () => true, startedAt: async () => 'restart' },
      recorder: { start: vi.fn(), stop: vi.fn(), dispose: vi.fn().mockRejectedValue(failure) },
    });
    await restarted.start();
    await expect(restarted.dispose()).rejects.toMatchObject({ errors: [failure] });
    expect(await store.listServers()).toEqual([]);
    expect(simctl.calls).toContain('shutdownAll');
  });

  it('retires the exact queue ticket when cancellation lands during enqueue', async () => {
    const { pool, store, clock } = await harness();
    const controller = new AbortController();
    const enqueue = store.enqueue;
    const claimed = vi.spyOn(store, 'claimHead');
    const dequeue = vi.spyOn(store, 'dequeue');
    vi.spyOn(store, 'enqueue').mockImplementationOnce(async (...args) => {
      const id = await enqueue(...args);
      controller.abort(new Error('cancel during enqueue'));
      return id;
    });
    await expect(pool.acquire('cancelled', { signal: controller.signal })).rejects.toThrow('cancel during enqueue');
    expect(claimed).not.toHaveBeenCalled();
    expect(dequeue).toHaveBeenCalledOnce();
    expect(await store.queueDepth(clock.now)).toBe(0);
    await expect(pool.acquire('next', { waitMs: 0 })).resolves.toMatchObject({ kind: 'simulator' });
  });

  it('rolls back a simulator lease cancelled during commit but not a reused lease', async () => {
    const { pool, store } = await harness();
    const controller = new AbortController();
    const finish = store.finishBoot;
    vi.spyOn(store, 'finishBoot').mockImplementationOnce(async (...args) => {
      const lease = await finish(...args);
      controller.abort(new Error('cancelled'));
      return lease;
    });
    await expect(pool.acquire('owner', { signal: controller.signal })).rejects.toThrow('cancelled');
    expect(await store.allLeases()).toEqual([]);
    const held = await pool.acquire('owner');
    await expect(pool.acquire('owner', { signal: controller.signal })).rejects.toThrow('cancelled');
    expect(await pool.leases('owner')).toEqual([held]);
  });

  it('serializes only matching leases and revalidates behind release', async () => {
    const { pool } = await harness();
    const first = await pool.acquire('owner');
    const second = await pool.acquire('owner', { separate: true });
    const started = deferred();
    const finish = deferred();
    const work = pool.withLease('owner', first.leaseId, async () => {
      started.resolve();
      await finish.promise;
    });
    await started.promise;
    const release = pool.release('owner', first.leaseId);
    const late = rejection(pool.withLease('owner', first.leaseId, async () => undefined));
    try {
      await expect(pool.withLease('owner', second.leaseId, async (lease) => lease.udid)).resolves.toBe(second.udid);
    } finally {
      finish.resolve();
    }
    await Promise.all([work, release]);
    expect(await late).toMatchObject({ code: 'IOS_LEASE_LOST' });
  });

  it('removes an aborted permit waiter without losing the next permit', async () => {
    const sem = Semaphore.makeUnsafe(1);
    const started = deferred();
    const finish = deferred();
    const first = withPermit({ runExit: Effect.runPromiseExit }, sem, () => {
      started.resolve();
      return finish.promise;
    });
    await started.promise;
    const controller = new AbortController();
    const skipped = vi.fn();
    const pending = withPermit({ runExit: Effect.runPromiseExit }, sem, skipped, controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toBe(controller.signal.reason);
    finish.resolve();
    await first;
    await expect(withPermit({ runExit: Effect.runPromiseExit }, sem, () => 'next')).resolves.toBe('next');
    expect(skipped).not.toHaveBeenCalled();
  });

  it('retries a failed catalog lookup and shares the successful snapshot', async () => {
    const { pool, simctl } = await harness();
    simctl.failNext('listRuntimes');
    await expect(pool.acquire('a')).rejects.toThrow('listRuntimes failed');
    await Promise.all([pool.acquire('a'), pool.acquire('b')]);
    expect(simctl.calls.filter((call) => call === 'listRuntimes')).toHaveLength(2);
  });

  it('fences pending capture work and stops recording before sensitive input, including lease reuse', async () => {
    const recorder = { start: vi.fn(), stop: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined) };
    const { pool, store, simctl } = await harness({}, 'darwin', undefined, undefined, undefined, undefined, recorder);
    const lease = await pool.acquire('owner');
    const reading = deferred();
    const order: string[] = [];
    const capture = pool.withLease('owner', lease.leaseId, async () => {
      order.push('capture-start');
      await reading.promise;
      order.push('capture-end');
    });
    const input = pool.withLease('owner', lease.leaseId, async (current) => {
      await pool.suppressSensitiveCapture!(current.udid);
      order.push('input');
    });
    await Promise.resolve();
    expect(order).not.toContain('input');
    reading.resolve();
    await Promise.all([capture, input]);
    expect(order).toEqual(['capture-start', 'capture-end', 'input']);
    expect(recorder.stop).toHaveBeenCalledWith(lease.udid);
    await expect(pool.assertCaptureAllowed!(lease.udid)).rejects.toThrow('suppressed');
    const restarted = createDevicePool({
      invocation: { runExit: Effect.runPromiseExit },
      store,
      simctl,
      config: resolvePoolConfig(undefined),
      serverId: 'restarted',
      probe: { platform: 'darwin', pid: 101, isAlive: () => true, startedAt: async () => 'restart' },
    });
    await expect(restarted.assertCaptureAllowed!(lease.udid)).rejects.toThrow('suppressed');
    await pool.suppressSensitiveCapture!('physical-device-no-simulator-row');
    await expect(restarted.assertCaptureAllowed!('physical-device-no-simulator-row')).rejects.toThrow('suppressed');
    await pool.release('owner');
    await expect(restarted.assertCaptureAllowed!(lease.udid)).rejects.toThrow('suppressed');
    const reused = await pool.acquire('owner');
    await pool.release('owner', reused.leaseId, 'erase');
    await expect(restarted.assertCaptureAllowed!(lease.udid)).resolves.toBeUndefined();
    await expect(restarted.assertCaptureAllowed!('physical-device-no-simulator-row')).rejects.toThrow('suppressed');
    await restarted.dispose();
  });

  it('holds the database lease and blocks cleanup until native input has drained', async () => {
    const gate = deferred();
    const forget = vi.fn(() => gate.promise);
    const helper: SimHelper = {
      probe: async () => ({ protocolVersion: 2, missing: [] }),
      observe: async () => ({ screen: { width: 1, height: 1 }, elements: [], truncated: false }),
      act: async () => undefined,
      forget,
      dispose: async () => undefined,
    };
    const { pool, store, simctl } = await harness({ maxBooted: 1, maxDevices: 1 }, 'darwin', undefined, helper);
    const lease = await pool.acquire('root-a');
    const released = pool.release('root-a');
    await vi.waitFor(() => expect(forget).toHaveBeenCalledWith(lease.udid));
    await pool.tick();
    expect(await store.getLease(lease.leaseId)).toBeDefined();
    expect(simctl.calls).not.toContain(`resetPrivacy ${lease.udid}`);
    await expect(pool.acquire('root-b', { waitMs: 0 })).rejects.toThrow(/IOS_POOL_BUSY/u);
    const late = vi.fn(async () => undefined);
    const outcome = rejection(pool.withLease('root-a', lease.leaseId, late));
    gate.resolve();
    await released;
    expect(isIosError(await outcome, 'IOS_LEASE_LOST')).toBe(true);
    expect(late).not.toHaveBeenCalled();
    expect(await store.getLease(lease.leaseId)).toBeUndefined();
    expect(simctl.calls).toContain(`resetPrivacy ${lease.udid}`);
  });

  it('keeps a lease held when the helper barrier fails', async () => {
    const helper: SimHelper = {
      probe: async () => ({ protocolVersion: 2, missing: [] }),
      observe: async () => ({ screen: { width: 1, height: 1 }, elements: [], truncated: false }),
      act: async () => undefined,
      forget: async () => {
        throw new Error('native barrier failed');
      },
      dispose: async () => undefined,
    };
    const { pool, store, simctl, notices } = await harness({}, 'darwin', undefined, helper);
    const lease = await pool.acquire('root-a');
    await expect(pool.release('root-a')).rejects.toThrow('native barrier failed');
    await pool.releaseAll('root-a');
    expect(notices).toContain('iOS pool: native barrier failed');
    expect(await store.getLease(lease.leaseId)).toBeDefined();
    expect(simctl.calls).not.toContain(`resetPrivacy ${lease.udid}`);
  });

  it('serializes session teardown with active device work', async () => {
    const { pool, store } = await harness();
    const lease = await pool.acquire('root-a');
    const active = deferred();
    const entered = deferred();
    const work = pool.withLease('root-a', lease.leaseId, async () => {
      entered.resolve();
      await active.promise;
    });
    await entered.promise;
    const released = pool.releaseAll('root-a');
    await pool.tick();
    expect(await store.getLease(lease.leaseId)).toBeDefined();
    active.resolve();
    await work;
    await released;
    expect(await store.getLease(lease.leaseId)).toBeUndefined();
  });
  it('creates and boots a device on first acquire, and returns the same lease to the same owner', async () => {
    const { pool, simctl, store } = await harness();
    const lease = await pool.acquire('root-a', { label: 'checkout' });
    expect(lease).toMatchObject({ label: 'checkout', name: expect.stringMatching(/^po-pool-/u) });
    expect(simctl.calls.filter((call) => /^(create|boot)/u.test(call))).toEqual([
      expect.stringMatching(/^create po-pool-/u),
      `boot ${lease.udid}`,
    ]);
    expect(await pool.acquire('root-a')).toEqual(lease);
    const device = await store.getDevice(lease.udid);
    expect(device).toMatchObject({ state: 'booted', device_type: IPHONE_16, runtime: IOS_18, claimed_by: null });
    const second = await pool.acquire('root-a', { separate: true });
    expect(second.udid).not.toBe(lease.udid);
    expect(await pool.leases('root-a')).toHaveLength(2);
  });

  it('returns a single simulator and lease to overlapping default acquires from the same session', async () => {
    const { pool, simctl } = await harness();
    const [first, second] = await Promise.all([pool.acquire('root-a'), pool.acquire('root-a')]);
    expect(second).toEqual(first);
    expect(await pool.leases('root-a')).toEqual([first]);
    expect(simctl.calls.filter((call) => call.startsWith('create '))).toHaveLength(1);
  });

  it('does not let another acquire create a device while the first request is still booting', async () => {
    const { pool, simctl, clock } = await harness();
    const entered = deferred();
    const resume = deferred();
    const boot = simctl.boot.bind(simctl);
    vi.spyOn(simctl, 'boot').mockImplementationOnce(async (udid) => {
      entered.resolve();
      await resume.promise;
      await boot(udid);
    });
    const first = pool.acquire('root-a', { waitMs: 0 });
    await entered.promise;
    clock.now += 1_000;
    try {
      await expect(pool.acquire('root-a', { waitMs: 0 })).rejects.toThrow(/IOS_POOL_BUSY/u);
    } finally {
      resume.resolve();
      await first;
    }
    expect(simctl.calls.filter((call) => call.startsWith('create '))).toHaveLength(1);
  });
  it('fails at once with the holders when the pool is full and waitMs is 0', async () => {
    const { pool } = await harness({ maxBooted: 1, maxDevices: 2 });
    const held = await pool.acquire('root-a', { label: 'mine' });
    const error = await rejection(pool.acquire('root-b', { waitMs: 0 }));
    expect(isIosError(error, 'IOS_POOL_BUSY')).toBe(true);
    expect((error as { details: unknown }).details).toMatchObject({
      holders: [{ udid: held.udid, label: 'mine', mine: false }],
      maxBooted: 1,
    });
  });

  it('queues a waiter and hands it the released device, warm and cleaned', async () => {
    const { pool, simctl } = await harness({ maxBooted: 1, maxDevices: 1 });
    const held = await pool.acquire('root-a');
    await pool.recordInstalled(held.udid, 'com.example.app');
    const waiting = pool.acquire('root-b', { waitMs: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await pool.release('root-a');
    const next = await waiting;
    expect(next.udid).toBe(held.udid);
    expect(simctl.calls).toEqual(
      expect.arrayContaining([
        `terminate ${held.udid} com.example.app`,
        `uninstall ${held.udid} com.example.app`,
        `resetPrivacy ${held.udid}`,
      ]),
    );
    expect(simctl.calls.filter((call) => call.startsWith('boot'))).toHaveLength(1);
  });

  it('serves waiters in arrival order', async () => {
    const { pool } = await harness({ maxBooted: 1, maxDevices: 1 });
    await pool.acquire('root-a');
    const order: string[] = [];
    const first = pool.acquire('root-b', { waitMs: 10_000 }).then((lease) => order.push('root-b') && lease);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = pool.acquire('root-c', { waitMs: 10_000 }).then((lease) => order.push('root-c') && lease);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await pool.release('root-a');
    await first;
    await pool.release('root-b');
    await second;
    expect(order).toEqual(['root-b', 'root-c']);
  });

  it('erases on reset erase and reboots the device without creating another', async () => {
    const { pool, simctl, store } = await harness({ maxBooted: 1, maxDevices: 1 });
    const held = await pool.acquire('root-a');
    await pool.release('root-a', held.leaseId, 'erase');
    expect(simctl.calls).toEqual(expect.arrayContaining([`shutdown ${held.udid}`, `erase ${held.udid}`]));
    expect(await store.getDevice(held.udid)).toMatchObject({ state: 'shutdown', dirty: 0, needs_erase: 0 });
    const again = await pool.acquire('root-b');
    expect(again.udid).toBe(held.udid);
    expect(simctl.calls.filter((call) => call.startsWith('create'))).toHaveLength(1);
  });

  it('falls back to erase when the app reset fails', async () => {
    const { pool, simctl, notices } = await harness();
    const held = await pool.acquire('root-a');
    simctl.failNext('resetPrivacy');
    await pool.release('root-a');
    expect(simctl.calls).toContain(`erase ${held.udid}`);
    expect(notices.join('\n')).toMatch(/app reset failed/u);
  });

  it('marks a device unknown when its boot fails and erases it on the next pass', async () => {
    const { pool, simctl, store } = await harness();
    simctl.failNext('boot');
    expect(await rejection(pool.acquire('root-a'))).toBeInstanceOf(Error);
    const [device] = await store.listDevices();
    expect(device).toMatchObject({ state: 'unknown', needs_erase: 1 });
    simctl.failNext('erase');
    await pool.tick();
    expect(await store.getDevice(device!.udid)).toMatchObject({ state: 'unknown', needs_erase: 1 });
    await pool.tick();
    expect(await store.getDevice(device!.udid)).toMatchObject({ state: 'shutdown', needs_erase: 0 });
  });

  it('reclaims the leases of a dead server and erases its devices before reuse', async () => {
    const { pool, store, simctl, alive } = await harness();
    alive.add(200);
    await store.registerServer({
      server_id: 'server-2',
      pid: 200,
      started_at: 'start-200',
      heartbeat_at: 0,
      max_booted: 2,
    });
    const held = await pool.acquire('root-a');
    await store.release(held.leaseId, false, 0);
    await store.finishBoot(held.udid, { leaseId: 'other', owner: 'root-z', serverId: 'server-2', label: null, now: 1 });
    await pool.tick();
    // A live server keeps its lease, however old its heartbeat.
    expect(await store.getLease('other')).toBeDefined();
    alive.delete(200);
    await pool.tick();
    expect(await store.getLease('other')).toBeUndefined();
    expect(await store.listServers()).toEqual([expect.objectContaining({ server_id: 'server-1' })]);
    expect(simctl.calls).toContain(`erase ${held.udid}`);
  });

  it('treats a reused pid with another start time as dead', async () => {
    const { pool, store, alive } = await harness();
    alive.add(300);
    await store.registerServer({
      server_id: 'server-3',
      pid: 300,
      started_at: 'older',
      heartbeat_at: 0,
      max_booted: 1,
    });
    expect(await store.effectiveCap(5)).toBe(1);
    await pool.tick();
    expect((await store.listServers()).map((server) => server.server_id)).toEqual(['server-1']);
  });

  it('evicts the idlest warm device of another kind when the cap is reached', async () => {
    const { pool, store, simctl } = await harness({ maxBooted: 1, maxDevices: 2 });
    const udid = 'AAAAAAAA-0000-0000-0000-000000000001';
    simctl.devices.set(udid, {
      udid,
      name: 'po-pool-old',
      state: 'Booted',
      deviceTypeIdentifier: 'ipad',
      runtime: IOS_18,
      isAvailable: true,
    });
    await store.claimCreate({
      placeholder: udid,
      name: 'po-pool-old',
      spec: { deviceType: 'ipad', runtime: IOS_18 },
      serverId: 'server-1',
      cap: 5,
      maxDevices: 5,
      now: 1,
    });
    await store.settle(udid, { state: 'booted', dirty: false, needsErase: false, now: 1 });
    const lease = await pool.acquire('root-a', { waitMs: 0 });
    expect(lease.udid).not.toBe(udid);
    expect(simctl.calls).toContain(`shutdown ${udid}`);
    expect(await store.getDevice(udid)).toMatchObject({ state: 'shutdown' });
  });

  it('shuts down idle warm devices above minBooted', async () => {
    const { pool, store, simctl, clock } = await harness({ idleShutdownMinutes: 10 });
    const held = await pool.acquire('root-a');
    await pool.release('root-a');
    await pool.tick();
    expect(await store.getDevice(held.udid)).toMatchObject({ state: 'booted' });
    clock.now += 11 * 60_000;
    await pool.tick();
    expect(simctl.calls).toContain(`shutdown ${held.udid}`);
    expect(await store.getDevice(held.udid)).toMatchObject({ state: 'shutdown' });
  });

  it('notices a lasting janitor failure once, and again only after it recovered', async () => {
    const { pool, simctl, notices } = await harness();
    const listDevices = vi.spyOn(simctl, 'listDevices').mockRejectedValue(new Error('Xcode setup missing'));
    await pool.tick();
    await pool.tick();
    expect(notices.filter((line) => line.includes('reconcile failed'))).toHaveLength(1);
    listDevices.mockRestore();
    await pool.tick();
    vi.spyOn(simctl, 'listDevices').mockRejectedValue(new Error('Xcode setup missing'));
    await pool.tick();
    expect(notices.filter((line) => line.includes('reconcile failed'))).toHaveLength(2);
  });
  it('reconciles rows and the device set', async () => {
    const { pool, store, simctl, clock } = await harness();
    const held = await pool.acquire('root-a');
    await pool.release('root-a');
    simctl.devices.set(held.udid, { ...simctl.devices.get(held.udid)!, state: 'Shutdown' });
    const orphan = 'BBBBBBBB-0000-0000-0000-000000000001';
    simctl.devices.set(orphan, {
      udid: orphan,
      name: 'stray',
      state: 'Shutdown',
      deviceTypeIdentifier: IPHONE_16,
      runtime: IOS_18,
      isAvailable: true,
    });
    await pool.tick();
    expect(await store.getDevice(held.udid)).toMatchObject({ state: 'shutdown' });
    expect(simctl.devices.has(orphan)).toBe(true);
    clock.now += 6 * 60_000;
    await pool.tick();
    expect(simctl.devices.has(orphan)).toBe(false);
    simctl.devices.delete(held.udid);
    await pool.tick();
    expect(await store.getDevice(held.udid)).toBeUndefined();
  });

  it('resolves leases strictly', async () => {
    const { pool } = await harness();
    expect(isIosError(await rejection(pool.resolveLease('root-a')), 'IOS_NO_LEASE')).toBe(true);
    const first = await pool.acquire('root-a');
    expect((await pool.resolveLease('root-a')).leaseId).toBe(first.leaseId);
    await pool.acquire('root-a', { separate: true });
    expect(isIosError(await rejection(pool.resolveLease('root-a')), 'IOS_INVALID_ARGUMENT')).toBe(true);
    expect(isIosError(await rejection(pool.resolveLease('root-b', first.leaseId)), 'IOS_NO_LEASE')).toBe(true);
    expect(isIosError(await rejection(pool.resolveLease('root-a', 'gone')), 'IOS_LEASE_LOST')).toBe(true);
  });

  it('reports status with only the caller lease ids', async () => {
    const { pool } = await harness();
    const mine = await pool.acquire('root-a', { label: 'a' });
    await pool.acquire('root-b', { label: 'b' });
    const status = await pool.status('root-a');
    expect(status).toMatchObject({ supported: true, maxBooted: 2, effectiveMaxBooted: 2, booted: 2, queueDepth: 0 });
    expect(status.devices.find((device) => device.udid === mine.udid)).toMatchObject({ leaseId: mine.leaseId });
    expect(status.devices.filter((device) => device.leaseId !== undefined)).toHaveLength(1);
    expect(status.servers).toEqual([expect.objectContaining({ self: true, alive: true })]);
  });

  it('names simulators from the identifiers before runtimes are listed, then from the catalog', async () => {
    const { pool, simctl } = await harness();
    await pool.acquire('root-a');
    const listed = simctl.calls.filter((call) => call === 'listRuntimes').length;
    expect((await pool.status('root-a')).devices[0]).toMatchObject({ deviceType: 'iPhone 16', runtime: 'iOS 18.0' });
    await pool.status('root-a');
    expect(simctl.calls.filter((call) => call === 'listRuntimes')).toHaveLength(listed);
  });

  it('stops waiting when the caller aborts', async () => {
    const { pool } = await harness({ maxBooted: 1, maxDevices: 1 });
    await pool.acquire('root-a');
    const controller = new AbortController();
    const waiting = pool.acquire('root-b', { waitMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('stop')), 15);
    expect(await rejection(waiting)).toEqual(new Error('stop'));
  });

  it('keeps a simulator warm when boot is cancelled and expires a ticket that could not be removed', async () => {
    const { pool, store, simctl, notices } = await harness({ maxBooted: 1, maxDevices: 1 });
    const controller = new AbortController();
    const reason = new Error('boot cancelled');
    const boot = simctl.boot.bind(simctl);
    vi.spyOn(simctl, 'boot').mockImplementationOnce(async (udid) => {
      controller.abort(reason);
      await boot(udid);
    });
    vi.spyOn(store, 'dequeue').mockRejectedValueOnce(new Error('ticket removal failed'));
    await expect(pool.acquire('root-a', { signal: controller.signal })).rejects.toBe(reason);
    expect(notices).toContain('iOS pool: could not dequeue an acquisition ticket: ticket removal failed');
    expect(await store.allLeases()).toEqual([]);
    expect((await pool.status()).queueDepth).toBe(0);
    await expect(pool.acquire('root-b')).resolves.toMatchObject({ kind: 'simulator' });
    expect(simctl.calls.filter((call) => /^(create|boot) /u.test(call))).toHaveLength(2);
  });
  it('releases every lease of an owner, and the last server out shuts the pool down', async () => {
    const { pool, simctl } = await harness();
    await pool.acquire('root-a');
    await pool.acquire('root-a', { separate: true });
    await pool.releaseAll('root-a');
    expect(await pool.leases('root-a')).toEqual([]);
    await pool.dispose();
    expect(simctl.calls).toContain('shutdownAll');
    expect(isIosError(await rejection(pool.acquire('root-a')), 'IOS_POOL_BUSY')).toBe(true);
  });

  it('refuses everything on a host without macOS', async () => {
    const { pool, simctl } = await harness({}, 'linux');
    expect(isIosError(await rejection(pool.acquire('root-a')), 'IOS_UNSUPPORTED_HOST')).toBe(true);
    expect((await pool.status()).supported).toBe(false);
    await pool.dispose();
    expect(simctl.calls).toEqual([]);
  });

  describe('physical devices', () => {
    const PHONE: PhysicalDevice = {
      udid: '00008110-000A',
      identifier: 'CORE-1',
      name: 'Phone',
      model: 'iPhone 16',
      osVersion: '18.1',
      platform: 'iOS',
      paired: true,
      connected: true,
    };
    const LOCKED: PhysicalDevice = { ...PHONE, udid: '00008110-000B', name: 'Locked', paired: false, connected: false };
    const devicectl: DeviceCtl = {
      listDevices: async () => [PHONE, LOCKED],
      ensureReachable: async () => undefined,
      install: async () => undefined,
      uninstall: async () => undefined,
      screenshot: async () => undefined,
      launch: async () => undefined,
      consoleLines: () => [],
      forgetConsole: async () => undefined,
      dispose: async () => undefined,
    };

    it('measures iOS activity hot paths', async () => {
      const { pool, store, alive, probe, simctl } = await harness({}, 'darwin', devicectl);
      const lease = await pool.acquire('root-a');
      for (let pid = 200; pid < 216; pid++) {
        alive.add(pid);
        await store.registerServer({
          server_id: String(pid),
          pid,
          started_at: 'start-' + String(pid),
          heartbeat_at: 0,
          max_booted: 2,
        });
      }
      let active = 0;
      let peakProbes = 0;
      const startedAt = probe.startedAt;
      const probes = vi.spyOn(probe, 'startedAt').mockImplementation(async (pid) => {
        peakProbes = Math.max(peakProbes, ++active);
        try {
          return await startedAt(pid);
        } finally {
          active--;
        }
      });
      const snapshots = vi.spyOn(store, 'allLeases');
      const bytes = new Uint8Array(512 * 1024);
      bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
      const scratch = new Set<string>();
      let peakFiles = 0;
      const captures = vi.spyOn(simctl, 'screenshot').mockImplementation(async (_, path) => {
        scratch.add(path);
        peakFiles = Math.max(peakFiles, scratch.size);
      });
      const activity = createIosActivity({
        invocation: { runExit: Effect.runPromiseExit },
        owner: 'root-a',
        pool: () => pool,
        path: Effect.runSync(Effect.provide(Path.Path, Path.layer)),
        digest: Effect.runSync(Effect.provide(Digest.Digest, Digest.layerWebCrypto)),
        files: async () => ({
          directory: '/frames',
          read: async () => bytes,
          remove: async (path) => {
            scratch.delete(path);
          },
        }),
      });
      const encodes = vi.spyOn(Base64, 'encode');
      try {
        const first = await activity.frame(lease.leaseId);
        if (first.state !== 'ok') throw new Error(first.state);
        captures.mockClear();
        encodes.mockClear();
        const inventory: number[] = [];
        const unchanged: number[] = [];
        for (let i = 0; i < 30; i++) {
          const start = performance.now();
          const result = await activity.read();
          const middle = performance.now();
          const frame = await activity.frame(lease.leaseId, first.hash);
          inventory.push(middle - start);
          unchanged.push(performance.now() - middle);
          expect(result.devices).toHaveLength(3);
          expect(frame.state).toBe('unchanged');
        }
        expect(active).toBe(0);
        expect(snapshots).toHaveBeenCalledTimes(30);
        expect(probes).toHaveBeenCalledTimes(480);
        expect(peakProbes).toBeLessThanOrEqual(4);
        expect(encodes).not.toHaveBeenCalled();
        expect(captures).toHaveBeenCalledTimes(30);
        expect(peakFiles).toBe(1);
        expect(scratch.size).toBe(0);
        if (process.env.PO_IOS_PERF === '1') {
          const timings = (samples: number[]) => {
            samples.sort((a, b) => a - b);
            return {
              p50Ms: samples[Math.ceil(samples.length * 0.5) - 1],
              p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
            };
          };
          console.log(
            JSON.stringify({
              iterations: inventory.length,
              inventory: timings(inventory),
              unchanged: timings(unchanged),
              snapshots: snapshots.mock.calls.length,
              probes: probes.mock.calls.length,
              peakProbes,
              captures: captures.mock.calls.length,
              encodes: encodes.mock.calls.length,
              peakFiles,
              openFiles: scratch.size,
              maxRSSKiB: process.resourceUsage().maxRSS,
            }),
          );
        }
      } finally {
        encodes.mockRestore();
        await activity.dispose();
      }
    });

    it('loads per-phone availability once, gates new admission and preserves existing leases', async () => {
      const availability = { [PHONE.udid]: 'excluded' as const };
      const ensureReachable = vi.fn(async () => undefined);
      const { pool, store, simctl } = await harness(
        {},
        'darwin',
        { ...devicectl, ensureReachable },
        undefined,
        undefined,
        availability,
      );
      expect((await pool.devices()).find((phone) => phone.udid === PHONE.udid)).toMatchObject({
        availability: 'excluded',
        leased: false,
      });
      expect((await pool.devices()).find((phone) => phone.udid === LOCKED.udid)).toMatchObject({
        availability: 'available',
      });
      await expect(pool.acquireDevice('new', PHONE.udid)).rejects.toThrow('excluded');
      expect(ensureReachable).not.toHaveBeenCalled();
      // A lease that predates activation remains usable, not revoked or erased.
      await store.leasePhone(PHONE.udid, {
        leaseId: 'existing',
        owner: 'holder',
        serverId: 'server-1',
        label: null,
        now: 1,
      });
      await expect(pool.acquireDevice('holder', PHONE.udid)).resolves.toMatchObject({ leaseId: 'existing' });
      await expect(pool.resolveLease('holder', 'existing')).resolves.toMatchObject({ leaseId: 'existing' });
      delete (availability as Record<string, string>)[PHONE.udid];
      await expect(pool.acquireDevice('new', PHONE.udid)).rejects.toThrow('excluded');
      expect((await pool.devices())[0]).toMatchObject({ leased: true, availability: 'excluded' });
      expect(simctl.calls.some((call) => call.includes(PHONE.udid))).toBe(false);
    });

    it('holds a phone lease until the runner is removed, and retains it when removal fails', async () => {
      const gate = deferred();
      const runner: DeviceRunner = {
        get: vi.fn(),
        trackLaunched: vi.fn(),
        dispose: vi.fn(),
        forget: vi.fn(() => gate.promise),
      };
      const { pool } = await harness({}, 'darwin', devicectl, undefined, runner);
      const phone = await pool.acquireDevice('a', PHONE.udid);
      const releasing = pool.release('a', phone.leaseId);
      await vi.waitFor(() => expect(runner.forget).toHaveBeenCalledWith(PHONE.udid));
      expect(await pool.leases('a')).toHaveLength(1);
      gate.resolve();
      await releasing;
      expect(await pool.leases('a')).toEqual([]);
      const again = await pool.acquireDevice('a', PHONE.udid);
      runner.forget = async () => {
        throw new Error('uninstall failed');
      };
      await expect(pool.release('a', again.leaseId)).rejects.toThrow(/uninstall failed/u);
      expect(await pool.leases('a')).toHaveLength(1);
    });

    it('refuses device calls when the server runs no devicectl', async () => {
      const { pool } = await harness();
      expect(await rejection(pool.devices('a'))).toMatchObject({ code: 'IOS_UNSUPPORTED_HOST' });
      expect(await rejection(pool.acquireDevice('a', PHONE.udid))).toMatchObject({ code: 'IOS_UNSUPPORTED_HOST' });
    });

    it('leases a ready phone once, never booting or counting it as a simulator', async () => {
      const { pool, store, simctl } = await harness({}, 'darwin', devicectl);
      const lease = await pool.acquireDevice('a', PHONE.udid, 'qa');
      expect(lease).toMatchObject({ kind: 'device', udid: PHONE.udid, label: 'qa' });
      // Same owner gets the same lease back; another owner is told it is busy.
      expect(await pool.acquireDevice('a', PHONE.udid)).toEqual(lease);
      expect(await rejection(pool.acquireDevice('b', PHONE.udid))).toMatchObject({ code: 'IOS_POOL_BUSY' });
      expect(await store.listDevices()).toEqual([]);
      expect(simctl.calls.filter((call) => /^(boot|create|erase)/u.test(call))).toEqual([]);
      expect(await pool.devices('a')).toMatchObject([
        { udid: PHONE.udid, leased: true, leaseId: lease.leaseId },
        { udid: LOCKED.udid, leased: false },
      ]);
      expect((await pool.devices('b'))[0]).not.toHaveProperty('leaseId');
    });

    it('refuses unknown and not-ready phones', async () => {
      const { pool } = await harness({}, 'darwin', devicectl);
      expect(await rejection(pool.acquireDevice('a', 'missing'))).toMatchObject({ code: 'IOS_INVALID_ARGUMENT' });
      expect(await rejection(pool.acquireDevice('a', LOCKED.udid))).toMatchObject({
        code: 'IOS_INVALID_ARGUMENT',
        message: expect.stringMatching(/Locked is not ready/u),
      });
    });

    it('probes a paired idle phone instead of rejecting its disconnected tunnel', async () => {
      const ensureReachable = vi.fn(async () => undefined);
      const controller = new AbortController();
      const { pool } = await harness({}, 'darwin', {
        ...devicectl,
        listDevices: async () => [{ ...PHONE, connected: false }],
        ensureReachable,
      });
      expect(await pool.acquireDevice('a', PHONE.udid, undefined, controller.signal)).toMatchObject({ kind: 'device' });
      expect(ensureReachable).toHaveBeenCalledWith(PHONE.udid, controller.signal);
    });

    it('keeps unreachable idle phones unleased', async () => {
      const { pool, store } = await harness({}, 'darwin', {
        ...devicectl,
        listDevices: async () => [{ ...PHONE, connected: false }],
        ensureReachable: async () => {
          throw new Error('phone is offline');
        },
      });
      await expect(pool.acquireDevice('a', PHONE.udid)).rejects.toThrow('phone is offline');
      expect(await store.allLeases()).toEqual([]);
    });

    it('drops a newly admitted phone lease if cancellation arrives during the database write', async () => {
      const { pool, store } = await harness({}, 'darwin', devicectl);
      const controller = new AbortController();
      const leasePhone = store.leasePhone;
      vi.spyOn(store, 'leasePhone').mockImplementation(async (...args) => {
        const lease = await leasePhone(...args);
        controller.abort(new Error('cancelled'));
        return lease;
      });
      await expect(pool.acquireDevice('a', PHONE.udid, undefined, controller.signal)).rejects.toThrow('cancelled');
      expect(await store.allLeases()).toEqual([]);
    });

    it('keeps a phone lease out of simulator acquire and releases it without any reset', async () => {
      const { pool, simctl } = await harness({}, 'darwin', devicectl);
      const phone = await pool.acquireDevice('a', PHONE.udid);
      const sim = await pool.acquire('a', { waitMs: 0 });
      expect(sim.kind).toBe('simulator');
      expect(sim.udid).not.toBe(PHONE.udid);
      const before = simctl.calls.length;
      expect(await pool.release('a', phone.leaseId)).toMatchObject({ kind: 'device' });
      expect(simctl.calls.slice(before)).toEqual([]);
      expect(await pool.acquireDevice('b', PHONE.udid)).toMatchObject({ kind: 'device' });
    });

    it('stops a running recording on release, and a failed stop never keeps the phone leased', async () => {
      const recorder = { start: vi.fn(), stop: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined) };
      const { pool, notices } = await harness({}, 'darwin', devicectl, undefined, undefined, undefined, recorder);
      expect(pool.recorder).toBe(recorder);
      const phone = await pool.acquireDevice('a', PHONE.udid);
      await pool.release('a', phone.leaseId);
      expect(recorder.stop).toHaveBeenCalledWith(PHONE.udid);
      recorder.stop.mockRejectedValueOnce(new Error('did not finalize'));
      const again = await pool.acquireDevice('a', PHONE.udid);
      await pool.release('a', again.leaseId);
      expect(await pool.leases('a')).toEqual([]);
      expect(notices).toContainEqual(expect.stringMatching(/did not finalize/u));
      await pool.dispose();
      expect(recorder.dispose).toHaveBeenCalled();
    });
  });
});
