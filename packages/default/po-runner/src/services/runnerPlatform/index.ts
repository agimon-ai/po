import type { FileSystem } from '@agimon-ai/po-core/platform';
import {
  PO_FILE_WATCH_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  type PoHostNetworkService,
  type ScopedHostRegistries,
  type PoHostProcessService,
  type PoHostTerminalService,
  type PoModuleLoaderService,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Option, Path } from 'effect';

import type { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerBoundaryFailure } from '../../models/runnerBoundaryFailure';
import type { RunnerEffects } from '../runnerEffects';

export type PoHostRuntimeService = Effect.Success<typeof PO_HOST_RUNTIME_CONTRACT>;
export type RunnerLocalFiles = NonNullable<PoHostRuntimeService['localFiles']>;
export type RunnerLocalFileHandle = Awaited<ReturnType<RunnerLocalFiles['open']>>;
export type RunnerLocalWritableFileHandle = Awaited<ReturnType<NonNullable<RunnerLocalFiles['openAppend']>>>;
export type RunnerLocalBigIntStat = Awaited<ReturnType<NonNullable<RunnerLocalFiles['lstatBigInt']>>>;
export type RunnerExtendedProcessSpawner = NonNullable<PoHostRuntimeService['spawnExtendedProcess']>;
export type RunnerExtendedRawProcess = ReturnType<RunnerExtendedProcessSpawner>;
export type RunnerLifelineSocket = ReturnType<NonNullable<PoHostNetworkService['connectLifelineSocket']>>;
export type RunnerLifelineServer = Awaited<ReturnType<NonNullable<PoHostNetworkService['createLifelineServer']>>>;

/** Host capabilities injected into runner services through Effect DI. */
export interface RunnerHostPlatform {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly fileWatch?: Effect.Success<typeof PO_FILE_WATCH_CONTRACT>;
  readonly hostRuntime: PoHostRuntimeService;
  readonly hostProcess: PoHostProcessService;
  readonly hostNetwork?: PoHostNetworkService;
  readonly hostRegistries?: ScopedHostRegistries;
  readonly moduleLoader?: PoModuleLoaderService;
  readonly hostTerminal?: PoHostTerminalService;
}

/** Extracts a `RunnerHostPlatform` synchronously from a bound `RunnerEffects` context when present. */
export function tryResolveRunnerHostPlatformFromEffects(
  effects: RunnerEffects,
  overrideFs?: FileSystem,
): RunnerHostPlatform | undefined {
  return effects.runSync(
    Effect.gen(function* () {
      const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
      const hostRuntime = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_RUNTIME_CONTRACT));
      const hostProcess = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_PROCESS_CONTRACT));
      const fs = overrideFs ?? Option.getOrUndefined(yield* Effect.serviceOption(PO_FS_CONTRACT));
      if (path === undefined || hostRuntime === undefined || hostProcess === undefined || fs === undefined) {
        return undefined;
      }
      const fileWatch = Option.getOrUndefined(yield* Effect.serviceOption(PO_FILE_WATCH_CONTRACT));
      const hostNetwork = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_NETWORK_CONTRACT));
      const hostRegistries = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_REGISTRIES_CONTRACT));
      const moduleLoader = Option.getOrUndefined(yield* Effect.serviceOption(PO_MODULE_LOADER_CONTRACT));
      const hostTerminal = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_TERMINAL_CONTRACT));
      return {
        path,
        fs,
        ...(fileWatch === undefined ? {} : { fileWatch }),
        hostRuntime,
        hostProcess,
        ...(hostNetwork === undefined ? {} : { hostNetwork }),
        ...(hostRegistries === undefined ? {} : { hostRegistries }),
        ...(moduleLoader === undefined ? {} : { moduleLoader }),
        ...(hostTerminal === undefined ? {} : { hostTerminal }),
      } satisfies RunnerHostPlatform;
    }),
  );
}

/** Extracts a `RunnerHostPlatform` synchronously from a `PoServerScope` when host contracts are published. */
export function tryResolveRunnerHostPlatformFromScope(
  scope: Pick<import('@agimon-ai/po-core/serverPlugin').PoServerScopeService, 'resolve'>,
  effects: RunnerEffects,
  overrideFs?: FileSystem,
): RunnerHostPlatform | undefined {
  const path = effects.runSync(Effect.map(Effect.serviceOption(Path.Path), Option.getOrUndefined));
  const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
  const hostProcess = scope.resolve(PO_HOST_PROCESS_CONTRACT);
  const fs = overrideFs ?? scope.resolve(PO_FS_CONTRACT);
  if (path === undefined || hostRuntime === undefined || hostProcess === undefined || fs === undefined) {
    return undefined;
  }
  const fileWatch = scope.resolve(PO_FILE_WATCH_CONTRACT);
  const hostNetwork = scope.resolve(PO_HOST_NETWORK_CONTRACT);
  const hostRegistries = scope.resolve(PO_HOST_REGISTRIES_CONTRACT);
  const moduleLoader = scope.resolve(PO_MODULE_LOADER_CONTRACT);
  const hostTerminal = scope.resolve(PO_HOST_TERMINAL_CONTRACT);
  return {
    path,
    fs,
    ...(fileWatch === undefined ? {} : { fileWatch }),
    hostRuntime,
    hostProcess,
    ...(hostNetwork === undefined ? {} : { hostNetwork }),
    ...(hostRegistries === undefined ? {} : { hostRegistries }),
    ...(moduleLoader === undefined ? {} : { moduleLoader }),
    ...(hostTerminal === undefined ? {} : { hostTerminal }),
  } satisfies RunnerHostPlatform;
}

export function requireRunnerHostPlatform(
  platform: RunnerHostPlatform | undefined,
  caller: string,
): RunnerHostPlatform {
  if (platform === undefined) {
    throw new Error(`${caller} requires an injected RunnerHostPlatform.`);
  }
  return platform;
}

export function emitRunnerWarning(platform: RunnerHostPlatform | undefined, message: string): void {
  try {
    platform?.hostTerminal?.emitWarning?.(message);
  } catch (error) {
    // Completion handlers can outlive the session terminal. Never retry on a replacement grant.
    if (typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'HostGrantExpired') return;
    throw error;
  }
}

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export interface ExecFileOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly effects?: Pick<RunnerEffects, 'run'>;
}

export interface ExecFileResult {
  readonly returnCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs `binary` directly with `args` (no shell) via `PoExtendedProcessSpawner`,
 * preserving `execFile` timeout, maxBuffer, and exit-code semantics.
 */
export function runExecFile(
  spawnExtendedProcess: RunnerExtendedProcessSpawner,
  binary: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<ExecFileResult> {
  const effects = options.effects;
  if (!effects) return Promise.reject(new Error('runExecFile requires a Runner scope.'));
  return effects
    .run(
      Effect.callback<ExecFileResult, RunnerBoundaryFailure>((resume) => {
        const controller = options.timeoutMs !== undefined ? new AbortController() : undefined;
        const child = spawnExtendedProcess(binary, args, {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          env: options.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(controller ? { signal: controller.signal } : {}),
        });
        const stdoutChunks: Uint8Array[] = [];
        const stderrChunks: Uint8Array[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          child.stdout?.off('data', onStdout);
          child.stderr?.off('data', onStderr);
          child.off('error', onError);
          child.off('close', onClose);
        };

        const fail = (error: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          child.kill('SIGTERM');
          resume(Effect.fail(runnerBoundaryFailure(error)));
        };

        const maxBuffer = options.maxBuffer;
        const onStdout = (chunk: Uint8Array): void => {
          stdoutBytes += chunk.byteLength;
          if (maxBuffer !== undefined && stdoutBytes > maxBuffer) {
            fail(
              Object.assign(new Error(`${binary} stdout maxBuffer length exceeded`), {
                code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              }),
            );
            return;
          }
          stdoutChunks.push(chunk);
        };

        const onStderr = (chunk: Uint8Array): void => {
          stderrBytes += chunk.byteLength;
          if (maxBuffer !== undefined && stderrBytes > maxBuffer) {
            fail(
              Object.assign(new Error(`${binary} stderr maxBuffer length exceeded`), {
                code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              }),
            );
            return;
          }
          stderrChunks.push(chunk);
        };

        const onError = (error: Error): void => {
          fail(error);
        };

        const onClose = (code: number | null, signal: string | null): void => {
          if (settled) return;
          settled = true;
          cleanup();
          if (code === null) {
            resume(
              Effect.fail(
                runnerBoundaryFailure(
                  Object.assign(new Error(`${binary} terminated by signal ${signal ?? 'unknown'}`), { signal }),
                ),
              ),
            );
            return;
          }
          const decoder = new TextDecoder('utf-8');
          resume(
            Effect.succeed({
              returnCode: code,
              stdout: decoder.decode(concatBytes(stdoutChunks, stdoutBytes)),
              stderr: decoder.decode(concatBytes(stderrChunks, stderrBytes)),
            }),
          );
        };

        if (options.timeoutMs !== undefined && controller !== undefined) {
          timer = setTimeout(() => {
            controller.abort(
              Object.assign(new Error(`${binary} timed out after ${options.timeoutMs}ms`), { code: 'ETIMEDOUT' }),
            );
          }, options.timeoutMs);
        }

        child.stdout?.on('data', onStdout);
        child.stderr?.on('data', onStderr);
        child.on('error', onError);
        child.on('close', onClose);
        return Effect.sync(() => {
          if (settled) return;
          settled = true;
          cleanup();
          child.kill('SIGTERM');
        });
      }),
    )
    .catch(rethrowRunnerCause);
}

function concatBytes(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
