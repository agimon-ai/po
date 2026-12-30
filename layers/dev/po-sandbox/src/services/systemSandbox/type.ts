import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

import type { CommandResult, ProcessPlatform, ProcessSignal } from '../processIdentity/type';
import type { SelfContainedInstall, SpawnDetachedOptions } from '../sandboxProcessHost/type';
import type { SystemProfileInput } from '../systemProfile/type';

/** The hub's installed Po runtime, as `PoApiContext.distribution.runtime` reports it. */
export interface SystemRuntime {
  readonly nodePath: string;
  readonly serverEntry: string;
  readonly installRoot: string;
  readonly hubPort: number;
}

/** The process primitives of `sandboxProcessHost`, injected so tests run without spawning. */
export interface SystemSandboxHost {
  spawnDetached(command: string, args: readonly string[], options: SpawnDetachedOptions): Promise<{ pid: number }>;
  signalProcessGroup(pid: number, signal: ProcessSignal): boolean;
  signalPid(pid: number, signal: ProcessSignal | 0): boolean;
  platform(): ProcessPlatform;
  hubPid(): number;
  verifySelfContainedInstall(path: Path.Path, serverEntry: string, installRoot: string): Promise<SelfContainedInstall>;
  createShortSocketDir(): Promise<string>;
  verifyOwnedSocketDir(dir: string): Promise<boolean>;
  removeShortSocketDir(dir: string): Promise<void>;
}

export interface SystemSandboxOptions {
  readonly invocation: PoInvocation['Service'];
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly host: SystemSandboxHost;
  /** Runs argv through `po/shell`, with the hub's admitted environment, never a shell string. */
  run(argv: readonly string[], signal?: AbortSignal): Promise<CommandResult>;
  /** Trusted outer host environment, including an explicit HOME. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly poHome: string;
  readonly workspacesFile: string;
  readonly distribution?: {
    readonly version: string;
    readonly catalogPackages: readonly string[];
    readonly runtime?: SystemRuntime;
  };
  readonly recheckMs?: number;
  /** How long a fresh sandbox has to answer its health check. */
  readonly startTimeoutMs?: number;
  allocatePort(): Promise<number>;
  createToken(): string;
  setMode(filePath: string, mode: number): Promise<void>;
  /** Status of `GET http://127.0.0.1:<port><path>`, never throwing. */
  probe(port: number, path: string, token?: string, signal?: AbortSignal): Promise<number | undefined>;
  sha256(text: string): Promise<string>;
  onNotice(message: string): void;
}

export type SystemSandboxAvailability =
  | { readonly state: 'checking' }
  | { readonly state: 'available' }
  | { readonly state: 'unavailable'; readonly reason: string };

export type SystemSandboxStatus =
  | { readonly state: 'starting' }
  | { readonly state: 'running'; readonly port: number; readonly token: string; readonly pid: number }
  | { readonly state: 'failed'; readonly reason: string };

/** Which provider a sandbox lifecycle runs as: its state key, workspace record value and notice label. */
export interface SandboxProviderIdentity {
  readonly id: string;
  readonly label: string;
}

/** Everything a provider needs to start one workspace's confined process. */
export interface SandboxLaunch {
  readonly workspaceId: string;
  readonly port: number;
  readonly tokenPath: string;
  /** The confined process environment (HOME, TMPDIR, PO_HOME, PATH and the instance marker). */
  readonly env: Readonly<Record<string, string>>;
  readonly input: SystemProfileInput;
  readonly logFile: string;
  readonly runtime: SystemRuntime;
}
