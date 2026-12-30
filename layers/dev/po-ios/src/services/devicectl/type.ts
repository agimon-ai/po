import type { IosInvocation } from '../iosInvocation';
import type { RunCommand } from '../simctl/type';

/** A physical device CoreDevice knows about. */
export interface PhysicalDevice {
  /** The hardware UDID, the lease key. */
  readonly udid: string;
  /** The CoreDevice identifier devicectl addresses the device by. */
  readonly identifier: string;
  readonly name: string;
  readonly model: string;
  readonly osVersion: string;
  readonly platform: string;
  readonly paired: boolean;
  /** Tunnel state at discovery time. An idle disconnected tunnel can reconnect on demand. */
  readonly connected: boolean;
}

export interface DeviceCtlOptions {
  readonly invocation: IosInvocation;
  readonly run: RunCommand;
  /** devicectl writes JSON to a file; the folder for those files and how to read and remove them. */
  readonly scratchDirectory: string;
  readonly readText: (filePath: string) => Promise<string>;
  /** Removes a scratch file; never throws, since a leftover file must not fail the call that wrote it. */
  readonly remove: (filePath: string) => Promise<void>;
}

/** One line an app launched with its console attached wrote to stdout or stderr. */
export interface ConsoleLine {
  readonly at: number;
  readonly line: string;
}

/** `xcrun devicectl` for physical devices: list, install, uninstall, launch and screenshots. Nothing here boots or erases. */
export interface DeviceCtl {
  listDevices(signal?: AbortSignal): Promise<PhysicalDevice[]>;
  /** Bounded info request, establishing an idle CoreDevice tunnel or reporting why it cannot connect. */
  ensureReachable(identifier: string, signal?: AbortSignal): Promise<void>;
  install(identifier: string, appPath: string, signal?: AbortSignal): Promise<void>;
  uninstall(identifier: string, bundleId: string, signal?: AbortSignal): Promise<void>;
  /** Saves a PNG of the screen, scaled down to at most maxPixels on its longer side. */
  screenshot(identifier: string, filePath: string, maxPixels: number, signal?: AbortSignal): Promise<void>;
  /**
   * Relaunches the app with its console attached and resolves once it is running. devicectl stays attached in the
   * background, replacing any earlier console on the device, until the app exits or the console is forgotten.
   */
  launch(identifier: string, bundleId: string, args: readonly string[], signal?: AbortSignal): Promise<void>;
  /** Console lines of the app last launched on the device, oldest first. */
  consoleLines(identifier: string): readonly ConsoleLine[];
  /** Detaches the console and drops its lines, so the next holder of the device never reads them. */
  forgetConsole(identifier: string): Promise<void>;
  /** Stops every console and drops every line. */
  dispose(): Promise<void>;
}
