import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { Deferred, Exit, Scope } from 'effect';
import type { Effect } from 'effect';

import { HELPER_MAX_LINE_CHARS } from '../../constants/ios';
import { invokeIos, type IosInvocation } from '../iosInvocation';
import type { RecorderProcess } from '../iosRecorder/type';
import type { RunCommand } from '../simctl/type';
import type { LineProcess } from '../simHelper/type';
import type { ProcessProbe } from './type';

const RECORDER_STDERR_CHARS = 4096;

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

/**
 * Process liveness and platform probe backed by the injected host process service.
 */
export function createProcessProbe(hostProcess: HostProcessProbeSource | undefined, run: RunCommand): ProcessProbe {
  return {
    platform: hostProcess?.platform ?? 'unknown',
    pid: hostProcess?.pid ?? 0,
    isAlive(pid) {
      if (hostProcess?.isProcessAlive) return hostProcess.isProcessAlive(pid);
      if (hostProcess?.kill) {
        try {
          hostProcess.kill(pid, 0);
          return true;
        } catch (error) {
          return (error as { code?: string }).code === 'EPERM';
        }
      }
      return false;
    },
    async startedAt(pid) {
      const result = await run(['ps', '-o', 'lstart=', '-p', String(pid)]).catch(() => undefined);
      const started = result?.exitCode === 0 ? result.stdout.trim() : '';
      return started === '' ? undefined : started;
    },
  };
}

/**
 * Spawns a resident helper with the given environment and splits its stdout into lines. A line longer than the cap
 * kills the process rather than buffering without bound; stderr is drained and dropped.
 */
export function spawnLineProcess(
  binary: string,
  env: Record<string, string>,
  spawnExtendedProcess?: HostExtendedProcessSpawner,
  onError?: HostSocketErrorReporter,
): LineProcess {
  if (!spawnExtendedProcess) throw new Error('Host process spawning service is unavailable.');
  const child = spawnExtendedProcess(binary, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lineListeners: ((line: string) => void)[] = [];
  const exitListeners: ((code: number | null) => void)[] = [];
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let exited = false;
  const closedDeferred = Deferred.makeUnsafe<void>();
  const closed = runAtBoundary(Deferred.await(closedDeferred));
  const kill = () => {
    if (!exited) child.kill('SIGKILL');
    return closed;
  };
  const exit = (code: number | null) => {
    if (exited) return;
    exited = true;
    Deferred.doneUnsafe(closedDeferred, Exit.void);
    for (const listener of exitListeners) listener(code);
  };
  child.stdout?.on('data', (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true });
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.length > HELPER_MAX_LINE_CHARS) {
        void kill();
        return;
      }
      if (line.trim() !== '') for (const listener of lineListeners) listener(line);
    }
    if (buffer.length > HELPER_MAX_LINE_CHARS) void kill();
  });
  child.stderr?.resume?.();
  // A write after the helper died fails with EPIPE; the exit listener already reported it.
  child.stdin?.on('error', (error) => {
    onError?.('Helper stdin error', error);
  });
  child.on('error', (error) => {
    onError?.('Helper process error', error);
    exit(null);
  });
  child.on('exit', (code) => exit(code));
  return {
    write: (line) => {
      if (!exited) child.stdin?.write(`${line}\n`);
    },
    onLine: (listener) => lineListeners.push(listener),
    onExit: (listener) => exitListeners.push(listener),
    kill,
  };
}

/** Spawns a screen recorder that runs until interrupted; only the end of its stderr is kept, for start errors. */
export function spawnRecorder(
  argv: readonly string[],
  env: Record<string, string>,
  spawnExtendedProcess?: HostExtendedProcessSpawner,
): RecorderProcess {
  if (!spawnExtendedProcess) throw new Error('Host process spawning service is unavailable.');
  const [command = '', ...args] = argv;
  const child = spawnExtendedProcess(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const decoder = new TextDecoder('utf8');
  let stderr = '';
  child.stderr?.on('data', (chunk: Uint8Array) => {
    stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-RECORDER_STDERR_CHARS);
  });
  const exitedDeferred = Deferred.makeUnsafe<{ code: number | null; stderr: string }>();
  child.on('error', (error) => {
    Deferred.doneUnsafe(exitedDeferred, Exit.succeed({ code: null, stderr: `${stderr}\n${error.message}` }));
  });
  child.on('close', (code) => {
    Deferred.doneUnsafe(exitedDeferred, Exit.succeed({ code, stderr }));
  });
  const exited = runAtBoundary(Deferred.await(exitedDeferred));
  const running = () => child.exitCode === null && child.signalCode === null;
  return {
    exited,
    interrupt: () => {
      if (running()) child.kill('SIGINT');
    },
    kill: () => {
      if (running()) child.kill('SIGKILL');
    },
  };
}

/** Creates a runner TCP connector backed by the injected host network socket capability. */
export function createSocketConnector(
  invocation: IosInvocation,
  connectSocket: HostSocketConnector | undefined,
  onError?: HostSocketErrorReporter,
) {
  return async function connectTcp(options: {
    host: string;
    port: number;
    signal?: AbortSignal;
  }): Promise<LineProcess> {
    options.signal?.throwIfAborted();
    if (!connectSocket) throw new Error('Host network socket service is unavailable.');
    const scope = await invokeIos(invocation, Scope.make());
    const controller = new AbortController();
    let abortReason: Error | undefined;
    const onAbort = () => {
      abortReason = new Error('Runner connection cancelled.', { cause: options.signal?.reason });
      controller.abort(abortReason);
    };
    const timer = setTimeout(() => {
      abortReason = new Error('Runner connection timed out.');
      controller.abort(abortReason);
    }, 10_000);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    let channel: HostSocketChannel;
    try {
      channel = await invokeIos(
        invocation,
        connectSocket(options.host, options.port).pipe(Scope.provide(scope)),
        controller.signal,
      );
    } catch (error) {
      const connectError = abortReason ?? error;
      try {
        await invokeIos(invocation, Scope.close(scope, Exit.void));
      } catch (cleanupError) {
        throw new AggregateError([connectError, cleanupError], 'Runner connection and scope cleanup failed.');
      }
      throw connectError;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
    const lines: ((line: string) => void)[] = [];
    const exits: ((code: number | null) => void)[] = [];
    let buffer = '';
    let exited = false;
    let closing: Promise<void> | undefined;
    const decoder = new TextDecoder('utf8');
    const encoder = new TextEncoder();
    const reportError = (message: string, error: unknown) => {
      onError?.(message, error);
    };
    const closeScope = () =>
      (closing ??= invokeIos(invocation, Scope.close(scope, Exit.void)).catch((error) => {
        reportError('Runner socket scope close failed', error);
      }));
    const notifyExit = () => {
      if (exited) return;
      exited = true;
      for (const listener of exits) listener(null);
    };
    const closed = (async () => {
      try {
        for await (const chunk of channel.incoming) {
          buffer += decoder.decode(chunk, { stream: true });
          for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line.length > HELPER_MAX_LINE_CHARS) {
              await closeScope();
              return;
            }
            for (const listener of lines) listener(line);
          }
          if (buffer.length > HELPER_MAX_LINE_CHARS) {
            await closeScope();
            return;
          }
        }
      } catch (error) {
        // After startup, connection errors are reported by close to every pending request.
        reportError('Runner socket read failed', error);
      } finally {
        await closeScope();
        notifyExit();
      }
    })();
    return {
      write: (line) => {
        if (exited) throw new Error('Runner connection is closed.');
        void channel.write(encoder.encode(`${line}\n`)).catch((error) => {
          reportError('Runner socket write failed', error);
        });
      },
      onLine: (listener) => lines.push(listener),
      onExit: (listener) => {
        if (exited) listener(null);
        else exits.push(listener);
      },
      kill: () => {
        void closeScope();
        return closed;
      },
    };
  };
}
