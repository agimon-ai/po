import type {
  PoHostNetworkService,
  PoHostProcessService,
  PoHostRuntimeService,
  PoLocalFileReader,
  PoModuleLoaderService,
} from '@agimon-ai/po-contract';

/** How a detached sandbox leader is started. */
export interface SpawnDetachedOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Truncated and opened owner-only; both stdout and stderr go here. */
  readonly logFile: string;
}

export type SelfContainedInstall = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** A guest byte stream (web streams, as unkernel's `vm.connect()` gives) the forwarder pipes one TCP connection into. */
export interface GuestStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
}

export interface LoopbackForwarder {
  close(): Promise<void>;
}

/** The runner's JSON config and the auth token, read once at runner start. */
export interface RunnerBootstrap {
  readonly config: unknown;
  readonly token: string;
}

/** Narrow host services required to operate process-level sandboxes without direct Node builtins. */
export interface SandboxProcessHostServices {
  readonly hostRuntime: Pick<PoHostRuntimeService, 'localFiles' | 'privateSocketDirectories' | 'spawnDetachedToLog'>;
  readonly hostProcess: Pick<PoHostProcessService, 'kill' | 'pid' | 'platform' | 'networkInterfaces'>;
  readonly moduleLoader: Pick<PoModuleLoaderService, 'resolve'>;
}

export interface SandboxInstallHost {
  readonly localFiles: Pick<PoLocalFileReader, 'realpath'>;
  readonly moduleLoader: Pick<PoModuleLoaderService, 'resolve'>;
}

export interface SandboxRunnerFs {
  readUtf8(filePath: string): Promise<string>;
  exists(filePath: string): Promise<boolean>;
}

export type SandboxLoopbackNetwork = Pick<PoHostNetworkService, 'createLoopbackForwarder'>;
