import type { IosLease, IosPool } from '../devicePool/type';
import type { IosBuilds } from '../iosBuilds/type';
import type { IosInvocation } from '../iosInvocation';

/** The host files the namespace touches, bound by the session root from `po/fs`. */
export interface IosFiles {
  exists(filePath: string): Promise<boolean>;
  readBinary(filePath: string): Promise<Uint8Array>;
  writeText(filePath: string, text: string): Promise<void>;
  size(filePath: string): Promise<number>;
  /** `ios-<name>` under the session artifacts, created on demand; `undefined` when the host keeps none. */
  directory(name: 'screenshots' | 'snapshots' | 'recordings'): Promise<string | undefined>;
}

export interface IosProfileRuntime {
  readSelection(): {
    readonly env?: Readonly<Record<string, string>>;
    readonly generation: number;
    readonly signal: AbortSignal;
  };
  resolveInputSecret(name: string, request: { surface: string; target: string; signal?: AbortSignal }): Promise<string>;
}

export interface IosNamespaceOptions {
  /** Session-language approval chrome; approved device content stays untouched. */
  readonly t?: (key: string, fallback: string) => string;
  readonly sessionId: string;
  /** The root session that owns leases; subagents share their root's devices. */
  readonly owner: string;
  readonly pool: () => IosPool | undefined;
  readonly invocation: IosInvocation;
  readonly acquireLease?: (signal: AbortSignal, work: (signal: AbortSignal) => Promise<IosLease>) => Promise<IosLease>;
  readonly files: IosFiles;
  readonly builds?: () => Promise<IosBuilds | undefined>;
  readonly profile?: () => IosProfileRuntime | undefined;
}
