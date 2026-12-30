import type { Digest } from 'effect/crypto';

import type { IosInvocation } from '../iosInvocation';
import type { PoolStore } from '../poolStore/type';
import type { RunCommand } from '../simctl/type';

/** The host files the build touches, bound from `po/fs`. */
export interface BuildFiles {
  exists(filePath: string): Promise<boolean>;
  readText(filePath: string): Promise<string>;
  createDir(directory: string): Promise<void>;
}

export interface HelperBuildOptions {
  readonly invocation: IosInvocation;
  readonly digest: typeof Digest.Digest.Service;
  readonly run: RunCommand;
  readonly files: BuildFiles;
  readonly store: Pick<PoolStore, 'acquireLock' | 'releaseLock'>;
  /** `native/sim-helper` inside the installed package. */
  readonly sourceDirectory: string;
  /** `<po home>/ios/native`; each toolchain and source hash builds into its own folder. */
  readonly cacheRoot: string;
  /** `ios.helperPath` from the person's config: a prebuilt helper that skips the build. */
  readonly configuredPath?: string;
  /** Who holds the build lock, unique per server. */
  readonly owner: string;
  readonly onProgress?: (message: string) => void;
  /** Test seams. */
  readonly now?: () => number;
  readonly lockPollMs?: number;
}

export interface HelperBuild {
  /** The helper binary, building it with the person's Xcode on first use. `rebuild` ignores the cache. */
  binary(rebuild?: boolean): Promise<string>;
}
