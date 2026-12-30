import type { PoHostCryptoService, PoHostProcessService } from '@agimon-ai/po-contract';
import type { Path } from 'effect';

import type { RemoteRunEffect, RemoteTimer } from '../remoteJobs';

export interface TailcatChildStderr {
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  off(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
}

export interface TailcatChildProcess {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stderr: TailcatChildStderr | null;
  kill(signal?: 'SIGTERM' | 'SIGKILL'): boolean;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
}

export type TailcatSpawnProcess = (
  command: string,
  args: readonly string[],
  options: { detached: boolean; stdio: ['ignore', 'ignore', 'pipe'] },
) => TailcatChildProcess;

export interface TailcatFileSystem {
  access(filePath: string): Promise<void>;
  mkdir(directory: string, options: { recursive: boolean; mode: number }): Promise<unknown>;
  writeFile(filePath: string, data: string, options: { mode: number; flag: 'wx' }): Promise<void>;
  chmod(filePath: string, mode: number): Promise<void>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
}
/**
 * Supervised `tailcat forward` children to same-owner peer hosts, one loopback origin per peer. Peer addresses are
 * dial secrets: they live only in memory here and never reach a notice, the roster or a file.
 */
export interface TailcatPeersPort {
  /** This host's persistent client `nodekey:`, which peers allowlist. Undefined when no tailcat binary is installed. */
  nodeKey(): Promise<string | undefined>;
  /** The loopback origin of a live, probed forward to this peer. Only these origins skip the https-only rule. */
  origin(hostId: string): string | undefined;
  /** Starts, or restarts on a changed address, the forward to this peer and probes it before exposing its origin. */
  connect(hostId: string, address: string): Promise<boolean>;
  /** Stops every forward whose peer is not listed. */
  retain(hostIds: ReadonlySet<string>): void;
  close(): Promise<void>;
}

export interface TailcatPeersOptions {
  readonly hostCrypto: PoHostCryptoService;
  timer?: RemoteTimer;
  runEffect?: RemoteRunEffect;
  readonly path: Path.Path;
  stateDir: string;
  /** The tailcat binary, or undefined when it is not installed. */
  binary(): Promise<string | undefined>;
  onNotice?(message: string): void;
  /** Host filesystem capability for storing the persistent client key. */
  readonly fs?: TailcatFileSystem;
  /** Host process exit hook so forwards never outlive the hub. */
  readonly hostProcess?: Pick<PoHostProcessService, 'onExit'>;
  /** Host subprocess spawner for `tailcat forward`. */
  spawnProcess?: TailcatSpawnProcess;
  /** Optional host fetch capability used when probing a fresh forward. */
  fetch?: (input: URL | string, init?: RequestInit) => Promise<Response>;
  /** Test seam: proves a fresh forward reaches the peer's listener. */
  probe?: (origin: string, signal: AbortSignal) => Promise<void>;
}
