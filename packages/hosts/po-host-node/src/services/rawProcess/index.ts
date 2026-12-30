import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { execPath } from 'node:process';

import type {
  PoExtendedProcessSpawner,
  PoIpcWorker,
  PoIpcWorkerService,
  PoProcessSpawner,
  PoRawProcessStdio,
} from '@agimon-ai/po-contract';
import { Effect } from 'effect';

import { WorkerIpcError } from '../../dataTypes/WorkerIpcError';

/** A child of this Node process with stdin closed and both output streams piped as raw bytes. */
export const nodeSpawnProcess: PoProcessSpawner = (executable, argv) =>
  spawn(executable, [...argv], { stdio: ['ignore', 'pipe', 'pipe'] });

/** A child of this Node process started directly without a shell and with an explicit complete environment. */
export const nodeSpawnExtendedProcess: PoExtendedProcessSpawner = (executable, argv, options) => {
  if (options == null || typeof options.env !== 'object' || options.env === null || Array.isArray(options.env)) {
    throw new TypeError('spawnExtendedProcess requires an explicit env object.');
  }
  const baseStdio: [PoRawProcessStdio, PoRawProcessStdio, PoRawProcessStdio] = options.stdio
    ? [options.stdio[0], options.stdio[1], options.stdio[2]]
    : ['ignore', 'pipe', 'pipe'];
  const stdio = options.ipc ? ([...baseStdio, 'ipc'] as const) : baseStdio;
  const signal = options.signal;
  const controller = signal && !signal.aborted ? new AbortController() : undefined;
  const child = spawn(executable, [...argv], {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    // Node copies host coverage settings even with a custom env unless this key is owned.
    env: { NODE_V8_COVERAGE: undefined, ...options.env },
    stdio: [...stdio],
    shell: false,
    ...(options.detached !== undefined ? { detached: options.detached } : {}),
    ...(controller ? { signal: controller.signal } : signal ? { signal } : {}),
  });
  if (options.ipc) {
    Object.assign(child, {
      unrefChannel() {
        child.channel?.unref();
      },
    });
  }
  if (signal && controller) {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      child.off('exit', cleanup);
      child.off('close', cleanup);
      child.off('error', cleanup);
    };
    const onAbort = () => {
      cleanup();
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('exit', cleanup);
    child.on('close', cleanup);
    child.on('error', cleanup);
  }
  return child;
};

const DEFAULT_DETACHED_LOG_MODE = 0o600;

/**
 * Starts `command` detached in its own process group with output redirected to an owner-only log file.
 * Unrefs the child and closes the log handle without exposing any raw file descriptor.
 */
export async function nodeSpawnDetachedToLog(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly logFile: string;
    readonly logMode?: number;
  },
): Promise<{ pid: number }> {
  const mode = options.logMode ?? DEFAULT_DETACHED_LOG_MODE;
  const log = await fs.open(options.logFile, 'w', mode);
  try {
    await log.chmod(mode);
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    await once(child, 'spawn');
    if (child.pid === undefined) throw new Error(`${command} started without a process id.`);
    const pid = child.pid;
    child.unref();
    return { pid };
  } finally {
    await log.close();
  }
}

const TERMINATION_GRACE_MS = 250;

function workerError(cause: unknown): WorkerIpcError {
  return new WorkerIpcError({ message: cause instanceof Error ? cause.message : String(cause), cause });
}

export const nodeIpcWorkers: PoIpcWorkerService = {
  start(options) {
    return Effect.acquireRelease(
      Effect.try({
        try: () => {
          const child = spawn(execPath, ['--input-type=module', '--eval', options.source], {
            cwd: options.cwd,
            // Node copies host coverage settings even with a custom env unless this key is owned.
            env: { NODE_V8_COVERAGE: undefined, ...options.environment, ELECTRON_RUN_AS_NODE: '1' },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          });
          let closed = false;
          child.on('error', options.onError);
          child.on('message', options.onMessage);
          child.stdout?.on('data', options.onOutput);
          child.stderr?.on('data', options.onOutput);
          let drainTimer: ReturnType<typeof setTimeout> | undefined;
          child.once('exit', () => {
            // Descendants can keep stdio open. Bound drainage only after the worker has exited.
            drainTimer = setTimeout(() => {
              child.stdout?.destroy();
              child.stderr?.destroy();
            }, TERMINATION_GRACE_MS);
            drainTimer.unref();
          });
          child.once('close', (code, signal) => {
            clearTimeout(drainTimer);
            closed = true;
            options.onClose(code, signal);
          });
          const worker: PoIpcWorker = {
            send: (message) =>
              Effect.callback<void, WorkerIpcError>((resume) => {
                if (!child.connected)
                  return resume(Effect.fail(new WorkerIpcError({ message: 'Worker IPC is closed.' })));
                try {
                  child.send(message, (error) => resume(error ? Effect.fail(workerError(error)) : Effect.void));
                } catch (cause) {
                  resume(Effect.fail(workerError(cause)));
                }
              }),
          };
          const stop = Effect.callback<void>((resume) => {
            if (closed) return resume(Effect.void);
            // Node emits close after exit and stdio drainage, including a failed spawn.
            const timer = setTimeout(() => child.kill('SIGKILL'), TERMINATION_GRACE_MS);
            timer.unref();
            child.once('close', () => {
              clearTimeout(timer);
              resume(Effect.void);
            });
            child.kill('SIGTERM');
          });
          return { worker, stop };
        },
        catch: workerError,
      }),
      ({ stop }) => stop,
    ).pipe(Effect.map(({ worker }) => worker));
  },
};
