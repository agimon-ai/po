export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Sees output as it arrives, beside the capped totals in the result. */
  readonly onOutput?: (text: string, stream: 'stdout' | 'stderr') => void;
}

/** Runs one argv command with the pool's fixed environment. Never goes through a shell string. */
export type RunCommand = (argv: readonly string[], options?: CommandOptions) => Promise<CommandResult>;

export interface SimDevice {
  readonly udid: string;
  readonly name: string;
  /** As simctl reports it: `Shutdown`, `Booted`, `Booting`, `Shutting Down`, `Creating`. */
  readonly state: string;
  readonly deviceTypeIdentifier: string;
  readonly runtime: string;
  readonly isAvailable: boolean;
}

export interface SimDeviceType {
  readonly identifier: string;
  readonly name: string;
  readonly productFamily: string;
}

export interface SimRuntime {
  readonly identifier: string;
  readonly name: string;
  readonly version: string;
  readonly platform: string;
  readonly isAvailable: boolean;
  readonly supportedDeviceTypes: readonly SimDeviceType[];
}

export interface DeviceSpec {
  readonly deviceType: string;
  readonly runtime: string;
}

export interface LogQuery {
  readonly lastSeconds: number;
  readonly predicate?: string;
}

/** `xcrun simctl --set <device set>` and the few host tools around it. Every call names its device by UDID. */
export interface Simctl {
  readonly deviceSet: string;
  /** Throws `IOS_NO_XCODE` when `xcrun simctl` cannot run. */
  checkXcode(signal?: AbortSignal): Promise<void>;
  listDevices(signal?: AbortSignal): Promise<SimDevice[]>;
  listRuntimes(signal?: AbortSignal): Promise<SimRuntime[]>;
  create(name: string, spec: DeviceSpec, signal?: AbortSignal): Promise<string>;
  /** Boots when needed and waits until the device finished booting. */
  boot(udid: string, signal?: AbortSignal): Promise<void>;
  shutdown(udid: string, signal?: AbortSignal): Promise<void>;
  shutdownAll(signal?: AbortSignal): Promise<void>;
  erase(udid: string, signal?: AbortSignal): Promise<void>;
  remove(udid: string, signal?: AbortSignal): Promise<void>;
  install(udid: string, appPath: string, signal?: AbortSignal): Promise<void>;
  uninstall(udid: string, bundleId: string, signal?: AbortSignal): Promise<void>;
  launch(udid: string, bundleId: string, args: readonly string[], signal?: AbortSignal): Promise<number | undefined>;
  /** Resolves `false` when the app was not running. */
  terminate(udid: string, bundleId: string, signal?: AbortSignal): Promise<boolean>;
  openUrl(udid: string, url: string, signal?: AbortSignal): Promise<void>;
  resetPrivacy(udid: string, signal?: AbortSignal): Promise<void>;
  /** Writes a PNG, scaled so its longest side is at most `maxPixels`. */
  screenshot(udid: string, filePath: string, maxPixels: number, signal?: AbortSignal): Promise<void>;
  logs(udid: string, query: LogQuery, signal?: AbortSignal): Promise<string>;
  bundleIdOf(appPath: string, signal?: AbortSignal): Promise<string>;
}
