import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isIosError } from '../../../src/dataTypes/iosErrors';
import { createDeviceCtl, parsePhysicalDevices } from '../../../src/services/devicectl';
import type { RunCommand } from '../../../src/services/simctl/type';

const LISTING = JSON.stringify({
  result: {
    devices: [
      {
        identifier: 'CORE-1',
        deviceProperties: { name: 'Phone', osVersionNumber: '18.1' },
        hardwareProperties: { udid: '00008110-000A', marketingName: 'iPhone 16', platform: 'iOS', reality: 'physical' },
        connectionProperties: { pairingState: 'paired', tunnelState: 'connected' },
      },
      {
        identifier: 'CORE-2',
        hardwareProperties: { udid: '00008110-000B', reality: 'physical' },
        connectionProperties: { pairingState: 'unpaired' },
      },
    ],
  },
});

// Sanitized projection of Xcode 27.1 `devicectl list devices` output, without deprecated fields.
const PHONE = {
  identifier: 'CORE-PHONE',
  visibilityClass: 'default',
  properties: {
    hardware: { udid: '00008130-000A', marketingName: 'iPhone 15 Pro', platform: 'iOS', reality: 'physical' },
    state: { name: 'Phone' },
    software: { osVersionNumber: { stringValue: '26.6.2' } },
    connection: { pairingState: 'paired', state: 'disconnected' },
  },
};
const SIMULATOR = {
  identifier: 'SIM-1',
  visibilityClass: 'simulators',
  properties: {
    hardware: { udid: 'SIM-1', marketingName: 'iPhone 17 Pro', platform: 'iOS', reality: 'simulated' },
    state: { name: 'Test simulator', visibilityClass: 'simulators' },
    software: { osVersionNumber: { stringValue: '26.5' } },
    connection: { pairingState: 'paired', state: 'connected' },
  },
};

const listing = (devices: unknown[]) => JSON.stringify({ result: { devices } });

describe('parsePhysicalDevices', () => {
  it('reads legacy fields and fills missing optional fields with empty values', () => {
    expect(parsePhysicalDevices(LISTING)).toEqual([
      {
        udid: '00008110-000A',
        identifier: 'CORE-1',
        name: 'Phone',
        model: 'iPhone 16',
        osVersion: '18.1',
        platform: 'iOS',
        paired: true,
        connected: true,
      },
      {
        udid: '00008110-000B',
        identifier: 'CORE-2',
        name: '',
        model: '',
        osVersion: '',
        platform: '',
        paired: false,
        connected: false,
      },
    ]);
  });

  it('reads modern phone fields and excludes both connected and disconnected simulators', () => {
    const disconnectedSimulator = {
      ...SIMULATOR,
      identifier: 'SIM-2',
      properties: { ...SIMULATOR.properties, connection: { pairingState: 'paired', state: 'disconnected' } },
    };
    expect(parsePhysicalDevices(listing([SIMULATOR, PHONE, disconnectedSimulator]))).toEqual([
      {
        udid: '00008130-000A',
        identifier: 'CORE-PHONE',
        name: 'Phone',
        model: 'iPhone 15 Pro',
        osVersion: '26.6.2',
        platform: 'iOS',
        paired: true,
        connected: false,
      },
    ]);
  });

  it('prefers modern fields over conflicting legacy fields', () => {
    expect(
      parsePhysicalDevices(
        listing([
          {
            ...PHONE,
            hardwareProperties: { udid: 'OLD-UDID', marketingName: 'Old model', platform: 'old', reality: 'physical' },
            deviceProperties: { name: 'Old name', osVersionNumber: '18.1' },
            connectionProperties: { pairingState: 'unpaired', tunnelState: 'connected' },
          },
        ]),
      ),
    ).toEqual(parsePhysicalDevices(listing([PHONE])));
  });

  it('uses legacy fields when their modern replacements are absent', () => {
    expect(
      parsePhysicalDevices(
        listing([
          {
            identifier: 'CORE-1',
            properties: { hardware: { reality: 'physical' }, connection: { pairingState: 'paired' } },
            hardwareProperties: { udid: '00008110-000A', marketingName: 'iPhone 16', platform: 'iOS' },
            deviceProperties: { name: 'Phone', osVersionNumber: '18.1' },
            connectionProperties: { tunnelState: 'connected' },
          },
        ]),
      ),
    ).toEqual([
      expect.objectContaining({
        udid: '00008110-000A',
        name: 'Phone',
        model: 'iPhone 16',
        osVersion: '18.1',
        paired: true,
        connected: true,
      }),
    ]);
  });

  it('fails closed for unknown or conflicting reality, simulator visibility and invalid identities', () => {
    const hardware = (reality: unknown, udid: unknown = 'D1') => ({ properties: { hardware: { reality, udid } } });
    expect(
      parsePhysicalDevices(
        listing([
          null,
          'not a device',
          { hardwareProperties: { udid: 'D1' }, visibilityClass: 'default' },
          hardware(undefined),
          hardware(null),
          hardware('unknown'),
          hardware('simulated'),
          hardware('physical', ''),
          hardware('physical', 123),
          { ...PHONE, hardwareProperties: { reality: 'simulated' } },
          { ...hardware('simulated'), hardwareProperties: { reality: 'physical' } },
          { ...PHONE, visibilityClass: 'simulators' },
          { ...PHONE, properties: { ...PHONE.properties, state: { visibilityClass: 'simulators' } } },
        ]),
      ),
    ).toEqual([]);
  });

  it('accepts real hardware that reports no reality, identified by its ECID', () => {
    // Sanitized from an iPhone 11 Pro Max on iOS 26.5 over USB, which omits reality and marketingName.
    const noReality = {
      identifier: 'CORE-NO-REALITY',
      visibilityClass: 'default',
      deviceProperties: { name: 'Phone', osVersionNumber: '26.5' },
      hardwareProperties: { udid: '00008030-000A', ecid: 1234, platform: 'iOS', productType: 'iPhone12,5' },
      connectionProperties: { pairingState: 'paired', tunnelState: 'disconnected' },
    };
    expect(parsePhysicalDevices(listing([noReality]))).toEqual([
      {
        udid: '00008030-000A',
        identifier: 'CORE-NO-REALITY',
        name: 'Phone',
        model: 'iPhone12,5',
        osVersion: '26.5',
        platform: 'iOS',
        paired: true,
        connected: false,
      },
    ]);
    expect(
      parsePhysicalDevices(
        listing([
          { ...noReality, hardwareProperties: { ...noReality.hardwareProperties, ecid: '1234' } },
          { ...noReality, visibilityClass: 'simulators' },
          { ...noReality, hardwareProperties: { ...noReality.hardwareProperties, reality: 'simulated' } },
        ]),
      ),
    ).toEqual([]);
  });

  it('does not turn malformed modern connection fields into legacy readiness', () => {
    expect(
      parsePhysicalDevices(
        listing([
          {
            ...PHONE,
            properties: { ...PHONE.properties, connection: { pairingState: false, state: false } },
            connectionProperties: { pairingState: 'paired', tunnelState: 'connected' },
          },
        ]),
      ),
    ).toEqual([expect.objectContaining({ paired: false, connected: false })]);
  });

  it('reads an empty or shapeless result as no devices', () => {
    expect(parsePhysicalDevices('{}')).toEqual([]);
    expect(parsePhysicalDevices('{"result":{"devices":{}}}')).toEqual([]);
    expect(parsePhysicalDevices('[1]')).toEqual([]);
  });

  it('refuses unreadable JSON', () => {
    let error: unknown;
    try {
      parsePhysicalDevices('not json');
    } catch (caught) {
      error = caught;
    }
    expect(isIosError(error) && error.code).toBe('IOS_COMMAND_FAILED');
  });
});

/** `console` is what a console launch prints before it waits; `exitEarly` ends it with that code instead of waiting. */
function setup(
  exitCode = 0,
  console = 'Launched application with com.a bundle identifier.\r\nWaiting for the application to terminate…\r\n',
  exitEarly?: number,
) {
  const calls: { argv: readonly string[]; timeoutMs?: number; signal?: AbortSignal }[] = [];
  const files = new Map<string, string>();
  const removed: string[] = [];
  const run: RunCommand = async (argv, options) => {
    const { onOutput, ...rest } = options ?? {};
    calls.push({ argv, ...rest });
    const jsonAt = argv.indexOf('--json-output');
    if (jsonAt >= 0) files.set(argv[jsonAt + 1] as string, LISTING);
    if (argv.includes('--console')) {
      onOutput?.(console, 'stdout');
      onOutput?.('app err\r\npartial', 'stderr');
      if (exitEarly !== undefined) return { exitCode: exitEarly, stdout: console, stderr: 'ERROR: not installed' };
      await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve, { once: true }));
      throw new Error('aborted');
    }
    return { exitCode, stdout: '', stderr: exitCode === 0 ? '' : 'ERROR: device locked\nmore' };
  };
  const devicectl = createDeviceCtl({
    invocation: { runExit: Effect.runPromiseExit },
    run,
    scratchDirectory: '/po/ios',
    readText: async (file) => files.get(file) ?? '',
    remove: async (file) => {
      removed.push(file);
    },
  });
  return { devicectl, calls, removed };
}
describe('createDeviceCtl', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shares one spawn across seven readers and isolates cancellation', async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = vi.fn<RunCommand>(async () => {
      await ready;
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const remove = vi.fn(async () => {});
    const devicectl = createDeviceCtl({
      invocation: { runExit: Effect.runPromiseExit },
      run,
      scratchDirectory: '/po/ios',
      readText: async () => LISTING,
      remove,
    });
    const controller = new AbortController();
    const cancelled = devicectl.listDevices(controller.signal);
    const readers = Array.from({ length: 6 }, () => devicectl.listDevices());
    controller.abort(new Error('cancelled'));
    await expect(cancelled).rejects.toThrow('cancelled');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]?.signal).toBeUndefined();
    finish();
    expect(await Promise.all(readers)).toEqual(Array.from({ length: 6 }, () => parsePhysicalDevices(LISTING)));
    expect(remove).toHaveBeenCalledTimes(1);
    const cached = await devicectl.listDevices();
    cached.pop();
    expect(await devicectl.listDevices()).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('finishes host discovery and populates the cache after its only reader aborts', async () => {
    let finish!: () => void;
    let cleanup!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const removed = new Promise<void>((resolve) => {
      cleanup = resolve;
    });
    const run = vi.fn<RunCommand>(async () => {
      await ready;
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const devicectl = createDeviceCtl({
      invocation: { runExit: Effect.runPromiseExit },
      run,
      scratchDirectory: '/po/ios',
      readText: async () => LISTING,
      remove: async () => cleanup(),
    });
    const controller = new AbortController();
    const reader = devicectl.listDevices(controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(reader).rejects.toThrow('cancelled');
    finish();
    await removed;
    expect(await devicectl.listDevices()).toEqual(parsePhysicalDevices(LISTING));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('reuses the cache until expiry and backs off empty results before recovering', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    let output = LISTING;
    const run = vi.fn<RunCommand>(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const devicectl = createDeviceCtl({
      invocation: { runExit: Effect.runPromiseExit },
      run,
      scratchDirectory: '/po/ios',
      readText: async () => output,
      remove: async () => {},
    });
    await devicectl.listDevices();
    clock.mockReturnValue(1999);
    await devicectl.listDevices();
    expect(run).toHaveBeenCalledTimes(1);
    output = listing([]);
    clock.mockReturnValue(2000);
    expect(await devicectl.listDevices()).toEqual([]);
    output = LISTING;
    clock.mockReturnValue(11999);
    expect(await devicectl.listDevices()).toEqual([]);
    expect(run).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(12000);
    expect(await devicectl.listDevices()).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it.each(['command', 'read', 'parse'])(
    'retains %s errors during backoff, cleans scratch and recovers',
    async (failure) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
      let failing = true;
      const run = vi.fn<RunCommand>(async () => ({
        exitCode: failing && failure === 'command' ? 1 : 0,
        stdout: '',
        stderr: 'failed',
      }));
      const remove = vi.fn(async () => {});
      const devicectl = createDeviceCtl({
        invocation: { runExit: Effect.runPromiseExit },
        run,
        scratchDirectory: '/po/ios',
        readText: async () => {
          if (failing && failure === 'read') throw new Error('read failed');
          return failing && failure === 'parse' ? 'invalid json' : LISTING;
        },
        remove,
      });
      await expect(devicectl.listDevices()).rejects.toThrow();
      failing = false;
      clock.mockReturnValue(9999);
      await expect(devicectl.listDevices()).rejects.toThrow();
      expect(run).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(10000);
      expect(await devicectl.listDevices()).toHaveLength(2);
      expect(remove).toHaveBeenCalledTimes(2);
    },
  );

  it('lists devices through a scratch JSON file it reads and removes', async () => {
    const { devicectl, calls, removed } = setup();
    const devices = await devicectl.listDevices();
    expect(devices.map((device) => device.udid)).toEqual(['00008110-000A', '00008110-000B']);
    const argv = calls[0]?.argv ?? [];
    expect(argv.slice(0, 5)).toEqual(['xcrun', 'devicectl', 'list', 'devices', '--json-output']);
    expect(argv[5]).toMatch(/^\/po\/ios\/devicectl-.+\.json$/u);
    expect(removed).toEqual([argv[5]]);
  });

  it('addresses install and uninstall at one device', async () => {
    const { devicectl, calls } = setup();
    await devicectl.install('D1', '/builds/App.app');
    await devicectl.uninstall('D1', 'com.a');
    expect(calls.map((call) => call.argv)).toEqual([
      ['xcrun', 'devicectl', 'device', 'install', 'app', '--device', 'D1', '/builds/App.app'],
      ['xcrun', 'devicectl', 'device', 'uninstall', 'app', '--device', 'D1', 'com.a'],
    ]);
    expect(calls[0]?.timeoutMs).toBeGreaterThan(0);
  });

  it('launches with the console attached and keeps its lines until forgotten', async () => {
    const { devicectl, calls } = setup();
    await devicectl.launch('D1', 'com.a', ['-flag', '1']);
    expect(calls[0]?.argv).toEqual([
      'env',
      'NSUnbufferedIO=YES',
      'xcrun',
      'devicectl',
      'device',
      'process',
      'launch',
      '--console',
      '--terminate-existing',
      '--device',
      'D1',
      'com.a',
      '--',
      '-flag',
      '1',
    ]);
    // The launch and waiting lines are devicectl's; the partial line has no newline yet.
    expect(devicectl.consoleLines('D1').map((entry) => entry.line)).toEqual(['app err']);
    expect(calls[0]?.signal?.aborted).toBe(false);
    await devicectl.launch('D1', 'com.a', []);
    expect(calls[0]?.signal?.aborted).toBe(true);
    await devicectl.forgetConsole('D1');
    expect(calls[1]?.signal?.aborted).toBe(true);
    expect(devicectl.consoleLines('D1')).toEqual([]);
  });

  it('fails a launch that exits before running, keeping what it printed', async () => {
    const { devicectl } = setup(0, '', 1);
    await expect(devicectl.launch('D1', 'com.a', [])).rejects.toThrow(/exit 1\): ERROR: not installed$/u);
    expect(devicectl.consoleLines('D1').map((entry) => entry.line)).toEqual(['app err']);
    await devicectl.dispose();
    expect(devicectl.consoleLines('D1')).toEqual([]);
  });

  it('stops waiting for a launch when the caller cancels', async () => {
    const { devicectl, calls } = setup(0, '');
    const controller = new AbortController();
    const launching = devicectl.launch('D1', 'com.a', [], controller.signal);
    controller.abort(new Error('cancelled'));
    await expect(launching).rejects.toThrow(/cancelled/u);
    expect(calls[0]?.signal?.aborted).toBe(true);
  });

  it('bounds idle-tunnel reachability and forwards cancellation', async () => {
    const { devicectl, calls } = setup();
    const signal = new AbortController().signal;
    await devicectl.ensureReachable('D1', signal);
    expect(calls[0]).toMatchObject({
      argv: ['xcrun', 'devicectl', 'device', 'info', 'details', '--device', 'D1', '--timeout', '20'],
      signal,
      timeoutMs: 25_000,
    });
    await expect(setup(1).devicectl.ensureReachable('D1')).rejects.toThrow(/device locked/u);
  });

  it('reports a failed command with its first stderr line, and still removes the scratch file', async () => {
    const { devicectl, removed } = setup(1);
    await expect(devicectl.install('D1', '/builds/App.app')).rejects.toThrow(/exit 1\): ERROR: device locked$/u);
    await expect(devicectl.listDevices()).rejects.toMatchObject({ code: 'IOS_COMMAND_FAILED' });
    expect(removed).toHaveLength(1);
  });
});
