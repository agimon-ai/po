import type { Shell } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { isIosError } from '../../../src/dataTypes/iosErrors';
import {
  createShellRunner,
  createSimctl,
  parseDevices,
  parseRuntimes,
  resolveDeviceSpec,
  simctlEnvironment,
} from '../../../src/services/simctl';
import type { CommandResult, RunCommand } from '../../../src/services/simctl/type';
import { createProcessProbe } from '../../../src/services/simulatorHost';
import { RUNTIMES } from '../../fixtures/fakeSimctl';

const SET = '/home/.po/ios/devices';
const UDID = '11111111-2222-3333-4444-555555555555';

/** Hand-written to match `xcrun simctl list -j`; replace with captured output once a Mac run records it. */
const DEVICES_JSON = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
      { udid: UDID, name: 'po-pool-1', state: 'Booted', isAvailable: true, deviceTypeIdentifier: 'iphone-16' },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [{ udid: 'x', name: 'old', state: 'Shutdown', isAvailable: false }],
  },
});
const RUNTIMES_JSON = JSON.stringify({
  runtimes: [
    {
      identifier: 'r17',
      name: 'iOS 17.5',
      version: '17.5',
      platform: 'iOS',
      isAvailable: true,
      supportedDeviceTypes: [],
    },
    {
      identifier: 'r18',
      name: 'iOS 18.0',
      version: '18.0',
      platform: 'iOS',
      isAvailable: true,
      supportedDeviceTypes: [{ identifier: 'iphone-16', name: 'iPhone 16', productFamily: 'iPhone' }],
    },
    { identifier: 'w', name: 'watchOS 11.0', version: '11.0', platform: 'watchOS', isAvailable: true },
  ],
});

function fakeRun(results: Record<string, Partial<CommandResult>> = {}) {
  const calls: string[][] = [];
  const run: RunCommand = vi.fn(async (argv) => {
    calls.push([...argv]);
    const key = Object.keys(results).find((prefix) => argv.join(' ').includes(prefix));
    return { exitCode: 0, stdout: '', stderr: '', ...(key ? results[key] : {}) };
  });
  return { run, calls };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('simctl output parsing', () => {
  it('reads devices and runtimes', () => {
    expect(parseDevices(DEVICES_JSON)).toEqual([
      {
        udid: UDID,
        name: 'po-pool-1',
        state: 'Booted',
        deviceTypeIdentifier: 'iphone-16',
        runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
        isAvailable: true,
      },
      expect.objectContaining({ udid: 'x', isAvailable: false, deviceTypeIdentifier: '' }),
    ]);
    expect(parseRuntimes(RUNTIMES_JSON).map((runtime) => runtime.identifier)).toEqual(['r17', 'r18', 'w']);
    expect(() => parseDevices('not json')).toThrow(/unreadable device JSON/u);
  });

  it('picks the newest iOS runtime and its first listed iPhone, or what the config names', () => {
    const runtimes = parseRuntimes(RUNTIMES_JSON);
    expect(resolveDeviceSpec(runtimes, {})).toEqual({ runtime: 'r18', deviceType: 'iphone-16' });
    expect(resolveDeviceSpec(RUNTIMES, {})).toEqual({
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
      deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
    });
    expect(resolveDeviceSpec(RUNTIMES, { runtime: '18.0', deviceType: 'iPhone 15' })).toEqual({
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
      deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15',
    });
    expect(() => resolveDeviceSpec(runtimes, { runtime: '99.0' })).toThrow(
      /IOS_NO_RUNTIME.*available: iOS 18.0, iOS 17.5/u,
    );
    expect(() => resolveDeviceSpec(runtimes, { runtime: 'r17' })).toThrow(/supports no device type/u);
  });
});

describe('captured runtime device ordering', () => {
  it('selects the first supported iPhone, not the last older model', () => {
    // Projection of Xcode 27.1 / iOS 26.5, retaining real relative order and both ends of the iPhone list.
    const runtimes = parseRuntimes(
      JSON.stringify({
        runtimes: [
          {
            identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
            name: 'iOS 26.5',
            version: '26.5',
            platform: 'iOS',
            isAvailable: true,
            supportedDeviceTypes: [
              {
                identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
                name: 'iPhone 17 Pro',
                productFamily: 'iPhone',
              },
              {
                identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
                name: 'iPhone 17',
                productFamily: 'iPhone',
              },
              {
                identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-11',
                name: 'iPhone 11',
                productFamily: 'iPhone',
              },
              {
                identifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-16GB',
                name: 'iPad Pro 13-inch (M5) (16GB)',
                productFamily: 'iPad',
              },
            ],
          },
        ],
      }),
    );
    expect(resolveDeviceSpec(runtimes, {})).toEqual({
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
      deviceType: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro',
    });
    expect(resolveDeviceSpec(runtimes, { deviceType: 'iPhone 11' }).deviceType).toBe(
      'com.apple.CoreSimulator.SimDeviceType.iPhone-11',
    );
  });
});

describe('simctl commands', () => {
  it('always targets the Po device set by UDID', async () => {
    const { run, calls } = fakeRun({
      'list devices': { stdout: DEVICES_JSON },
      'list runtimes': { stdout: RUNTIMES_JSON },
      create: { stdout: `${UDID}\n` },
      launch: { stdout: 'com.example.app: 4242\n' },
      plutil: { stdout: 'com.example.app\n' },
      'log show': { stdout: 'a\nb\n' },
    });
    const simctl = createSimctl({ runExit: Effect.runPromiseExit }, run, SET);
    await simctl.listDevices();
    await simctl.listRuntimes();
    expect(await simctl.create('po-pool-1', { deviceType: 'iphone-16', runtime: 'r18' })).toBe(UDID);
    await simctl.boot(UDID);
    await simctl.shutdown(UDID);
    await simctl.shutdownAll();
    await simctl.erase(UDID);
    await simctl.remove(UDID);
    await simctl.install(UDID, '/b/App.app');
    await simctl.uninstall(UDID, 'com.example.app');
    expect(await simctl.launch(UDID, 'com.example.app', ['-flag'])).toBe(4242);
    expect(await simctl.terminate(UDID, 'com.example.app')).toBe(true);
    await simctl.openUrl(UDID, 'myapp://home');
    await simctl.resetPrivacy(UDID);
    await simctl.screenshot(UDID, '/a/shot.png', 1200);
    expect(await simctl.logs(UDID, { lastSeconds: 30, predicate: 'process == "App"' })).toBe('a\nb\n');
    expect(await simctl.bundleIdOf('/b/App.app')).toBe('com.example.app');
    const simctlCalls = calls.filter((argv) => argv[1] === 'simctl');
    for (const argv of simctlCalls) expect(argv.slice(0, 4)).toEqual(['xcrun', 'simctl', '--set', SET]);
    expect(simctlCalls.map((argv) => argv.slice(4).join(' '))).toEqual([
      'list devices -j',
      'list runtimes -j',
      'create po-pool-1 iphone-16 r18',
      `bootstatus ${UDID} -b`,
      `shutdown ${UDID}`,
      'shutdown all',
      `erase ${UDID}`,
      `delete ${UDID}`,
      `install ${UDID} /b/App.app`,
      `uninstall ${UDID} com.example.app`,
      `launch ${UDID} com.example.app -flag`,
      `terminate ${UDID} com.example.app`,
      `openurl ${UDID} myapp://home`,
      `privacy ${UDID} reset all`,
      `io ${UDID} screenshot --type=png /a/shot.png`,
      `spawn ${UDID} log show --last 30s --style compact --predicate process == "App"`,
    ]);
    expect(calls).toContainEqual(['sips', '-Z', '1200', '/a/shot.png']);
    expect(calls).toContainEqual([
      'plutil',
      '-extract',
      'CFBundleIdentifier',
      'raw',
      '-o',
      '-',
      '/b/App.app/Info.plist',
    ]);
  });

  it('reports failures with their first stderr line and tolerates benign ones', async () => {
    const { run } = fakeRun({
      erase: { exitCode: 149, stderr: '\nUnable to erase\nmore' },
      shutdown: { exitCode: 149, stderr: 'Unable to shutdown device in current state: Shutdown' },
      terminate: { exitCode: 3 },
      create: { stdout: 'nonsense' },
      plutil: { exitCode: 1 },
      sips: { exitCode: 1, stderr: 'bad png' },
    });
    const simctl = createSimctl({ runExit: Effect.runPromiseExit }, run, SET);
    expect(await rejection(simctl.erase(UDID))).toMatchObject({
      code: 'IOS_COMMAND_FAILED',
      message: expect.stringMatching(/erase failed \(exit 149\): Unable to erase$/u),
    });
    await expect(simctl.shutdown(UDID)).resolves.toBeUndefined();
    expect(await simctl.terminate(UDID, 'com.example.app')).toBe(false);
    expect(await rejection(simctl.create('n', { deviceType: 'd', runtime: 'r' }))).toMatchObject({
      code: 'IOS_COMMAND_FAILED',
    });
    expect(isIosError(await rejection(simctl.bundleIdOf('/b/App.app')), 'IOS_INVALID_ARGUMENT')).toBe(true);
    expect(await rejection(simctl.screenshot(UDID, '/a.png', 10))).toMatchObject({
      message: expect.stringMatching(/sips failed: bad png/u),
    });
  });

  it('maps a missing Xcode to IOS_NO_XCODE', async () => {
    await expect(
      createSimctl({ runExit: Effect.runPromiseExit }, fakeRun().run, SET).checkXcode(),
    ).resolves.toBeUndefined();
    const missing = createSimctl(
      { runExit: Effect.runPromiseExit },
      fakeRun({ '--find': { exitCode: 72, stderr: 'xcrun: error: unable to find utility' } }).run,
      SET,
    );
    expect(isIosError(await rejection(missing.checkXcode()), 'IOS_NO_XCODE')).toBe(true);
    const absent = createSimctl(
      { runExit: Effect.runPromiseExit },
      vi.fn(async () => {
        throw new Error('ENOENT');
      }),
      SET,
    );
    expect(isIosError(await rejection(absent.checkXcode()), 'IOS_NO_XCODE')).toBe(true);
  });
});

it('shares concurrent simctl checks and remembers only a successful verification', async () => {
  const run = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  run.mockRejectedValueOnce(new Error('not installed'));
  const simctl = createSimctl({ runExit: Effect.runPromiseExit }, run, SET);
  await expect(simctl.checkXcode()).rejects.toThrow('not installed');
  await Promise.all([simctl.checkXcode(), simctl.checkXcode()]);
  await simctl.checkXcode();
  expect(run).toHaveBeenCalledTimes(2);
});

describe('shell runner', () => {
  it('runs argv with only the admitted HOME and DEVELOPER_DIR and a fixed PATH', async () => {
    expect(simctlEnvironment({ HOME: '/h', DEVELOPER_DIR: '/X.app', PATH: '/evil', SECRET: 's' })).toEqual({
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: '/h',
      DEVELOPER_DIR: '/X.app',
    });
    const exec = vi.fn(async (argv: readonly string[], options: { onOutput: (...args: unknown[]) => void }) => {
      if (argv[0] === 'xcodebuild') return { ok: true, value: { exitCode: 0 } };
      options.onOutput('out', undefined, { stream: 'stdout' });
      options.onOutput('err', undefined, { stream: 'stderr' });
      return { ok: true, value: { exitCode: 2 } };
    });
    const run = createShellRunner({ runExit: Effect.runPromiseExit }, { exec } as unknown as Shell, { HOME: '/h' });
    expect(await run(['xcrun', 'simctl'])).toEqual({ exitCode: 2, stdout: 'out', stderr: 'err' });
    expect(exec.mock.calls.map((call) => call[0])).toEqual([
      ['xcodebuild', '-checkFirstLaunchStatus'],
      ['xcrun', 'simctl'],
    ]);
    expect(exec.mock.calls[1]![1]).toMatchObject({
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/h' },
      inheritEnv: false,
    });
    await run(['xcrun', 'simctl']);
    expect(exec).toHaveBeenCalledTimes(3); // a passed setup check is not repeated
    const failing = createShellRunner(
      { runExit: Effect.runPromiseExit },
      { exec: async () => ({ ok: false, error: new Error('spawn ENOENT') }) } as unknown as Shell,
      {},
    );
    expect(isIosError(await rejection(failing(['xcrun'])), 'IOS_COMMAND_FAILED')).toBe(true);
  });

  it('never starts an Xcode tool while its first-launch setup is missing', async () => {
    let setupDone = false;
    const exec = vi.fn(async (argv: readonly string[]) => ({
      ok: true,
      value: { exitCode: argv[0] === 'xcodebuild' && !setupDone ? 69 : 0 },
    }));
    const run = createShellRunner({ runExit: Effect.runPromiseExit }, { exec } as unknown as Shell, {});
    expect(isIosError(await rejection(run(['xcrun', 'simctl', 'list'])), 'IOS_NO_XCODE')).toBe(true);
    expect(isIosError(await rejection(run(['env', 'A=1', 'xcrun', 'xcodebuild'])), 'IOS_NO_XCODE')).toBe(true);
    expect((await run(['ps', '-p', '1'])).exitCode).toBe(0);
    expect(exec.mock.calls.map((call) => call[0][0])).toEqual(['xcodebuild', 'xcodebuild', 'ps']);
    setupDone = true;
    expect((await run(['xcrun', 'simctl', 'list'])).exitCode).toBe(0);
  });
});

describe('process probe', () => {
  it('sees this process alive and reads its start time through ps', async () => {
    const { run, calls } = fakeRun({ ps: { stdout: 'Mon Oct 26 10:00:00 2026\n' } });
    const hostProcess = createNodePlatform().hostProcess;
    const probe = createProcessProbe(hostProcess, run);
    expect(probe.isAlive(process.pid)).toBe(true);
    expect(probe.isAlive(2 ** 22 + 12345)).toBe(false);
    expect(await probe.startedAt(42)).toBe('Mon Oct 26 10:00:00 2026');
    expect(calls).toContainEqual(['ps', '-o', 'lstart=', '-p', '42']);
    expect(await createProcessProbe(hostProcess, fakeRun({ ps: { exitCode: 1 } }).run).startedAt(42)).toBeUndefined();
  });
});

describe('line process', () => {
  it('splits stdout into lines, writes requests, and reports exit', async () => {
    const { spawnLineProcess, spawnRecorder } = await import('../../../src/services/simulatorHost');
    const spawnExtendedProcess = createNodePlatform().spawnExtendedProcess;
    expect(spawnExtendedProcess).toBeTypeOf('function');
    expect(() => spawnLineProcess('/bin/cat', {})).toThrow('Host process spawning service is unavailable.');
    expect(() => spawnRecorder(['/bin/cat'], {})).toThrow('Host process spawning service is unavailable.');
    // /bin/cat echoes each request line back, which is all a line protocol needs.
    const echo = spawnLineProcess('/bin/cat', { PATH: '/usr/bin:/bin' }, spawnExtendedProcess);
    const lines: string[] = [];
    echo.onLine((line) => lines.push(line));
    const exited = new Promise<number | null>((resolve) => echo.onExit(resolve));
    echo.write('{"id":1}');
    echo.write('{"id":2}');
    await vi.waitFor(() => expect(lines).toEqual(['{"id":1}', '{"id":2}']));
    await echo.kill();
    await exited;
    await echo.kill(); // repeated cleanup still observes the same exit
    echo.write('after exit is ignored');
    const missing = spawnLineProcess('/no/such/helper', {}, spawnExtendedProcess);
    await expect(new Promise((resolve) => missing.onExit(resolve))).resolves.toBeNull();
  });
});
