/**
 * WebServerManager
 *
 * DESIGN PATTERNS:
 * - Service pattern for dev server lifecycle management
 * - Single responsibility: server start/stop/status
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Handle process cleanup on shutdown
 *
 * AVOID:
 * - Mixing concerns (keep focused on server management)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import { Context, Deferred, Effect, Exit, type Path } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import type { WebServerConfig } from '../types/index.js';
import { getDescendantPids, isProcessRunning } from '../utils/processTree.js';

const DEFAULT_STOP_GRACE_MS = 5000;
const MAX_OUTPUT_TAIL_BYTES = 32 * 1024;
const HEAD_PROBE_TIMEOUT_MS = 3000;
const FORCE_KILL_WAIT_MS = 500;
const SAFE_ERRNO_CODE = /^[A-Z0-9_]{1,32}$/;

function getSafeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && SAFE_ERRNO_CODE.test(code) ? code : undefined;
}

function isProcessAlreadyExitedError(error: unknown): boolean {
  return getSafeErrorCode(error) === 'ESRCH';
}

/** Result of starting a server */
export interface ServerStartResult {
  /** Whether the server was started (false if reused existing) */
  started: boolean;
  /** URL the server is running on */
  url: string;
  /** Whether an existing server was reused */
  reused: boolean;
}

export type WebServerProcessSignal = 'SIGTERM' | 'SIGKILL';

export interface WebServerReadablePipe {
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
  removeListener(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
}

export interface WebServerChildProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly stdout: WebServerReadablePipe | null;
  readonly stderr: WebServerReadablePipe | null;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  kill(signal?: WebServerProcessSignal): boolean;
}

export interface WebServerSpawnOptions {
  readonly cwd: string;
  readonly shell: true;
  readonly stdio: ['ignore', 'pipe', 'pipe'];
  readonly detached: boolean;
}

export interface WebServerProcessHost {
  readonly platform: string;
  readonly pid: number;
  spawn(command: string, args: readonly string[], options: WebServerSpawnOptions): WebServerChildProcess;
  kill(pid: number, signal: WebServerProcessSignal | 0): void;
  onExitSignal(event: 'exit' | 'SIGINT' | 'SIGTERM', listener: () => void): void;
}

export class WebServerProcessHostTag extends Context.Service<WebServerProcessHostTag, WebServerProcessHost>()(
  'browse/WebServerProcessHost',
) {}

export interface WebServerLogger {
  readonly warn: (message: string, context?: Record<string, unknown>) => void;
  readonly error?: (message: string, context?: Record<string, unknown>) => void;
}

export interface WebServerManagerOptions {
  /** Grace period in ms before escalating SIGTERM to SIGKILL. Defaults to 5000. */
  stopGracePeriodMs?: number;
  /** Maximum bytes retained from each of stdout and stderr. Defaults to 32 KiB. */
  maxOutputTailBytes?: number;
  /** Host process adapter injected from the composition root. */
  processHost?: WebServerProcessHost;
  /** Optional injected logger for redacted cleanup warnings. */
  logger?: WebServerLogger;
}

export interface IWebServerManager {
  /**
   * Starts the dev server using the provided configuration.
   * If reuseExistingServer is true and server is already running, skips start.
   */
  startServer(config: WebServerConfig, configDir: string): Promise<ServerStartResult>;

  /**
   * Waits for the server to be ready by polling the URL.
   * Returns true when server responds, false on timeout.
   */
  waitForServer(url: string, timeout: number): Promise<boolean>;

  /**
   * Stops the currently running server process.
   */
  stopServer(): Promise<void>;

  /**
   * Checks if a server is already running at the given URL.
   */
  isServerRunning(url: string): Promise<boolean>;

  /**
   * Gets the URL of the currently managed server, if any.
   */
  getCurrentUrl(): string | null;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

class OutputTail {
  private readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;

  constructor(maxBytes: number = MAX_OUTPUT_TAIL_BYTES) {
    this.maxBytes = Math.max(0, maxBytes);
  }

  append(chunk: Uint8Array | string): void {
    if (this.maxBytes === 0) {
      return;
    }
    const buf = typeof chunk === 'string' ? textEncoder.encode(chunk) : chunk;
    if (buf.length === 0) {
      return;
    }
    if (buf.length >= this.maxBytes) {
      this.chunks = [buf.slice(buf.length - this.maxBytes)];
      this.totalBytes = this.maxBytes;
      return;
    }
    this.chunks.push(buf.slice());
    this.totalBytes += buf.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const first = this.chunks[0];
      if (!first) {
        break;
      }
      if (first.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= first.length;
      } else {
        this.chunks[0] = first.slice(overflow);
        this.totalBytes -= overflow;
      }
    }
  }

  toString(): string {
    if (this.chunks.length === 0) {
      return '';
    }
    const merged = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return textDecoder.decode(merged);
  }
}

interface ManagedProcess {
  readonly proc: WebServerChildProcess;
  readonly pid: number | undefined;
  readonly url: string;
  readonly stdout: OutputTail;
  readonly stderr: OutputTail;
  readonly useProcessGroup: boolean;
  readonly exitPromise: Promise<void>;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
}

export class WebServerManager implements IWebServerManager {
  private managedProcess: ManagedProcess | null = null;
  private currentUrl: string | null = null;
  private cleanupRegistered = false;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private activeStartAbort: AbortController | null = null;
  private stopGeneration = 0;
  private readonly stopGracePeriodMs: number;
  private readonly maxOutputTailBytes: number;
  private readonly processHost?: WebServerProcessHost;
  private readonly logger?: WebServerLogger;

  constructor(
    options: WebServerManagerOptions = {},
    private readonly paths: Pick<Path.Path, 'resolve'>,
  ) {
    this.stopGracePeriodMs = options.stopGracePeriodMs ?? DEFAULT_STOP_GRACE_MS;
    this.maxOutputTailBytes = options.maxOutputTailBytes ?? MAX_OUTPUT_TAIL_BYTES;
    this.processHost = options.processHost;
    this.logger = options.logger;
  }

  private resolveProcessHost(): WebServerProcessHost {
    if (!this.processHost) {
      throw new Error('WebServerManager requires a WebServerProcessHost via options.processHost');
    }
    return this.processHost;
  }

  /**
   * Stops the dev server when the process exits or is signalled. Only a process
   * that owns its lifetime (the daemon) calls this; a library host must not get
   * listeners on `process`. Registers once.
   */
  registerProcessCleanup(): void {
    if (this.cleanupRegistered) {
      return;
    }
    this.cleanupRegistered = true;

    const host = this.resolveProcessHost();
    const cleanup = () => this.cleanupSync();
    host.onExitSignal('exit', cleanup);
    host.onExitSignal('SIGINT', cleanup);
    host.onExitSignal('SIGTERM', cleanup);
  }

  /**
   * Starts the dev server using spawn.
   * Resolves cwd relative to configDir if provided.
   * Serialized with stopServer() so concurrent calls cannot race or orphan processes.
   */
  async startServer(config: WebServerConfig, configDir: string): Promise<ServerStartResult> {
    const requestedStopGeneration = this.stopGeneration;
    return this.runSerialized(async () => {
      if (this.stopGeneration !== requestedStopGeneration) {
        throw new Error(`Server start cancelled before launch. URL: ${config.url}, Command: ${config.command}`);
      }

      const { command, url, reuseExistingServer = false, timeout = 30000, cwd } = config;
      const startAbort = new AbortController();
      this.activeStartAbort = startAbort;

      try {
        // Check if server is already running
        if (reuseExistingServer) {
          const running = await this.isServerRunning(url, startAbort.signal);
          if (this.stopGeneration !== requestedStopGeneration || startAbort.signal.aborted) {
            throw new Error(`Server start cancelled. URL: ${url}, Command: ${command}`);
          }
          if (running) {
            this.currentUrl = url;
            return { started: false, url, reused: true };
          }
        }

        // Stop any existing server we started
        await this.stopServerInternal();
        if (this.stopGeneration !== requestedStopGeneration || startAbort.signal.aborted) {
          throw new Error(`Server start cancelled before spawn. URL: ${url}, Command: ${command}`);
        }

        // Resolve working directory
        const workingDir = cwd ? this.paths.resolve(configDir, cwd) : configDir;

        // Parse command into parts
        const [cmd, ...args] = this.parseCommand(command);

        // Spawn the server process
        const managed = this.spawnManagedProcess(cmd, args, workingDir, url, startAbort);
        this.managedProcess = managed;
        this.currentUrl = url;

        // Wait for server to be ready
        const ready = await this.waitForServer(url, timeout, startAbort.signal);
        if (!ready) {
          const stopRequested = this.stopGeneration !== requestedStopGeneration;
          const stderrTail = managed.stderr.toString().trim();
          const stdoutTail = managed.stdout.toString().trim();
          await this.stopServerInternal(managed);
          if (stopRequested) {
            throw new Error(`Server start cancelled. URL: ${url}, Command: ${command}`);
          }
          const detail = stderrTail || stdoutTail;
          const exitDetail = managed.exited
            ? ` (exited with code ${managed.exitCode ?? 'null'}, signal ${managed.signal ?? 'null'})`
            : '';
          throw new Error(
            `Server failed to start within ${timeout}ms${exitDetail}. URL: ${url}, Command: ${command}${detail ? `\n${detail}` : ''}`,
          );
        }

        return { started: true, url, reused: false };
      } finally {
        if (this.activeStartAbort === startAbort) {
          this.activeStartAbort = null;
        }
      }
    });
  }

  /**
   * Polls the URL until it responds with a 2xx/3xx status.
   * Uses exponential backoff starting at 100ms.
   */
  async waitForServer(url: string, timeout: number, signal?: AbortSignal): Promise<boolean> {
    const startTime = Date.now();
    let delay = 100;
    const maxDelay = 2000;

    while (Date.now() - startTime < timeout) {
      if (signal?.aborted) {
        return false;
      }

      const running = await this.isServerRunning(url, signal);
      if (running) {
        return true;
      }
      if (signal?.aborted) {
        return false;
      }

      // Wait before next poll with exponential backoff
      await this.sleep(delay, signal);
      delay = Math.min(delay * 1.5, maxDelay);
    }

    return false;
  }

  /**
   * Stops the server process if one is running.
   * Cancels any in-flight start wait and serializes with startServer().
   */
  async stopServer(): Promise<void> {
    this.stopGeneration += 1;
    this.activeStartAbort?.abort();
    return this.runSerialized(() => this.stopServerInternal());
  }

  /**
   * Checks if a server is responding at the given URL.
   * Returns true for 2xx and 3xx status codes.
   */
  async isServerRunning(url: string, signal?: AbortSignal): Promise<boolean> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), HEAD_PROBE_TIMEOUT_MS);
    const onAbort = (): void => controller.abort();

    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeoutId);
        return false;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const status = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(HttpClientRequest.head(url));
          return response.status;
        }).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        ),
        { signal: controller.signal },
      );

      // Accept 2xx and 3xx responses as "running"
      return status >= 200 && status < 400;
    } catch {
      // A refused connection or probe timeout means not ready yet. The caller owns retries and cancellation.
      return false;
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Parses a command string into executable and arguments.
   * Handles quoted arguments.
   */
  private parseCommand(command: string): string[] {
    // Simple parsing - split on spaces but respect quotes
    const parts: string[] = [];
    let current = '';
    let inQuote = false;
    let quoteChar = '';

    for (const char of command) {
      if ((char === '"' || char === "'") && !inQuote) {
        inQuote = true;
        quoteChar = char;
      } else if (char === quoteChar && inQuote) {
        inQuote = false;
        quoteChar = '';
      } else if (char === ' ' && !inQuote) {
        if (current) {
          parts.push(current);
          current = '';
        }
      } else {
        current += char;
      }
    }

    if (current) {
      parts.push(current);
    }

    return parts;
  }

  /**
   * Helper to sleep for a given number of milliseconds.
   */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.resolve();
    }
    return Effect.runPromise(
      Effect.callback<void>((resume) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          resume(Effect.void);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resume(Effect.void);
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(() => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        });
      }),
    );
  }

  /**
   * Gets the URL of the currently managed server.
   */
  getCurrentUrl(): string | null {
    return this.currentUrl;
  }

  private runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleQueue.then(operation, operation);
    this.lifecycleQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private spawnManagedProcess(
    cmd: string,
    args: string[],
    workingDir: string,
    url: string,
    startAbort: AbortController,
  ): ManagedProcess {
    const host = this.resolveProcessHost();
    const useProcessGroup = host.platform !== 'win32';
    const proc = host.spawn(cmd, args, {
      cwd: workingDir,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: useProcessGroup,
    });

    const stdout = new OutputTail(this.maxOutputTailBytes);
    const stderr = new OutputTail(this.maxOutputTailBytes);

    this.attachPipeDrain(proc.stdout, stdout);
    this.attachPipeDrain(proc.stderr, stderr);

    const exitDeferred = Deferred.makeUnsafe<void>();
    const resolveExit = () => {
      Deferred.doneUnsafe(exitDeferred, Exit.void);
    };
    const exitPromise = Effect.runPromise(Deferred.await(exitDeferred));

    const managed: ManagedProcess = {
      proc,
      pid: proc.pid,
      url,
      stdout,
      stderr,
      useProcessGroup,
      exitPromise,
      exited: false,
      exitCode: null,
      signal: null,
    };

    const finalizeExit = (code: number | null, signal: string | null): void => {
      if (!managed.exited) {
        managed.exited = true;
        managed.exitCode = code;
        managed.signal = signal;
        resolveExit();
      }
      if (this.managedProcess === managed) {
        this.managedProcess = null;
        this.currentUrl = null;
      }
    };

    // Handle process errors and unexpected exits before waiting for readiness.
    proc.once('error', (error) => {
      const code = getSafeErrorCode(error);
      this.logger?.error?.(
        '[WebServerManager] Server process error.',
        code ? { code } : { errorKind: error instanceof Error ? 'Error' : typeof error },
      );
      finalizeExit(proc.exitCode, proc.signalCode);
      if (this.activeStartAbort === startAbort) {
        startAbort.abort();
      }
    });
    proc.once('exit', (code, signal) => {
      finalizeExit(code, signal);
      if (this.activeStartAbort === startAbort) {
        startAbort.abort();
      }
    });

    return managed;
  }

  private attachPipeDrain(stream: WebServerReadablePipe | null, tail: OutputTail): void {
    if (!stream) {
      return;
    }
    const onData = (chunk: Uint8Array | string): void => {
      tail.append(chunk);
    };
    const onError = (error: Error): void => {
      // Record pipe errors without crashing the host during teardown.
      tail.append(`\n[pipe error: ${error.message}]\n`);
    };
    stream.on('data', onData);
    stream.on('error', onError);
    stream.once('close', () => {
      stream.removeListener('data', onData);
      stream.removeListener('error', onError);
    });
  }

  private isOwnedAlive(managed: ManagedProcess): boolean {
    return !managed.exited && managed.proc.exitCode === null && managed.proc.signalCode === null;
  }

  private isValidTargetPid(pid: number | undefined): pid is number {
    const host = this.resolveProcessHost();
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== host.pid;
  }

  private async waitForExit(managed: ManagedProcess, timeoutMs: number): Promise<boolean> {
    if (!this.isOwnedAlive(managed)) {
      return true;
    }
    return Effect.runPromise(
      Effect.raceFirst(
        Effect.promise(() => managed.exitPromise).pipe(Effect.as(true)),
        Effect.sleep(timeoutMs).pipe(Effect.as(false)),
      ),
    );
  }

  private warnSignalFailure(
    target: 'process-group' | 'descendant' | 'managed-process',
    signal: WebServerProcessSignal,
    error: unknown,
  ): void {
    if (isProcessAlreadyExitedError(error)) {
      return;
    }
    const code = getSafeErrorCode(error);
    this.logger?.warn(
      `[WebServerManager] Failed to send ${signal} to ${target} during cleanup.`,
      code ? { code } : { errorKind: error instanceof Error ? 'Error' : typeof error },
    );
  }

  private signalTree(
    managed: ManagedProcess,
    pid: number | undefined,
    descendants: number[],
    signal: WebServerProcessSignal,
  ): void {
    if (!this.isOwnedAlive(managed)) {
      return;
    }

    const host = this.resolveProcessHost();
    let groupSignalled = false;
    if (managed.useProcessGroup && pid !== undefined) {
      try {
        host.kill(-pid, signal);
        groupSignalled = true;
      } catch (error) {
        // Group may not exist (e.g. mocked process or already exited); fall back to direct child signalling.
        this.warnSignalFailure('process-group', signal, error);
      }
    }

    if (!groupSignalled) {
      for (const childPid of descendants) {
        if (
          !this.isValidTargetPid(childPid) ||
          !isProcessRunning(childPid, (p, s) => host.kill(p, s as WebServerProcessSignal | 0))
        ) {
          continue;
        }
        try {
          host.kill(childPid, signal);
        } catch (error) {
          // Process may have already exited; continue signalling remaining descendants and direct child.
          this.warnSignalFailure('descendant', signal, error);
        }
      }
      try {
        managed.proc.kill(signal);
      } catch (error) {
        // Process may have already exited.
        this.warnSignalFailure('managed-process', signal, error);
      }
    }
  }

  private async stopServerInternal(target?: ManagedProcess): Promise<void> {
    const managed = target ?? this.managedProcess;
    if (!managed) {
      return;
    }

    if (this.managedProcess === managed) {
      this.managedProcess = null;
      this.currentUrl = null;
    }

    if (!this.isOwnedAlive(managed)) {
      return;
    }

    const pid = this.isValidTargetPid(managed.pid) ? managed.pid : undefined;
    // Snapshot descendants only while our direct child is confirmed alive.
    const descendants = pid !== undefined ? await getDescendantPids(pid) : [];
    if (!this.isOwnedAlive(managed)) {
      return;
    }

    // Try graceful shutdown first
    this.signalTree(managed, pid, descendants, 'SIGTERM');

    const exitedGracefully = await this.waitForExit(managed, this.stopGracePeriodMs);
    if (exitedGracefully || !this.isOwnedAlive(managed)) {
      return;
    }

    // Force kill survivors after grace period
    this.signalTree(managed, pid, descendants, 'SIGKILL');
    await this.waitForExit(managed, FORCE_KILL_WAIT_MS);
  }

  /**
   * Synchronous cleanup for process exit handlers.
   */
  private cleanupSync(): void {
    const managed = this.managedProcess;
    if (!managed) {
      return;
    }

    this.managedProcess = null;
    this.currentUrl = null;

    if (!this.isOwnedAlive(managed)) {
      return;
    }

    const host = this.resolveProcessHost();
    const pid = this.isValidTargetPid(managed.pid) ? managed.pid : undefined;
    if (managed.useProcessGroup && pid !== undefined) {
      try {
        host.kill(-pid, 'SIGKILL');
        return;
      } catch (error) {
        // Fall through to direct child kill if group signalling fails.
        this.warnSignalFailure('process-group', 'SIGKILL', error);
      }
    }
    try {
      managed.proc.kill('SIGKILL');
    } catch (error) {
      // Process might already be dead.
      this.warnSignalFailure('managed-process', 'SIGKILL', error);
    }
  }
}
