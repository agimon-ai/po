import { BACKGROUND_CONTEXT, withAbortSignal, type Shell } from '@agimon-ai/po-core/platform';
import { Cause, Cache, Effect } from 'effect';

import { BOOT_TIMEOUT_MS, IOS_TOOL_PATH, MAX_COMMAND_OUTPUT_CHARS, SIMCTL_TIMEOUT_MS } from '../../constants/ios';
import { IosError } from '../../dataTypes/iosErrors';
import { invokeIos, type IosInvocation } from '../iosInvocation';
import type { CommandResult, DeviceSpec, RunCommand, SimDevice, SimDeviceType, SimRuntime, Simctl } from './type';

/**
 * The fixed environment simctl runs with: the admitted HOME and DEVELOPER_DIR, a fixed PATH, and nothing else
 * from the server, so one session's variables never reach the shared device set.
 */
export function simctlEnvironment(environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return {
    PATH: IOS_TOOL_PATH,
    ...(environment.HOME ? { HOME: environment.HOME } : {}),
    ...(environment.DEVELOPER_DIR ? { DEVELOPER_DIR: environment.DEVELOPER_DIR } : {}),
  };
}

/** Commands that start Xcode tools; each one asks for an administrator while Xcode's first-launch setup is missing. */
const usesXcode = (argv: readonly string[]) => argv.some((arg) => arg === 'xcrun' || arg === 'xcodebuild');

/**
 * `RunCommand` over the injected `po/shell`, with a timeout and an output cap. Xcode tools run only once
 * `xcodebuild -checkFirstLaunchStatus` passes, so Po never triggers the system "install Apple software" prompt.
 */
export function createShellRunner(
  invocation: IosInvocation,
  shell: Shell,
  environment: Readonly<Record<string, string | undefined>>,
): RunCommand {
  const env = simctlEnvironment(environment);
  const exec: RunCommand = async (argv, options = {}) => {
    const output = { stdout: '', stderr: '' };
    const timeout = AbortSignal.timeout(options.timeoutMs ?? SIMCTL_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const result = await shell.exec(
      argv,
      {
        env,
        inheritEnv: false,
        onOutput: (text, _context, { stream }) => {
          if (output[stream].length < MAX_COMMAND_OUTPUT_CHARS) output[stream] += text;
          options.onOutput?.(text, stream);
        },
      },
      withAbortSignal(signal, BACKGROUND_CONTEXT),
    );
    signal.throwIfAborted();
    if (!result.ok)
      throw new IosError({ code: 'IOS_COMMAND_FAILED', reason: `${argv[0]} could not run: ${result.error.message}` });
    return { exitCode: result.value.exitCode, stdout: output.stdout, stderr: output.stderr };
  };
  const requireXcodeSetup = verifiedOnce(invocation, async (signal) => {
    const status = await exec(['xcodebuild', '-checkFirstLaunchStatus'], { signal });
    if (status.exitCode === 0) return;
    throw new IosError({
      code: 'IOS_NO_XCODE',
      reason:
        'Xcode has not finished its first-launch setup. Ask an administrator to run `sudo xcodebuild -runFirstLaunch`.',
    });
  });
  return async (argv, options) => {
    if (usesXcode(argv)) await requireXcodeSetup();
    return exec(argv, options);
  };
}

// Share concurrent probes but only remember success, so setup can be fixed without restarting Po.
function verifiedOnce(invocation: IosInvocation, check: (signal: AbortSignal) => Promise<void>) {
  let verified = false;
  const cache = Effect.runSync(
    Cache.make({
      capacity: 1,
      timeToLive: 0,
      lookup: () => Effect.tryPromise({ try: check, catch: (cause) => new Cause.UnknownError(cause) }),
    }),
  );
  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (verified) return;
    await invokeIos(invocation, Cache.get(cache, 0), signal);
    verified = true;
  };
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '') ?? ''
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function parseJson(output: string, what: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(output));
  } catch {
    throw new IosError({ code: 'IOS_COMMAND_FAILED', reason: `simctl returned unreadable ${what} JSON.` });
  }
}

export function parseDevices(output: string): SimDevice[] {
  const byRuntime = asRecord(parseJson(output, 'device').devices);
  return Object.entries(byRuntime).flatMap(([runtime, list]) =>
    (Array.isArray(list) ? list : []).map((entry) => {
      const device = asRecord(entry);
      return {
        udid: text(device.udid),
        name: text(device.name),
        state: text(device.state),
        deviceTypeIdentifier: text(device.deviceTypeIdentifier),
        runtime,
        isAvailable: device.isAvailable !== false,
      };
    }),
  );
}

function parseDeviceType(entry: unknown): SimDeviceType {
  const type = asRecord(entry);
  return { identifier: text(type.identifier), name: text(type.name), productFamily: text(type.productFamily) };
}

export function parseRuntimes(output: string): SimRuntime[] {
  const list = parseJson(output, 'runtime').runtimes;
  return (Array.isArray(list) ? list : []).map((entry) => {
    const runtime = asRecord(entry);
    const types = runtime.supportedDeviceTypes;
    return {
      identifier: text(runtime.identifier),
      name: text(runtime.name),
      version: text(runtime.version),
      platform: text(runtime.platform),
      isAvailable: runtime.isAvailable !== false,
      supportedDeviceTypes: (Array.isArray(types) ? types : []).map(parseDeviceType),
    };
  });
}

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The runtime and device type new pool devices use. `runtime` may be `latest`, an identifier, a version or a
 * name; `deviceType` an identifier or a name. Unset means the newest available iOS runtime and its first listed iPhone.
 */
export function resolveDeviceSpec(
  runtimes: readonly SimRuntime[],
  wanted: { readonly runtime?: string; readonly deviceType?: string },
): DeviceSpec {
  const ios = runtimes
    .filter((runtime) => runtime.isAvailable && (runtime.platform === 'iOS' || runtime.name.startsWith('iOS')))
    .sort((left, right) => compareVersions(right.version, left.version));
  const query = wanted.runtime === undefined || wanted.runtime === 'latest' ? undefined : wanted.runtime;
  const runtime =
    query === undefined
      ? ios[0]
      : ios.find((candidate) => [candidate.identifier, candidate.version, candidate.name].includes(query));
  if (runtime === undefined) {
    const available = ios.map((candidate) => candidate.name).join(', ') || 'none';
    throw new IosError({
      code: 'IOS_NO_RUNTIME',
      reason: `No available iOS simulator runtime matches "${query ?? 'latest'}" (available: ${available}). Install one in Xcode settings, Components.`,
    });
  }
  const types = runtime.supportedDeviceTypes;
  const deviceType =
    wanted.deviceType === undefined
      ? types.find((type) => type.productFamily === 'iPhone')
      : types.find((type) => type.identifier === wanted.deviceType || type.name === wanted.deviceType);
  if (deviceType === undefined) {
    throw new IosError({
      code: 'IOS_NO_RUNTIME',
      reason: `${runtime.name} supports no device type matching "${wanted.deviceType ?? 'iPhone'}".`,
    });
  }
  return { runtime: runtime.identifier, deviceType: deviceType.identifier };
}

/** simctl over `run`, always on Po's own device set. */
export function createSimctl(invocation: IosInvocation, run: RunCommand, deviceSet: string): Simctl {
  const simctl = (args: readonly string[], options?: Parameters<RunCommand>[1]) =>
    run(['xcrun', 'simctl', '--set', deviceSet, ...args], options);
  const check = (result: CommandResult, action: string): CommandResult => {
    if (result.exitCode !== 0) {
      throw new IosError({
        code: 'IOS_COMMAND_FAILED',
        reason: `simctl ${action} failed (exit ${String(result.exitCode)}): ${firstLine(result.stderr) || firstLine(result.stdout)}`,
      });
    }
    return result;
  };
  const step = async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) =>
    check(await simctl(args, { ...(signal ? { signal } : {}), ...(timeoutMs ? { timeoutMs } : {}) }), args[0] ?? '');
  const checkXcode = verifiedOnce(invocation, async (signal) => {
    let result: CommandResult;
    try {
      result = await run(['xcrun', '--find', 'simctl'], { signal });
    } catch (error) {
      throw new IosError({
        code: 'IOS_NO_XCODE',
        reason: `xcrun is not available: ${error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error'}`,
      });
    }
    if (result.exitCode !== 0) {
      throw new IosError({
        code: 'IOS_NO_XCODE',
        reason: `simctl is not available (${firstLine(result.stderr) || 'no Xcode selected'}). Install Xcode and run xcode-select.`,
      });
    }
  });
  return {
    deviceSet,
    checkXcode,
    async listDevices(signal) {
      return parseDevices((await step(['list', 'devices', '-j'], signal)).stdout);
    },
    async listRuntimes(signal) {
      return parseRuntimes((await step(['list', 'runtimes', '-j'], signal)).stdout);
    },
    async create(name, spec, signal) {
      const udid = firstLine((await step(['create', name, spec.deviceType, spec.runtime], signal)).stdout);
      if (!/^[0-9A-F-]{36}$/iu.test(udid))
        throw new IosError({ code: 'IOS_COMMAND_FAILED', reason: `simctl create printed "${udid}".` });
      return udid;
    },
    async boot(udid, signal) {
      await step(['bootstatus', udid, '-b'], signal, BOOT_TIMEOUT_MS);
    },
    async shutdown(udid, signal) {
      const result = await simctl(['shutdown', udid], signal ? { signal } : {});
      // Shutting down a device that is already shut down is success.
      if (result.exitCode !== 0 && !/current state: Shutdown/iu.test(result.stderr)) check(result, 'shutdown');
    },
    async shutdownAll(signal) {
      await step(['shutdown', 'all'], signal);
    },
    async erase(udid, signal) {
      await step(['erase', udid], signal);
    },
    async remove(udid, signal) {
      await step(['delete', udid], signal);
    },
    async install(udid, appPath, signal) {
      await step(['install', udid, appPath], signal, BOOT_TIMEOUT_MS);
    },
    async uninstall(udid, bundleId, signal) {
      await step(['uninstall', udid, bundleId], signal);
    },
    async launch(udid, bundleId, args, signal) {
      const output = (await step(['launch', udid, bundleId, ...args], signal)).stdout;
      const pid = /:\s*(\d+)\s*$/u.exec(firstLine(output))?.[1];
      return pid === undefined ? undefined : Number(pid);
    },
    async terminate(udid, bundleId, signal) {
      return (await simctl(['terminate', udid, bundleId], signal ? { signal } : {})).exitCode === 0;
    },
    async openUrl(udid, url, signal) {
      await step(['openurl', udid, url], signal);
    },
    async resetPrivacy(udid, signal) {
      await step(['privacy', udid, 'reset', 'all'], signal);
    },
    async screenshot(udid, filePath, maxPixels, signal) {
      await step(['io', udid, 'screenshot', '--type=png', filePath], signal);
      const scaled = await run(['sips', '-Z', String(maxPixels), filePath], signal ? { signal } : {});
      if (scaled.exitCode !== 0)
        throw new IosError({ code: 'IOS_COMMAND_FAILED', reason: `sips failed: ${firstLine(scaled.stderr)}` });
    },
    async logs(udid, query, signal) {
      const args = ['spawn', udid, 'log', 'show', '--last', `${String(query.lastSeconds)}s`, '--style', 'compact'];
      return (await step(query.predicate ? [...args, '--predicate', query.predicate] : args, signal)).stdout;
    },
    async bundleIdOf(appPath, signal) {
      const result = await run(
        ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${appPath}/Info.plist`],
        signal ? { signal } : {},
      );
      const bundleId = firstLine(result.stdout);
      if (result.exitCode !== 0 || bundleId === '') {
        throw new IosError({
          code: 'IOS_INVALID_ARGUMENT',
          reason: `${appPath} has no CFBundleIdentifier in Info.plist.`,
        });
      }
      return bundleId;
    },
  };
}
