import type { Effect, Scope } from 'effect';

import type { IosInvocation } from '../iosInvocation';
import type { RecorderProcess } from '../iosRecorder/type';
import type { RunCommand } from '../simctl/type';
import type { LineProcess } from '../simHelper/type';
import type { ProcessProbe } from './type';

const unsupported = 'Native iOS processes and sockets are unavailable on the edge runtime.';

export interface HostProcessProbeSource {
  readonly platform: string;
  readonly pid: number;
  isProcessAlive?(pid: number): boolean;
  kill?(pid: number, signal?: 0): boolean;
}

export interface HostSocketChannel {
  readonly incoming: AsyncIterable<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
}

export type HostSocketConnector = (host: string, port: number) => Effect.Effect<HostSocketChannel, Error, Scope.Scope>;

/** Reports post-startup socket read, write, or scope-close failures via an injected logger. */
export type HostSocketErrorReporter = (message: string, error: unknown) => void;

export interface HostExtendedProcessOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdio?: readonly [
    'ignore' | 'pipe' | 'inherit',
    'ignore' | 'pipe' | 'inherit',
    'ignore' | 'pipe' | 'inherit',
  ];
  readonly signal?: AbortSignal;
  readonly detached?: boolean;
}

export interface HostExtendedRawProcess {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stdin: {
    write(chunk: Uint8Array | string): boolean;
    on(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
  readonly stdout: {
    on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  } | null;
  readonly stderr: {
    on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
    resume?(): unknown;
  } | null;
  kill(signal?: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
}

export type HostExtendedProcessSpawner = (
  executable: string,
  argv: readonly string[],
  options: HostExtendedProcessOptions,
) => HostExtendedRawProcess;

export function createProcessProbe(_hostProcess: HostProcessProbeSource | undefined, _run: RunCommand): ProcessProbe {
  return { platform: 'edge', pid: 0, isAlive: () => false, startedAt: async () => undefined };
}

export function spawnLineProcess(
  _binary: string,
  _env: Record<string, string>,
  _spawnExtendedProcess?: HostExtendedProcessSpawner,
  _onError?: HostSocketErrorReporter,
): LineProcess {
  throw new Error(unsupported);
}

export function spawnRecorder(
  _argv: readonly string[],
  _env: Record<string, string>,
  _spawnExtendedProcess?: HostExtendedProcessSpawner,
): RecorderProcess {
  throw new Error(unsupported);
}

export function createSocketConnector(
  _invocation: IosInvocation,
  _connectSocket: HostSocketConnector | undefined,
  _onError?: HostSocketErrorReporter,
) {
  return async function connectTcp(_options: {
    host: string;
    port: number;
    signal?: AbortSignal;
  }): Promise<LineProcess> {
    throw new Error(unsupported);
  };
}
