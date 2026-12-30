import type { IosInvocation } from '../iosInvocation';
import type { RunCommand } from '../simctl/type';
import type { LineProcess, SimHelper } from '../simHelper/type';

export interface DeviceRunnerOptions {
  readonly invocation: IosInvocation;
  readonly run: RunCommand;
  readonly files: {
    createDir(directory: string): Promise<void>;
    list(directory: string): Promise<readonly string[]>;
  };
  /** Installed native/device-runner directory, beside native/sim-helper. */
  readonly sourceDirectory: string;
  readonly cacheRoot: string;
  /** Explicit signing consent. No runner is built or installed without this setting. */
  readonly developmentTeam?: string;
  readonly developerDir: () => Promise<string>;
  readonly connect: (options: { host: string; port: number; signal?: AbortSignal }) => Promise<LineProcess>;
  readonly uninstall: (udid: string, bundleId: string) => Promise<void>;
  /** Read bounded xcresult Staging diagnostics, including StandardOutputAndStandardError.txt.
   * Return empty text while diagnostics do not yet exist. xcodebuild may never relay these lines to stdout.
   */
  readonly readStatus: (resultBundlePath: string) => Promise<string>;
  readonly startupTimeoutMs?: number;
  readonly pollMs?: number;
}

export interface DeviceRunner {
  get(udid: string, signal?: AbortSignal): Promise<SimHelper>;
  trackLaunched(udid: string, bundleId: string): void;
  /** Stops xcodebuild, closes the socket, uninstalls the runner and drops observed app identities. */
  forget(udid: string): Promise<void>;
  dispose(): Promise<void>;
}
