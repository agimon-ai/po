import { Cause, Deferred, Effect } from 'effect';

import { BOOT_TIMEOUT_MS, CONSOLE_MAX_LINES, CONSOLE_MAX_MS, SIMCTL_TIMEOUT_MS } from '../../constants/ios';
import { IosError } from '../../dataTypes/iosErrors';
import { invokeIos } from '../iosInvocation';
import type { CommandResult } from '../simctl/type';
import type { ConsoleLine, DeviceCtl, DeviceCtlOptions, PhysicalDevice } from './type';

const CONNECTION_TIMEOUT_MS = 20_000;
const LIST_CACHE_MS = 2_000;
const LIST_BACKOFF_MS = 10_000;
// ponytail: devicectl's English status line is the only launch signal before exit; JSON output arrives at exit.
const LAUNCHED = /^Launched application with /u;
const WAITING = /^Waiting for the application to terminate/u;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Reads physical devices from Xcode 27.1 output, with legacy-field fallback for older Xcode versions. */
export function parsePhysicalDevices(output: string): PhysicalDevice[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new IosError({
      code: 'IOS_COMMAND_FAILED',
      reason: 'devicectl returned unreadable device JSON.',
    });
  }
  const devices = record(record(parsed).result).devices;
  return (Array.isArray(devices) ? devices : []).flatMap((entry) => {
    const device = record(entry);
    const properties = record(device.properties);
    const hardware = record(properties.hardware);
    const state = record(properties.state);
    const software = record(properties.software);
    const connection = record(properties.connection);
    const legacyHardware = record(device.hardwareProperties);
    const legacyProperties = record(device.deviceProperties);
    const legacyConnection = record(device.connectionProperties);
    const realities = [hardware.reality, legacyHardware.reality].filter((value) => value !== undefined);
    // Some phones (seen on iOS 26.5 over USB) report no reality at all; only real hardware carries an ECID.
    const ecid = hardware.ecid ?? legacyHardware.ecid;
    if (
      (realities.length === 0 && typeof ecid !== 'number') ||
      realities.some((value) => value !== 'physical') ||
      state.visibilityClass === 'simulators' ||
      device.visibilityClass === 'simulators'
    ) {
      return [];
    }
    const udid = text(hardware.udid ?? legacyHardware.udid);
    if (udid === '') return [];
    return [
      {
        udid,
        identifier: text(device.identifier),
        name: text(state.name ?? legacyProperties.name),
        model: text(
          hardware.marketingName ?? legacyHardware.marketingName ?? hardware.productType ?? legacyHardware.productType,
        ),
        osVersion: text(record(software.osVersionNumber).stringValue ?? legacyProperties.osVersionNumber),
        platform: text(hardware.platform ?? legacyHardware.platform),
        paired: (connection.pairingState ?? legacyConnection.pairingState) === 'paired',
        connected: (connection.state ?? legacyConnection.tunnelState) === 'connected',
      },
    ];
  });
}

const firstLine = (output: string) =>
  output
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '') ?? '';

export function createDeviceCtl(options: DeviceCtlOptions): DeviceCtl {
  const { run } = options;
  // Lines outlive the console that wrote them, so a crash stays readable until the next launch or release.
  const consoles = new Map<string, ConsoleLine[]>();
  const attached = new Map<string, { stop: AbortController; exited: Promise<CommandResult | undefined> }>();
  const step = async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number): Promise<CommandResult> => {
    const result = await run(['xcrun', 'devicectl', ...args], {
      ...(signal ? { signal } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    if (result.exitCode !== 0) throw failed(args, result);
    return result;
  };
  const stopConsole = async (identifier: string) => {
    const live = attached.get(identifier);
    if (live === undefined) return false;
    attached.delete(identifier);
    live.stop.abort();
    await live.exited;
    return true;
  };
  const forgetConsole = async (identifier: string) => {
    await stopConsole(identifier);
    consoles.delete(identifier);
  };
  let listing: Promise<PhysicalDevice[]> | undefined;
  let expiresAt = 0;
  let listingActive = false;
  // Discovery belongs to the elected host, not its first reader. Drain the native command before removing its file.
  const readDevices = Effect.gen(function* () {
    const file = yield* Effect.acquireRelease(
      Effect.sync(() => options.scratchDirectory + '/devicectl-' + crypto.randomUUID() + '.json'),
      (path) => Effect.promise(() => options.remove(path)),
    );
    yield* Effect.uninterruptible(
      Effect.tryPromise({
        try: () => step(['list', 'devices', '--json-output', file]),
        catch: (cause) => new Cause.UnknownError(cause),
      }),
    );
    const text = yield* Effect.uninterruptible(
      Effect.tryPromise({
        try: () => options.readText(file),
        catch: (cause) => new Cause.UnknownError(cause),
      }),
    );
    return yield* Effect.try({
      try: () => parsePhysicalDevices(text),
      catch: (cause) => new Cause.UnknownError(cause),
    });
  }).pipe(
    Effect.scoped,
    Effect.onExit((exit) =>
      Effect.sync(() => {
        expiresAt = Date.now() + (exit._tag === 'Success' && exit.value.length ? LIST_CACHE_MS : LIST_BACKOFF_MS);
      }),
    ),
  );
  return {
    async listDevices(signal) {
      signal?.throwIfAborted();
      if (listing === undefined || (!listingActive && Date.now() >= expiresAt)) {
        listingActive = true;
        listing = invokeIos(options.invocation, readDevices).finally(() => {
          listingActive = false;
        });
      }
      const current = listing;
      const devices = signal
        ? await invokeIos(
            options.invocation,
            Effect.tryPromise({
              try: () => current,
              catch: (cause) => new Cause.UnknownError(cause),
            }),
            signal,
          )
        : await current;
      return devices.map((device) => ({ ...device }));
    },
    async ensureReachable(identifier, signal) {
      await step(
        ['device', 'info', 'details', '--device', identifier, '--timeout', String(CONNECTION_TIMEOUT_MS / 1000)],
        signal,
        CONNECTION_TIMEOUT_MS + 5000,
      );
    },
    async install(identifier, appPath, signal) {
      await step(['device', 'install', 'app', '--device', identifier, appPath], signal, BOOT_TIMEOUT_MS);
    },
    async uninstall(identifier, bundleId, signal) {
      await step(['device', 'uninstall', 'app', '--device', identifier, bundleId], signal);
    },
    async screenshot(identifier, filePath, maxPixels, signal) {
      await step(['device', 'capture', 'screenshot', '--device', identifier, '--destination', filePath], signal);
      const scaled = await run(['sips', '-Z', String(maxPixels), filePath], signal ? { signal } : {});
      if (scaled.exitCode !== 0)
        throw new IosError({
          code: 'IOS_COMMAND_FAILED',
          reason: `sips failed: ${firstLine(scaled.stderr)}`,
        });
    },
    async launch(identifier, bundleId, args, signal) {
      await forgetConsole(identifier);
      const launchArgs = [
        'device',
        'process',
        'launch',
        '--console',
        '--terminate-existing',
        '--device',
        identifier,
        bundleId,
      ];
      const lines: ConsoleLine[] = [];
      consoles.set(identifier, lines);
      const stop = new AbortController();
      const pending = { stdout: '', stderr: '' };
      let launched = false;
      const running = Deferred.makeUnsafe<'running'>();
      const keep = (line: string, stream: 'stdout' | 'stderr') => {
        if (!launched && stream === 'stdout' && LAUNCHED.test(line)) {
          launched = true;
          Deferred.doneUnsafe(running, Effect.succeed('running'));
          return;
        }
        if (WAITING.test(line)) return;
        if (lines.length >= CONSOLE_MAX_LINES) lines.shift();
        lines.push({ at: Date.now(), line });
      };
      // Foundation can buffer the launch-status line while app output already streams, preventing launch readiness.
      const exited = run(['env', 'NSUnbufferedIO=YES', 'xcrun', 'devicectl', ...launchArgs, '--', ...args], {
        signal: stop.signal,
        timeoutMs: CONSOLE_MAX_MS,
        onOutput: (text, stream) => {
          const parts = (pending[stream] + text).split('\n');
          pending[stream] = parts.pop() ?? '';
          for (const part of parts) {
            // The bridged app streams end lines with CRLF.
            const line = part.replace(/\r$/u, '');
            if (line.trim() !== '') keep(line, stream);
          }
        },
      })
        // A console that could not spawn or was stopped resolves undefined; launch reports it as "could not run".
        .catch(async () => {
          if (!stop.signal.aborted) {
            const message = launched ? 'devicectl console ended unexpectedly.' : 'devicectl failed to launch the app.';
            await options.invocation.runExit(Effect.logWarning(message));
          }
          return undefined;
        })
        .finally(() => {
          if (attached.get(identifier)?.stop === stop) attached.delete(identifier);
        });
      attached.set(identifier, { stop, exited });
      // Only this wait honours the caller's signal; once running, the console outlives the call.
      const outcome = await invokeIos(
        options.invocation,
        Effect.raceFirst(
          Deferred.await(running),
          Effect.promise(() => exited),
        ).pipe(
          Effect.timeoutOrElse({
            duration: SIMCTL_TIMEOUT_MS,
            orElse: () => Effect.succeed('timeout' as const),
          }),
        ),
        signal,
      ).catch(async (error: unknown) => {
        await stopConsole(identifier);
        throw error;
      });
      if (outcome === 'running') return;
      await stopConsole(identifier);
      if (outcome === 'timeout')
        throw new IosError({
          code: 'IOS_COMMAND_FAILED',
          reason: 'devicectl did not report the app as launched.',
        });
      if (outcome === undefined)
        throw new IosError({
          code: 'IOS_COMMAND_FAILED',
          reason: 'devicectl process launch could not run.',
        });
      throw failed(launchArgs, outcome);
    },
    consoleLines(identifier) {
      return [...(consoles.get(identifier) ?? [])];
    },
    forgetConsole,
    async dispose() {
      await Promise.all([...attached.keys()].map(stopConsole));
      if (listingActive) await listing?.catch(() => undefined);
      consoles.clear();
    },
  };
}

function failed(args: readonly string[], result: CommandResult) {
  return new IosError({
    code: 'IOS_COMMAND_FAILED',
    reason: `devicectl ${args.slice(0, 3).join(' ')} failed (exit ${String(result.exitCode)}): ${firstLine(result.stderr) || firstLine(result.stdout)}`,
  });
}
