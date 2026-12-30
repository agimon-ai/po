import { createHash } from 'node:crypto';

import { Effect, Path } from 'effect';
import { Digest } from 'effect/crypto';
import { describe, expect, it, vi } from 'vitest';

import { SCREENSHOT_MAX_PIXELS } from '../../../src/constants/ios';
import { IosError } from '../../../src/dataTypes/iosErrors';
import type { IosLease, IosPool, PoolStatus } from '../../../src/services/devicePool/type';
import { createIosActivity } from '../../../src/services/iosActivity';

const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
const lease: IosLease = {
  leaseId: 'lease-a',
  kind: 'simulator',
  udid: 'sim-a',
  name: 'iPhone',
  acquiredAt: '2026-01-01T00:00:00Z',
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function setup() {
  const screenshot = vi.fn<IosPool['simctl']['screenshot']>(async () => undefined);
  const withLease = vi.fn<IosPool['withLease']>(async (_owner, _id, work) => work(lease));
  const resolveLease = vi.fn<IosPool['resolveLease']>(async () => lease);
  const status = vi.fn(async (): Promise<PoolStatus> => ({
    supported: true,
    deviceSet: '/private/pool',
    maxBooted: 2,
    effectiveMaxBooted: 2,
    maxDevices: 2,
    booted: 1,
    queueDepth: 0,
    servers: [],
    devices: [
      {
        udid: 'sim-a',
        name: 'po-pool-aaaa1111',
        label: 'Work',
        state: 'booted',
        deviceType: 'iPhone 16 Pro',
        runtime: 'iOS 18.5',
        dirty: false,
        leased: true,
        leaseId: 'lease-a',
      },
      { udid: 'sim-b', name: 'Other', state: 'shutdown', deviceType: '', runtime: '', dirty: false, leased: true },
      {
        udid: 'sim-c',
        name: 'Odd',
        state: 'Shutting Down',
        deviceType: 'iPhone 16',
        runtime: 'iOS 18.5',
        dirty: false,
        leased: false,
      },
    ],
  }));
  const devices = vi.fn(async () => [
    {
      udid: 'phone-a',
      identifier: 'core-device',
      name: 'Phone',
      model: 'iPhone',
      osVersion: '26.5',
      platform: 'iOS',
      paired: true,
      connected: true,
      leased: true,
      availability: 'available',
      leaseId: 'phone-lease',
    },
  ]);
  // Only the activity boundary is implemented. Any mutating pool API is deliberately absent.
  const pool = { simctl: { screenshot }, withLease, resolveLease, status, devices } as unknown as IosPool;
  const files = {
    directory: vi.fn(async (): Promise<string | undefined> => '/private/session/ios-frames'),
    read: vi.fn(async (_path: string, _maxBytes: number) => PNG),
    remove: vi.fn(async (_path: string) => undefined),
  };
  const current = { pool: pool as IosPool | undefined };
  const runtime = createIosActivity({
    invocation: { runExit: Effect.runPromiseExit },
    owner: 'root-session',
    pool: () => current.pool,
    path: Effect.runSync(Effect.provide(Path.Path, Path.layer)),
    digest: Effect.runSync(Effect.provide(Digest.Digest, Digest.layerWebCrypto)),
    files: async () => {
      const directory = await files.directory();
      return directory ? { ...files, directory } : undefined;
    },
  });
  return { runtime, current, withLease, resolveLease, screenshot, status, devices, files };
}

describe('iOS Activity backend boundaries', () => {
  it('does not capture a screen after sensitive input was fenced', async () => {
    const { runtime, current, screenshot, files } = setup();
    current.pool!.assertCaptureAllowed = () => {
      throw new Error('Sensitive capture is suppressed');
    };
    expect(await runtime.frame(lease.leaseId)).toEqual({
      state: 'error',
      message: 'Po could not capture this simulator screen.',
    });
    expect(screenshot).not.toHaveBeenCalled();
    expect(files.read).not.toHaveBeenCalled();
  });

  it('reads owner-scoped metadata without resolving leases or capturing screens', async () => {
    const { runtime, status, devices, withLease, screenshot, files } = setup();
    const payload = await runtime.read();
    expect(status).toHaveBeenCalledExactlyOnceWith('root-session');
    expect(devices).toHaveBeenCalledExactlyOnceWith('root-session');
    expect(payload).toEqual({
      supported: true,
      devices: [
        {
          id: 'sim-a',
          name: 'Work',
          kind: 'simulator',
          detail: 'booted',
          model: 'iPhone 16 Pro',
          runtime: 'iOS 18.5',
          lifecycle: 'booted',
          state: 'owned',
          leaseId: 'lease-a',
          capture: 'available',
        },
        {
          id: 'sim-b',
          name: 'Other',
          kind: 'simulator',
          detail: 'shutdown',
          lifecycle: 'shutdown',
          state: 'other-session',
          capture: 'available',
        },
        {
          id: 'sim-c',
          name: 'Odd',
          kind: 'simulator',
          detail: 'Shutting Down',
          model: 'iPhone 16',
          runtime: 'iOS 18.5',
          lifecycle: 'shutting_down',
          state: 'available',
          capture: 'available',
        },
        {
          id: 'phone-a',
          name: 'Phone',
          kind: 'device',
          detail: 'iPhone · 26.5',
          model: 'iPhone',
          runtime: 'iOS 26.5',
          state: 'owned',
          leaseId: 'phone-lease',
          capture: 'unsupported',
        },
      ],
    });
    expect(withLease).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
    expect(files.directory).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it('captures only inside the owner-scoped lease callback, bounds the read, and removes scratch', async () => {
    const { runtime, withLease, screenshot, files } = setup();
    const queued = deferred();
    withLease.mockImplementation(async (_owner, _id, work) => {
      await queued.promise;
      return work(lease);
    });
    const result = runtime.frame('lease-a');
    expect(withLease).toHaveBeenCalledExactlyOnceWith('root-session', 'lease-a', expect.any(Function));
    expect(screenshot).not.toHaveBeenCalled();
    expect(files.directory).not.toHaveBeenCalled();
    queued.resolve();
    const hash = createHash('sha256').update(PNG).digest('hex');
    await expect(result).resolves.toEqual({
      state: 'ok',
      src: `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`,
      hash,
      capturedAt: expect.any(Number),
    });
    const filePath = files.read.mock.calls[0]![0];
    expect(filePath).toMatch(/^\/private\/session\/ios-frames\/frame-[\da-f-]+\.png$/u);
    expect(screenshot).toHaveBeenCalledExactlyOnceWith(
      'sim-a',
      filePath,
      SCREENSHOT_MAX_PIXELS,
      expect.any(AbortSignal),
    );
    expect(files.read).toHaveBeenCalledExactlyOnceWith(filePath, 4 * 1024 * 1024);
    expect(files.remove).toHaveBeenCalledExactlyOnceWith(filePath);
    await runtime.dispose();
  });

  it.each(['IOS_NO_LEASE', 'IOS_LEASE_LOST'] as const)(
    'treats %s after queued validation as released without capture',
    async (code) => {
      const { runtime, withLease, screenshot, files } = setup();
      const queued = deferred();
      withLease.mockImplementation(async () => {
        await queued.promise;
        throw new IosError({ code, reason: 'Lease unavailable' });
      });
      const result = runtime.frame('foreign-or-lost');
      queued.resolve();
      await expect(result).resolves.toEqual({ state: 'released' });
      expect(screenshot).not.toHaveBeenCalled();
      expect(files.directory).not.toHaveBeenCalled();
      await runtime.dispose();
    },
  );

  it('returns unavailable for a physical lease or absent scratch storage without taking a screenshot', async () => {
    const { runtime, withLease, screenshot, files } = setup();
    withLease.mockImplementation(async (_owner, _id, work) => work({ ...lease, kind: 'device' }));
    await expect(runtime.frame('phone-lease')).resolves.toMatchObject({ state: 'capture-unavailable' });
    expect(files.directory).not.toHaveBeenCalled();
    withLease.mockImplementation(async (_owner, _id, work) => work(lease));
    files.directory.mockResolvedValue(undefined);
    await expect(runtime.frame('lease-a')).resolves.toMatchObject({ state: 'capture-unavailable' });
    expect(screenshot).not.toHaveBeenCalled();
    expect(files.read).not.toHaveBeenCalled();
    expect(files.remove).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it.each(['capture', 'read', 'signature', 'truncated'] as const)(
    'cleans scratch and returns a safe error on %s failure',
    async (failure) => {
      const { runtime, screenshot, files } = setup();
      const privateError = new Error('/private/session/secret.png failed');
      if (failure === 'capture') screenshot.mockRejectedValue(privateError);
      if (failure === 'read') files.read.mockRejectedValue(privateError);
      if (failure === 'signature') files.read.mockResolvedValue(Uint8Array.from([0, ...PNG.slice(1)]));
      if (failure === 'truncated') files.read.mockResolvedValue(PNG.slice(0, 7));
      await expect(runtime.frame('lease-a')).resolves.toEqual({
        state: 'error',
        message: 'Po could not capture this simulator screen.',
      });
      expect(files.remove).toHaveBeenCalledTimes(1);
      expect(files.remove.mock.calls[0]![0]).toBe(screenshot.mock.calls[0]![1]);
      await runtime.dispose();
    },
  );

  it('deduplicates concurrent captures but applies each caller’s since hash separately', async () => {
    const { runtime, screenshot, files, withLease } = setup();
    const gate = deferred();
    screenshot.mockImplementation(() => gate.promise);
    const hash = createHash('sha256').update(PNG).digest('hex');
    const first = runtime.frame('lease-a');
    const unchanged = runtime.frame('lease-a', hash);
    gate.resolve();
    const frame = await first;
    expect(frame).toMatchObject({ state: 'ok', hash });
    await expect(unchanged).resolves.toEqual({
      state: 'unchanged',
      hash,
      capturedAt: frame.state === 'ok' ? frame.capturedAt : undefined,
    });
    expect(withLease).toHaveBeenCalledTimes(1);
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(files.remove).toHaveBeenCalledTimes(1);
    await expect(runtime.frame('lease-a', hash)).resolves.toMatchObject({ state: 'unchanged', hash });
    expect(screenshot).toHaveBeenCalledTimes(2);
    await runtime.dispose();
  });

  it('does not return a late frame to an aborted caller joining an in-flight capture', async () => {
    const { runtime, screenshot } = setup();
    const started = deferred();
    const gate = deferred();
    screenshot.mockImplementation(() => {
      started.resolve();
      return gate.promise;
    });
    const first = runtime.frame('lease-a');
    await started.promise;
    const aborter = new AbortController();
    const joined = runtime.frame('lease-a', undefined, aborter.signal);
    aborter.abort();
    gate.resolve();
    await expect(first).resolves.toMatchObject({ state: 'ok' });
    await expect(joined).resolves.toEqual({ state: 'released' });
    expect(screenshot).toHaveBeenCalledTimes(1);
    await runtime.dispose();
  });

  it('keeps the capture alive until the last reader cancels', async () => {
    const { runtime, screenshot } = setup();
    const gate = deferred();
    const started = deferred();
    screenshot.mockImplementation(() => {
      started.resolve();
      return gate.promise;
    });
    const controller = new AbortController();
    const first = runtime.frame('lease-a', undefined, controller.signal);
    await started.promise;
    const second = runtime.frame('lease-a');
    controller.abort();
    await expect(first).resolves.toEqual({ state: 'released' });
    expect(screenshot.mock.calls[0]![3]?.aborted).toBe(false);
    gate.resolve();
    await expect(second).resolves.toMatchObject({ state: 'ok' });
    expect(screenshot).toHaveBeenCalledTimes(1);
  });

  it.each(['abort', 'dispose'] as const)('suppresses late frames and awaits cleanup on %s', async (stop) => {
    const { runtime, screenshot, files } = setup();
    const started = deferred();
    const gate = deferred();
    screenshot.mockImplementation(() => {
      started.resolve();
      return gate.promise;
    });
    const aborter = new AbortController();
    const result = runtime.frame('lease-a', undefined, aborter.signal);
    await started.promise;
    let disposed = false;
    const stopping =
      stop === 'dispose'
        ? runtime.dispose().then(() => {
            disposed = true;
          })
        : undefined;
    if (stop === 'abort') aborter.abort();
    expect(screenshot.mock.calls[0]![3]?.aborted).toBe(true);
    expect(disposed).toBe(false);
    gate.resolve();
    await expect(result).resolves.toEqual({ state: 'released' });
    await stopping;
    expect(files.read).not.toHaveBeenCalled();
    expect(files.remove).toHaveBeenCalledTimes(1);
    await runtime.dispose();
    await expect(runtime.frame('lease-a')).resolves.toEqual({ state: 'released' });
    expect(screenshot).toHaveBeenCalledTimes(1);
  });

  it.each(['screenshot', 'read'] as const)(
    'suppresses pixels when ownership is lost during awaited %s and cleans scratch',
    async (stage) => {
      const { runtime, screenshot, files, resolveLease, withLease } = setup();
      const started = deferred();
      const gate = deferred();
      if (stage === 'screenshot') {
        screenshot.mockImplementation(async () => {
          started.resolve();
          await gate.promise;
        });
      } else {
        files.read.mockImplementation(async () => {
          started.resolve();
          await gate.promise;
          return PNG;
        });
      }
      const result = runtime.frame('lease-a');
      const joined = runtime.frame('lease-a', createHash('sha256').update(PNG).digest('hex'));
      await started.promise;
      resolveLease.mockRejectedValue(
        new IosError({ code: 'IOS_LEASE_LOST', reason: 'Released by another pool instance' }),
      );
      gate.resolve();
      await expect(result).resolves.toEqual({ state: 'released' });
      await expect(joined).resolves.toEqual({ state: 'released' });
      expect(resolveLease).toHaveBeenCalledExactlyOnceWith('root-session', 'lease-a');
      expect(withLease).toHaveBeenCalledTimes(1);
      expect(files.remove).toHaveBeenCalledExactlyOnceWith(screenshot.mock.calls[0]![1]);
      await runtime.dispose();
    },
  );

  it.each([
    ['withdrawn', 'screenshot'],
    ['replaced', 'screenshot'],
    ['withdrawn', 'read'],
    ['replaced', 'read'],
    ['withdrawn', 'resolveLease'],
    ['replaced', 'resolveLease'],
  ] as const)('suppresses a late frame from a %s pool during %s', async (change, stage) => {
    const { runtime, current, files, screenshot, resolveLease } = setup();
    const started = deferred();
    const gate = deferred();
    const wait = async () => {
      started.resolve();
      await gate.promise;
    };
    if (stage === 'screenshot') screenshot.mockImplementation(wait);
    if (stage === 'read')
      files.read.mockImplementation(async () => {
        await wait();
        return PNG;
      });
    if (stage === 'resolveLease')
      resolveLease.mockImplementation(async () => {
        await wait();
        return lease;
      });
    const result = runtime.frame('lease-a');
    await started.promise;
    current.pool = change === 'withdrawn' ? undefined : { ...current.pool! };
    gate.resolve();
    await expect(result).resolves.toEqual({ state: 'released' });
    expect(files.remove).toHaveBeenCalledExactlyOnceWith(screenshot.mock.calls[0]![1]);
    await runtime.dispose();
  });

  it.each(['withdrawn', 'replaced'] as const)('discards metadata awaited from a %s pool', async (change) => {
    const { runtime, current, status } = setup();
    const gate = deferred();
    const snapshot = await status();
    status.mockImplementation(async () => {
      await gate.promise;
      return snapshot;
    });
    const result = runtime.read();
    current.pool = change === 'withdrawn' ? undefined : { ...current.pool! };
    gate.resolve();
    await expect(result).resolves.toEqual({ supported: false, devices: [] });
    await runtime.dispose();
  });

  it('handles an absent pool without attempting native work', async () => {
    const { runtime, current, withLease } = setup();
    current.pool = undefined;
    await expect(runtime.read()).resolves.toMatchObject({ supported: false, devices: [] });
    await expect(runtime.frame('lease-a')).resolves.toEqual({ state: 'released' });
    expect(withLease).not.toHaveBeenCalled();
    await runtime.dispose();
  });
});
