import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { IosError } from '../../../src/dataTypes/iosErrors';
import type { IosLease, IosPool, PhysicalDeviceStatus } from '../../../src/services/devicePool/type';
import type { IosBuilds } from '../../../src/services/iosBuilds/type';
import { createIosNamespace } from '../../../src/services/iosNamespace';
import type { FinishedRecording, IosRecorder } from '../../../src/services/iosRecorder/type';
import { createFakeSimctl } from '../../fixtures/fakeSimctl';

const LEASE: IosLease = {
  kind: 'simulator',
  leaseId: 'lease-1',
  udid: 'UDID-1234',
  name: 'po-pool-1',
  acquiredAt: '2026-01-01T00:00:00.000Z',
};

function setup(
  options: {
    pool?: boolean;
    t?: (key: string, fallback: string) => string;
    artifacts?: string | undefined;
    emit?: boolean;
    builds?: IosBuilds;
    recorder?: IosRecorder;
  } = {},
) {
  const simctl = createFakeSimctl();
  const written = new Map<string, string>();
  const pool = {
    simctl,
    status: vi.fn(async () => ({ supported: true })),
    acquire: vi.fn(async () => LEASE),
    release: vi.fn(async () => LEASE),
    leases: vi.fn(async () => [LEASE]),
    resolveLease: vi.fn(async (_owner: string, leaseId?: string) => {
      if (leaseId === 'gone') throw new IosError({ code: 'IOS_LEASE_LOST', reason: 'gone' });
      return LEASE;
    }),
    withLease: vi.fn(async (owner: string, leaseId: string | undefined, work: (lease: IosLease) => Promise<unknown>) =>
      work(await pool.resolveLease(owner, leaseId)),
    ),
    recordInstalled: vi.fn(async () => undefined),
    forgetInstalled: vi.fn(async () => undefined),
    ...(options.recorder ? { recorder: options.recorder } : {}),
  } as unknown as IosPool;
  const disposers: (() => void)[] = [];
  const controller = new AbortController();
  const emitImage = vi.fn(() => ({ emitted: true as const }));
  const run: PoCodemodeRun = {
    sessionId: 'child-session',
    signal: controller.signal,
    onDispose: (cleanup) => {
      disposers.push(cleanup as () => void);
    },
    ...(options.emit === false ? {} : { emitImage }),
  };
  const namespace = createIosNamespace({
    invocation: { runExit: Effect.runPromiseExit },
    sessionId: 'child-session',
    t: options.t,
    builds: async () => options.builds,
    owner: 'root-session',
    pool: () => (options.pool === false ? undefined : pool),
    files: {
      exists: async (filePath) => filePath.startsWith('/builds/') || written.has(filePath),
      readBinary: async () => new Uint8Array([1, 2, 3]),
      writeText: async (filePath, text) => void written.set(filePath, text),
      size: async (filePath) => written.get(filePath)?.length ?? 0,
      directory: async (name) => {
        const root = 'artifacts' in options ? options.artifacts : '/artifacts';
        return root === undefined ? undefined : `${root}/ios-${name}`;
      },
    },
  });
  const ios = namespace.bind(run) as Record<string, (input?: unknown) => Promise<unknown>>;
  return {
    ios,
    pool,
    simctl,
    run,
    namespace,
    controller,
    emitImage,
    written,
    dispose: () => disposers.forEach((fn) => fn()),
  };
}

describe('ios namespace', () => {
  it('registers only through the trusted optional build service without requiring a simulator', async () => {
    const build = {
      id: 'opaque',
      artifactPath: 'App.ipa',
      name: 'App.ipa',
      size: 1,
      registeredAt: '2026-01-01T00:00:00Z',
    };
    const builds: IosBuilds = {
      artifactDirectory: '/owned/artifacts',
      latest: vi.fn(),
      share: vi.fn(),
      register: vi.fn(async () => build),
    };
    const live: { pool: boolean; builds?: IosBuilds } = { pool: false };
    const f = setup(live);
    await expect(f.ios.buildDirectory!()).rejects.toThrow(/no registered/u);
    live.builds = builds;
    expect(await f.ios.buildDirectory!()).toEqual({ path: '/owned/artifacts' });
    expect(await f.ios.registerBuild!({ artifactPath: 'App.ipa' })).toEqual(build);
    expect(builds.register).toHaveBeenCalledWith({ artifactPath: 'App.ipa' });
    expect(builds.share).not.toHaveBeenCalled();
    for (const input of [
      null,
      [],
      'App.ipa',
      { artifactPath: 'App.ipa', trusted: true },
      { artifactPath: 'App.ipa', sessionId: 'other' },
      { artifactPath: 'App.ipa', name: 1 },
    ])
      await expect(f.ios.registerBuild!(input)).rejects.toThrow(/registerBuild/u);
    f.dispose();
    await expect(f.ios.registerBuild!({ artifactPath: 'App.ipa' })).rejects.toThrow(/disposed/u);
    const aborted = setup({ builds });
    aborted.controller.abort(new Error('aborted'));
    await expect(aborted.ios.registerBuild!({ artifactPath: 'App.ipa' })).rejects.toThrow(/aborted/u);
    await expect(setup().ios.registerBuild!({ artifactPath: 'App.ipa' })).rejects.toThrow(/no registered/u);
  });
  it('declares every member it binds', () => {
    const { ios, namespace } = setup();
    expect(namespace.name).toBe('ios');
    expect(namespace.summary.length).toBeLessThanOrEqual(600);
    for (const member of Object.keys(ios)) expect(namespace.declarations).toContain(`${member}(`);
  });

  it('refuses another session', () => {
    const { namespace, run } = setup();
    expect(() => namespace.bind({ ...run, sessionId: 'other' })).toThrow(/another session/u);
  });

  it('leases for the root session, passing the run signal', async () => {
    const { ios, pool, run } = setup();
    expect(await ios.acquire!({ label: 'x', waitMs: 0 })).toEqual(LEASE);
    expect(pool.acquire).toHaveBeenCalledWith('root-session', { label: 'x', waitMs: 0, signal: run.signal });
    await ios.release!({ reset: 'erase' });
    expect(pool.release).toHaveBeenCalledWith('root-session', undefined, 'erase');
    await ios.status!();
    expect(pool.status).toHaveBeenCalledWith('root-session');
    expect(await ios.leases!()).toEqual([LEASE]);
  });

  it('validates arguments at the boundary', async () => {
    const { ios } = setup();
    await expect(ios.acquire!({ waitMs: -1 })).rejects.toThrow(
      /IOS_INVALID_ARGUMENT: Invalid ios.acquire arguments: \/waitMs/u,
    );
    await expect(ios.acquire!({ extra: true })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    await expect(ios.launch!({ bundleId: 'bad id;rm' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    await expect(ios.install!({ path: 'relative/App.app' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    await expect(ios.install!({ path: '/builds/App.ipa' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    await expect(ios.install!({ path: '/missing/App.app' })).rejects.toThrow(/does not exist/u);
    await expect(ios.openUrl!({ url: 'no scheme' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    await expect(ios.logs!({ process: 'a"b' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
  });

  it('installs, launches, terminates, uninstalls and opens URLs on the lease device', async () => {
    const { ios, pool, simctl } = setup();
    expect(await ios.install!({ path: '/builds/App.app/' })).toEqual({ bundleId: 'com.example.app' });
    expect(pool.recordInstalled).toHaveBeenCalledWith('UDID-1234', 'com.example.app');
    expect(await ios.launch!({ bundleId: 'com.example.app', args: ['-a'] })).toEqual({ pid: 4242 });
    expect(await ios.terminate!({ bundleId: 'com.example.app' })).toEqual({ wasRunning: true });
    await ios.uninstall!({ bundleId: 'com.example.app' });
    expect(pool.forgetInstalled).toHaveBeenCalledWith('UDID-1234', 'com.example.app');
    await ios.openUrl!({ url: 'myapp://home', leaseId: 'lease-1' });
    expect(simctl.calls).toEqual([
      'bundleIdOf /builds/App.app',
      'install UDID-1234 /builds/App.app',
      'launch UDID-1234 com.example.app',
      'terminate UDID-1234 com.example.app',
      'uninstall UDID-1234 com.example.app',
      'openUrl UDID-1234 myapp://home',
    ]);
    await expect(ios.launch!({ bundleId: 'com.example.app', leaseId: 'gone' })).rejects.toThrow(/IOS_LEASE_LOST/u);
  });

  it('saves a screenshot and shows it to the model', async () => {
    const { ios, emitImage } = setup();
    const result = (await ios.screenshot!()) as { savedPath: string };
    expect(result.savedPath).toMatch(/^\/artifacts\/ios-screenshots\/ios-UDID-123-\d+\.png$/u);
    expect(emitImage).toHaveBeenCalledWith({ data: 'AQID', mimeType: 'image/png' });
    expect(await setup({ emit: false }).ios.screenshot!()).toMatchObject({
      modelVisibilityWarning: expect.any(String),
    });
    await expect(setup({ artifacts: undefined }).ios.screenshot!()).rejects.toThrow(/no session artifacts/u);
  });

  describe('recording', () => {
    function recorderWith(finished: FinishedRecording | undefined) {
      return { start: vi.fn(async () => undefined), stop: vi.fn(async () => finished), dispose: vi.fn() };
    }

    it('records into a fresh mp4 under the session artifacts and returns its size', async () => {
      const recorder = recorderWith(undefined);
      const { ios, written } = setup({ recorder });
      const started = (await ios.startRecording!({ maxSeconds: 30 })) as { savedPath: string; maxSeconds: number };
      expect(started.savedPath).toMatch(/^\/artifacts\/ios-recordings\/[0-9a-f-]{36}\.mp4$/u);
      expect(recorder.start).toHaveBeenCalledWith({
        udid: LEASE.udid,
        kind: 'simulator',
        filePath: started.savedPath,
        maxSeconds: 30,
      });
      written.set(started.savedPath, 'video');
      recorder.stop.mockResolvedValueOnce({ filePath: started.savedPath, durationMs: 1200 });
      expect(await ios.stopRecording!()).toEqual({ savedPath: started.savedPath, bytes: 5, durationMs: 1200 });
      expect(recorder.stop).toHaveBeenCalledWith(LEASE.udid);
      expect(await setup({ recorder }).ios.startRecording!()).toMatchObject({ maxSeconds: 600 });
    });

    it('refuses without a recorder or artifacts, with nothing recording, and on an empty file', async () => {
      await expect(setup().ios.startRecording!()).rejects.toThrow(/IOS_UNSUPPORTED_HOST: Screen recording/u);
      await expect(
        setup({ recorder: recorderWith(undefined), artifacts: undefined }).ios.startRecording!(),
      ).rejects.toThrow(/no session artifacts/u);
      await expect(setup({ recorder: recorderWith(undefined) }).ios.stopRecording!()).rejects.toThrow(
        /IOS_INVALID_ARGUMENT: Nothing is recording/u,
      );
      const empty = recorderWith({ filePath: '/artifacts/ios-recordings/x.mp4', durationMs: 10 });
      await expect(setup({ recorder: empty }).ios.stopRecording!()).rejects.toThrow(/IOS_COMMAND_FAILED: .* is empty/u);
      await expect(setup().ios.startRecording!({ maxSeconds: 3601 })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    });
  });

  it('returns the newest log lines with a narrowed predicate', async () => {
    const { ios, simctl } = setup();
    const logs = vi.spyOn(simctl, 'logs');
    expect(await ios.logs!({ maxLines: 2, process: 'App', subsystem: 'com.example' })).toEqual({
      lines: ['two', 'three'],
      truncated: true,
    });
    expect(logs.mock.calls[0]![1]).toEqual({
      lastSeconds: 60,
      predicate: 'process == "App" AND subsystem == "com.example"',
    });
    expect(await ios.logs!()).toEqual({ lines: ['one', 'two', 'three'], truncated: false });
  });

  it('uses the shared pool queue for lease work', async () => {
    const { ios, pool } = setup();
    await ios.launch!({ bundleId: 'com.a', leaseId: 'lease-1' });
    expect(pool.withLease).toHaveBeenCalledWith('root-session', 'lease-1', expect.any(Function));
  });

  it('stops after the run ends or the pool is gone', async () => {
    const disposed = setup();
    disposed.dispose();
    await expect(disposed.ios.status!()).rejects.toThrow(/disposed/u);
    const aborted = setup();
    aborted.controller.abort(new Error('cancelled'));
    await expect(aborted.ios.status!()).rejects.toThrow(/cancelled/u);
    await expect(setup({ pool: false }).ios.status!()).rejects.toThrow(/IOS_UNSUPPORTED_HOST/u);
  });

  describe('physical devices', () => {
    const PHONE: IosLease = { ...LEASE, kind: 'device', leaseId: 'phone-1', udid: '00008110-000A1C2E3F4A5B6C' };

    const DEVICE: PhysicalDeviceStatus = {
      udid: PHONE.udid,
      identifier: PHONE.udid,
      name: "Sam's iPhone",
      model: 'iPhone 16',
      osVersion: '18.0',
      platform: 'iOS',
      paired: true,
      connected: true,
      leased: false,
      availability: 'available',
    };

    function onPhone(devicectl = true, t?: (key: string, fallback: string) => string) {
      const context = setup({ t });
      const calls: string[] = [];
      const pool = context.pool as unknown as Record<string, unknown>;
      pool.resolveLease = vi.fn(async () => PHONE);
      pool.devices = vi.fn(async () => [{ udid: PHONE.udid, leased: true }]);
      pool.acquireDevice = vi.fn(async () => PHONE);
      if (devicectl) {
        pool.devicectl = {
          screenshot: async (id: string, file: string, maxPixels: number) =>
            void calls.push(`screenshot ${id} ${file} ${String(maxPixels)}`),
          listDevices: async () => [],
          install: async (id: string, app: string) => void calls.push(`install ${id} ${app}`),
          uninstall: async (id: string, bundle: string) => void calls.push(`uninstall ${id} ${bundle}`),
          launch: async (id: string, bundle: string, args: string[]) =>
            void calls.push(`launch ${id} ${bundle} ${args.join(' ')}`),
          consoleLines: () => [
            { at: Date.now() - 120_000, line: 'old' },
            { at: Date.now(), line: 'one' },
            { at: Date.now(), line: 'two' },
          ],
        };
      }
      return { ...context, calls };
    }

    it('creates bilingual approval chrome once without translating device identity', async () => {
      let chinese = true;
      const { namespace, pool } = onPhone(true, (key, fallback) =>
        chinese && key === 'ios.approval.title' ? '使用实体 iOS 设备' : fallback,
      );
      pool.devices = vi.fn(async () => [DEVICE]);
      const policy = namespace.approval!.acquireDevice!;
      const description = await policy.describe({ udid: PHONE.udid });
      chinese = false;
      expect(description.title).toBe('使用实体 iOS 设备');
      expect(description.details?.slice(0, 3).map((row) => row.value)).toEqual([DEVICE.name, DEVICE.model, PHONE.udid]);
      expect((await policy.describe({ udid: PHONE.udid })).title).toBe('Use a physical iOS device');
    });

    it('gates only acquireDevice behind a human approval naming the device and grant', async () => {
      const { namespace, pool } = onPhone();
      pool.devices = vi.fn(async () => [DEVICE]);
      expect(Object.keys(namespace.approval ?? {})).toEqual(['acquireDevice']);
      const policy = namespace.approval!.acquireDevice!;
      expect(policy.requirement).toBe('human');
      const input = { udid: PHONE.udid, label: 'qa' };
      expect(await policy.resolve!([input])).toEqual([input]);
      expect(() => policy.resolve!([{ udid: 'bad' }])).toThrow('IOS_INVALID_ARGUMENT');
      const description = await policy.describe({ udid: PHONE.udid });
      expect(description).toMatchObject({
        source: 'iOS',
        title: 'Use a physical iOS device',
        summary: expect.stringContaining('this session and its subagents'),
        details: [
          { label: 'Device', value: "Sam's iPhone" },
          { label: 'Model', value: 'iPhone 16' },
          { label: 'UDID', value: PHONE.udid },
          {
            label: 'Duration',
            value: expect.stringContaining('ios.release(), root session teardown, or server stop/reclamation'),
          },
          { label: 'Controls', value: expect.stringContaining('signing and USB') },
          { label: 'Capture', value: expect.stringContaining('shown to the model') },
          { label: 'Logs', value: expect.stringContaining('not device-wide logs') },
          { label: 'On release', value: expect.stringContaining('Does not reset or erase') },
        ],
      });
      expect(pool.devices).toHaveBeenCalledWith('root-session');
      expect(description.details!.length).toBeLessThanOrEqual(12);
      expect(description.details!.every((row) => row.label.length <= 60 && row.value.length <= 300)).toBe(true);
      await expect(policy.describe(undefined)).rejects.toThrow('IOS_INVALID_ARGUMENT');
      pool.devices = vi.fn(async () => []);
      await expect(policy.describe({ udid: PHONE.udid })).rejects.toThrow('no longer visible');
    });

    it('preserves long target text verbatim and refuses oversized descriptions', async () => {
      const { namespace, pool } = onPhone();
      const policy = namespace.approval!.acquireDevice!;
      const name = '📱'.repeat(151);
      pool.devices = vi.fn(async () => [{ ...DEVICE, name, model: 'iPhone' }]);
      expect(await policy.describe({ udid: PHONE.udid })).toMatchObject({
        content: `${name}\niPhone`,
        details: expect.arrayContaining([{ label: 'Device', value: 'See full target below' }]),
      });
      pool.devices = vi.fn(async () => [{ ...DEVICE, name: 'x'.repeat(65_537), model: 'iPhone' }]);
      await expect(policy.describe({ udid: PHONE.udid })).rejects.toThrow('too long');
      await expect(
        setup({ pool: false }).namespace.approval!.acquireDevice!.describe({ udid: PHONE.udid }),
      ).rejects.toThrow('IOS_UNSUPPORTED_HOST');
    });

    it('lists and leases phones for the root session, validating the udid', async () => {
      const { ios, pool } = onPhone();
      expect(await ios.devices!()).toEqual([{ udid: PHONE.udid, leased: true }]);
      expect(pool.devices).toHaveBeenCalledWith('root-session');
      expect(await ios.acquireDevice!({ udid: PHONE.udid, label: 'qa' })).toEqual(PHONE);
      expect(pool.acquireDevice).toHaveBeenCalledWith('root-session', PHONE.udid, 'qa', expect.any(AbortSignal));
      await expect(ios.acquireDevice!({ udid: 'x' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    });

    it('installs, launches and uninstalls through devicectl, never simctl', async () => {
      const { ios, pool, simctl, calls } = onPhone();
      expect(await ios.install!({ path: '/builds/App.app' })).toEqual({ bundleId: expect.any(String) });
      expect(await ios.launch!({ bundleId: 'com.a', args: ['-x'] })).toEqual({});
      await ios.uninstall!({ bundleId: 'com.a' });
      expect(calls).toEqual([
        `install ${PHONE.udid} /builds/App.app`,
        `launch ${PHONE.udid} com.a -x`,
        `uninstall ${PHONE.udid} com.a`,
      ]);
      expect(simctl.calls.filter((call) => !call.startsWith('bundleIdOf'))).toEqual([]);
      expect(pool.recordInstalled).not.toHaveBeenCalled();
    });

    it('reads recent console lines of the launched app as phone logs', async () => {
      const { ios } = onPhone();
      expect(await ios.logs!()).toEqual({ lines: ['one', 'two'], truncated: false });
      expect(await ios.logs!({ lastSeconds: 300, maxLines: 2 })).toEqual({ lines: ['one', 'two'], truncated: true });
      await expect(ios.logs!({ process: 'App' })).rejects.toThrow(/IOS_INVALID_ARGUMENT/u);
    });

    it('saves phone screenshots through devicectl', async () => {
      const { ios, simctl, calls, emitImage } = onPhone();
      const { savedPath } = (await ios.screenshot!()) as { savedPath: string };
      expect(savedPath).toMatch(/^\/artifacts\/ios-screenshots\/ios-00008110-\d+\.png$/u);
      expect(calls).toEqual([expect.stringMatching(new RegExp(`^screenshot ${PHONE.udid} ${savedPath} \\d+$`, 'u'))]);
      expect(simctl.calls).toEqual([]);
      expect(emitImage).toHaveBeenCalled();
    });

    it('refuses simulator-only calls on a phone, and phone calls without devicectl', async () => {
      const { ios } = onPhone(false);
      for (const [call, input] of [
        ['terminate', { bundleId: 'com.a' }],
        ['openUrl', { url: 'https://example.com' }],
      ] as const) {
        await expect(ios[call]!(input)).rejects.toThrow(
          new RegExp(`IOS_UNSUPPORTED_HOST: ios.${call} works on simulators only`, 'u'),
        );
      }
      for (const [call, input] of [
        ['observe', {}],
        ['tap', { x: 1, y: 1 }],
      ] as const) {
        await expect(ios[call]!(input)).rejects.toThrow(/IOS_HELPER_UNAVAILABLE: Phone controls need/u);
      }
      for (const [call, input] of [
        ['launch', { bundleId: 'com.a' }],
        ['screenshot', {}],
        ['logs', {}],
      ] as const) {
        await expect(ios[call]!(input)).rejects.toThrow(/IOS_UNSUPPORTED_HOST: Physical devices need devicectl/u);
      }
    });
  });
});

it('matches the discovery contract', () => {
  assertCodemodeContract(setup());
});
