import {
  DEFAULT_RESTART_POLICY,
  nextSupervisedRestart,
  RECYCLE_EXIT_CODE,
  type RestartPolicy,
} from '@agimon-ai/po-cli/shared';
import { Effect, type Path } from 'effect';
import { Hex } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
export {
  nextRestart,
  nextSupervisedRestart,
  RECYCLE_EXIT_CODE,
  type RestartPolicy,
  type SupervisedRestartDecision,
  type SupervisedRestartState,
} from '@agimon-ai/po-cli/shared';

import { HEADLESS_COMMAND_ENV, headlessArguments, headlessEndpoint } from '../services/headlessLaunch';
import { defaultWebLogger } from '../types/logger';
import type { OrgPluginLibraryIpcChild } from './orgPluginLibraryBridge';

const PROBE_TIMEOUT_MS = 500;
const PROBE_INTERVAL_MS = 250;
const READY_TIMEOUT_MS = 10 * 60_000;
const STOP_TIMEOUT_MS = 27_000;
const HEALTH_PROBE_INTERVAL_MS = 10_000;
const HEALTH_PROBE_TIMEOUT_MS = 3_000;
const HEALTH_PROBE_FAILURE_THRESHOLD = 3;
const TOKEN_DIR_PREFIX = 'po-web-';
const OWNER_PID_FILE = 'owner-pid';

export type HeadlessWorkerState = 'Starting' | 'Ready' | 'Suspect' | 'Draining' | 'Restarting' | 'Degraded';

export interface HeadlessHealthSnapshot {
  state: HeadlessWorkerState;
  generation: number;
  consecutiveProbeFailures: number;
  crashesInWindow: number;
  recyclesInWindow: number;
  reason?: string;
  lastTransitionAt: number;
}

/** A headless process this presentation server started and therefore shuts down. */
export interface HeadlessProcess {
  /** Endpoint selected for this child, which may differ when the default port is occupied. */
  url: string;
  /** Credential the presentation proxy forwards to the child. */
  token: string;
  /** Current supervisor state snapshot for health and diagnostics. */
  health: () => HeadlessHealthSnapshot;
  /** Subscribe to supervisor state transitions. Returns a disposer. */
  onStateChange: (callback: (snapshot: HeadlessHealthSnapshot) => void) => () => void;
  /** Subscribe to a restarted child becoming healthy. Returns a disposer. */
  onReady: (callback: () => void) => () => void;
  close: () => Promise<void>;
}

/** Minimal spawned-child shape satisfied by Node's ChildProcess and test fakes. */
export interface HeadlessChildProcess extends OrgPluginLibraryIpcChild {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly spawnargs: readonly string[];
  kill(signal?: 'SIGTERM' | 'SIGKILL'): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'message', listener: (value: unknown) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  once(event: 'disconnect' | 'exit' | 'close', listener: () => void): unknown;
  off(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  off(event: 'message', listener: (value: unknown) => void): unknown;
  off(event: 'disconnect' | 'exit' | 'close', listener: () => void): unknown;
}

export interface HeadlessProcessFiles {
  readdir(dirPath: string): Promise<string[]>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  writeFile(filePath: string, data: string, options: { mode: number }): Promise<void>;
  rm(targetPath: string, options: { force: boolean; recursive: boolean }): Promise<void>;
  access(targetPath: string): Promise<void>;
  mkdtemp(prefix: string): Promise<string>;
  chmod(targetPath: string, mode: number): Promise<void>;
}

export interface HeadlessProcessNet {
  isListening(host: string, port: number, timeoutMs: number): Promise<boolean>;
  availablePort(host: string): Promise<number>;
  configureWorkerSockets?(port: number, signal: AbortSignal): void;
}

export interface HeadlessProcessHost {
  readonly path: Pick<Path.Path, 'join' | 'dirname'>;
  readonly tmpdir: () => string;
  readonly pid: number;
  readonly execPath: string;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly resolvePackageJson: (parentUrl: string, specifier: string) => string;
  readonly files: HeadlessProcessFiles;
  readonly net: HeadlessProcessNet;
  readonly spawn: (
    command: string,
    args: readonly string[],
    options: {
      env: Record<string, string | undefined>;
      stdio: readonly ['ignore', 'inherit', 'inherit', 'ipc'];
    },
  ) => HeadlessChildProcess;
}

export interface HeadlessProcessOptions {
  /** Host bindings supplied by the Node entrypoint or test harness. */
  readonly host: HeadlessProcessHost;
  /** Headless endpoint to occupy, already defaulted by the caller. */
  url: string;
  environment: Record<string, string | undefined>;
  /** Named environments keep a fixed endpoint rather than silently choosing an available port. */
  requirePort?: boolean;
  onNotice: (message: string) => void;
  /** Restart pacing; tests shorten it. */
  restart?: RestartPolicy;
  /** Finite readiness deadline for the initial worker launch. */
  readyTimeoutMs?: number;
  /** Finite readiness deadline for replacement worker launches (defaults to readyTimeoutMs). */
  replacementReadyTimeoutMs?: number;
  /** Interval between non-overlapping post-readiness health probes. */
  healthProbeIntervalMs?: number;
  /** Normal probe timeout. The last retry gets at least one probe interval to respond. */
  healthProbeTimeoutMs?: number;
  /** Consecutive failed post-readiness probes before recycling the worker. */
  healthProbeFailureThreshold?: number;
  /** Invoked synchronously after spawning each child (initial launch and supervised recycles) before readiness checks. */
  onSpawn?: (child: HeadlessChildProcess) => void;
  /** Optional listener for state machine transitions. */
  onStateChange?: (snapshot: HeadlessHealthSnapshot) => void;
  /** Optional abort signal to cancel startup and tear down child and token dir cleanly. */
  signal?: AbortSignal;
}

function getErrorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'unknown';
}

/**
 * Reclaims abandoned `po-web-*` token directories only after confirming via
 * `owner-pid` that the owning PID no longer exists (`ESRCH`). Never deletes by age alone.
 */
export async function reclaimAbandonedTokenDirs(
  host: HeadlessProcessHost,
  tempRoot: string = host.tmpdir(),
  onNotice: (message: string) => void = (message) => defaultWebLogger.warn(message),
): Promise<{ reclaimed: number; skipped: number }> {
  let reclaimed = 0;
  let skipped = 0;
  let entries: string[];
  try {
    entries = await host.files.readdir(tempRoot);
  } catch (error) {
    const code = getErrorCode(error);
    onNotice(`Could not scan for abandoned headless token directories (${code}).`);
    return { reclaimed, skipped };
  }
  for (const entry of entries) {
    if (!entry.startsWith(TOKEN_DIR_PREFIX)) continue;
    const directory = host.path.join(tempRoot, entry);
    let pidText: string;
    try {
      pidText = (await host.files.readFile(host.path.join(directory, OWNER_PID_FILE), 'utf8')).trim();
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') {
        onNotice('Skipped headless cleanup because the owner PID could not be read.');
      }
      skipped++;
      continue;
    }
    if (!/^[1-9][0-9]*$/u.test(pidText)) {
      skipped++;
      continue;
    }
    const ownerPid = Number.parseInt(pidText, 10);
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || ownerPid === host.pid) {
      skipped++;
      continue;
    }
    if (host.isProcessAlive(ownerPid)) {
      skipped++;
      continue;
    }
    try {
      await host.files.rm(directory, { force: true, recursive: true });
      reclaimed++;
    } catch (error) {
      skipped++;
      onNotice(`Could not remove an abandoned headless token directory (${getErrorCode(error)}); cleanup deferred.`);
    }
  }
  return { reclaimed, skipped };
}

/**
 * Locates the client-neutral entry without importing it.
 *
 * A packaged client points at its own staged artifact; a plain install resolves
 * the Po dependency this package already declares.
 */
async function resolveHeadlessEntry(
  host: HeadlessProcessHost,
  environment: Record<string, string | undefined>,
  parentUrl: string,
): Promise<string | undefined> {
  const configured = environment[HEADLESS_COMMAND_ENV];
  if (configured !== undefined && configured !== '') return configured;
  try {
    const manifest = host.resolvePackageJson(parentUrl, '@agimon-ai/po-cli/package.json');
    const entry = host.path.join(host.path.dirname(manifest), 'dist', 'bin', 'serve.mjs');
    await host.files.access(entry);
    return entry;
  } catch {
    return undefined;
  }
}

async function writeTokenFile(host: HeadlessProcessHost, token: string): Promise<{ directory: string; file: string }> {
  const directory = await host.files.mkdtemp(host.path.join(host.tmpdir(), TOKEN_DIR_PREFIX));
  const file = host.path.join(directory, 'auth-token');
  try {
    await host.files.chmod(directory, 0o700);
    await host.files.writeFile(file, token, { mode: 0o600 });
    await host.files.writeFile(host.path.join(directory, OWNER_PID_FILE), String(host.pid), { mode: 0o600 });
    return { directory, file };
  } catch (error) {
    await host.files.rm(directory, { force: true, recursive: true });
    throw error;
  }
}

// A restart and a parent shutdown can race. Join one stop for this exact spawn handle.
const stops = new WeakMap<HeadlessChildProcess, Promise<void>>();
function stopChild(child: HeadlessChildProcess, notice: (message: string) => void): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const pending = stops.get(child);
  if (pending) return pending;
  const stopped = Effect.runPromise(
    Effect.callback<boolean>((resume) => {
      const signal = (name: 'SIGTERM' | 'SIGKILL') => {
        if (child.pid !== pid || child.exitCode !== null || child.signalCode !== null) return;
        try {
          if (!child.kill(name)) notice('worker_shutdown signal_failed=' + name);
        } catch {
          notice('worker_shutdown signal_error=' + name);
        }
      };
      const escalate = setTimeout(() => {
        notice('worker_shutdown cleanup=incomplete escalation=SIGKILL pid=' + pid);
        signal('SIGKILL');
      }, STOP_TIMEOUT_MS);
      const deadline = setTimeout(() => {
        child.off('exit', exited);
        clearTimeout(escalate);
        resume(Effect.succeed(false));
      }, STOP_TIMEOUT_MS + 2_000);
      function exited() {
        clearTimeout(escalate);
        clearTimeout(deadline);
        resume(Effect.succeed(true));
      }
      // A signal error is not proof of exit. Never replace a worker on error alone.
      child.once('exit', exited);
      signal('SIGTERM');
      return Effect.sync(() => {
        child.off('exit', exited);
        clearTimeout(escalate);
        clearTimeout(deadline);
      });
    }),
  ).then((confirmed) => {
    if (!confirmed) throw new Error('worker_shutdown exit=unconfirmed pid=' + pid);
  });
  stops.set(child, stopped);
  return stopped;
}

interface WaitUntilReadyOptions {
  timeoutMs: number;
  shouldStop?: () => boolean;
  signal?: AbortSignal;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await Effect.runPromise(
    Effect.callback<void>((resume) => {
      if (signal?.aborted) {
        resume(Effect.void);
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resume(Effect.void);
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
      return Effect.sync(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
      });
    }),
  );
}

async function probeHealth(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const response = await FetchHttpClient.Fetch.defaultValue()(new URL('/api/health', url), { signal: combined });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${String(response.status)}`);
  }
  const health = (await response.json()) as { ok?: unknown; role?: unknown };
  return health.ok === true && health.role === 'hub';
}

async function waitUntilReady(
  child: HeadlessChildProcess,
  url: string,
  spawnFailure: () => Error | undefined,
  options: WaitUntilReadyOptions,
): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs;
  let lastProbeError: unknown;
  for (;;) {
    if (options.shouldStop?.() || options.signal?.aborted) return false;
    const failure = spawnFailure();
    if (failure) throw failure;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`The headless server exited before it was ready (code ${String(child.exitCode)}).`, {
        cause: lastProbeError,
      });
    }
    try {
      if (await probeHealth(url, Math.min(1_000, Math.max(100, options.timeoutMs)), options.signal)) return true;
    } catch (error) {
      if (options.shouldStop?.() || options.signal?.aborted) return false;
      // Connection failures are expected while the child is binding. Keep the latest for a terminal failure.
      lastProbeError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`The headless server did not become healthy on ${url} within ${String(options.timeoutMs)}ms.`, {
        cause: lastProbeError,
      });
    }
    await sleepWithAbort(PROBE_INTERVAL_MS, options.signal);
  }
}

/**
 * Starts the client-neutral process the browser shell needs, so `po-web`
 * is a single command.
 *
 * An occupied default endpoint belongs to someone else. Start an authenticated
 * child on an available port instead of attaching without its credential.
 */
export async function startHeadless(options: HeadlessProcessOptions): Promise<HeadlessProcess> {
  const { host } = options;
  const { host: endpointHost } = headlessEndpoint(options.url);
  let { port } = headlessEndpoint(options.url);
  if (options.requirePort && port === 0) throw new Error('Named environments require a nonzero headless port.');
  const endpoint = new URL(options.url);
  if (await host.net.isListening(endpointHost, port, PROBE_TIMEOUT_MS)) {
    if (options.requirePort) throw new Error(`${options.url} is occupied; choose another configured headless port.`);
    port = await host.net.availablePort(endpointHost);
    endpoint.port = String(port);
    options.onNotice(`${options.url} is occupied; starting a separate headless server on ${endpoint.origin}`);
  }
  const url = endpoint.origin;

  const entry = await resolveHeadlessEntry(host, options.environment, import.meta.url);
  if (entry === undefined)
    throw new Error(`Headless server not found; start one on ${options.url} or pass --headless-url.`);

  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const replacementReadyTimeoutMs = options.replacementReadyTimeoutMs ?? readyTimeoutMs;
  const healthProbeIntervalMs = options.healthProbeIntervalMs ?? HEALTH_PROBE_INTERVAL_MS;
  const healthProbeTimeoutMs = options.healthProbeTimeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
  const healthProbeFailureThreshold = Math.max(
    1,
    options.healthProbeFailureThreshold ?? HEALTH_PROBE_FAILURE_THRESHOLD,
  );

  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('Headless server startup was aborted.');
  }
  const token = Hex.encode(crypto.getRandomValues(new Uint8Array(32)));
  const { directory, file } = await writeTokenFile(host, token);
  const discard = (): Promise<void> => host.files.rm(directory, { force: true, recursive: true });
  const launch = (
    onSpawnError?: (error: Error) => void,
  ): { child: HeadlessChildProcess; failure: () => Error | undefined } => {
    const spawned = host.spawn(
      host.execPath,
      headlessArguments({ entry, port, tokenFile: file }, options.environment),
      {
        env: { ...options.environment, PO_SERVER_SUPERVISED: '1' },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      },
    );
    let spawnFailure: Error | undefined;
    spawned.on('error', (error) => {
      spawnFailure = error;
      onSpawnError?.(error);
    });
    options.onSpawn?.(spawned);
    return { child: spawned, failure: () => spawnFailure };
  };

  let started: ReturnType<typeof launch>;
  try {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Headless server startup was aborted.');
    }
    started = launch();
  } catch (error) {
    await discard();
    throw error;
  }
  let child = started.child;
  // Only terminal shutdown owns token removal. Replacements reuse this directory.
  const stopAndDiscard = async (): Promise<void> => {
    try {
      await stopChild(child, options.onNotice);
    } catch (stopError) {
      try {
        await discard();
      } catch (cleanupError) {
        throw new AggregateError([stopError, cleanupError], 'Worker exit unconfirmed and token cleanup failed');
      }
      throw stopError;
    }
    await discard();
  };
  const supervisorLifetime = new AbortController();
  try {
    host.net.configureWorkerSockets?.(port, supervisorLifetime.signal);
    const ready = await waitUntilReady(child, url, started.failure, {
      timeoutMs: readyTimeoutMs,
      signal: options.signal,
    });
    if (!ready || options.signal?.aborted) {
      throw options.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error('Headless server startup was aborted.');
    }
  } catch (error) {
    supervisorLifetime.abort();
    await stopAndDiscard();
    throw error;
  }

  options.onNotice(`headless server on ${url}`);
  const policy = options.restart ?? DEFAULT_RESTART_POLICY;
  let stopping = false;
  const readyCallbacks = new Set<() => void>();
  const stateCallbacks = new Set<(snapshot: HeadlessHealthSnapshot) => void>();
  if (options.onStateChange) stateCallbacks.add(options.onStateChange);

  let crashes: number[] = [];
  let recycles: number[] = [];
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let activeGeneration = 1;
  let failedGeneration = 0;
  let consecutiveProbeFailures = 0;
  let state: HeadlessWorkerState = 'Ready';
  let reason: string | undefined;
  let lastTransitionAt = Date.now();

  const snapshot = (): HeadlessHealthSnapshot => ({
    state,
    generation: activeGeneration,
    consecutiveProbeFailures,
    crashesInWindow: crashes.length,
    recyclesInWindow: recycles.length,
    ...(reason !== undefined ? { reason } : {}),
    lastTransitionAt,
  });

  const emitState = (nextState: HeadlessWorkerState, nextReason?: string): void => {
    state = nextState;
    reason = nextReason;
    lastTransitionAt = Date.now();
    const currentSnapshot = snapshot();
    for (const callback of stateCallbacks) callback(currentSnapshot);
  };

  const clearProbeTimer = (): void => {
    if (probeTimer !== undefined) {
      clearTimeout(probeTimer);
      probeTimer = undefined;
    }
  };

  const startHealthProbes = (generation: number): void => {
    clearProbeTimer();
    if (stopping || generation !== activeGeneration || state !== 'Ready') return;
    const scheduleNext = (): void => {
      clearProbeTimer();
      if (stopping || generation !== activeGeneration || (state !== 'Ready' && state !== 'Suspect')) return;
      probeTimer = setTimeout(() => {
        probeTimer = undefined;
        void runProbe();
      }, healthProbeIntervalMs);
    };
    const runProbe = async (): Promise<void> => {
      if (stopping || generation !== activeGeneration || (state !== 'Ready' && state !== 'Suspect')) return;
      // Give a busy worker one longer chance before interrupting every active session.
      const finalRetry = consecutiveProbeFailures > 0 && consecutiveProbeFailures + 1 >= healthProbeFailureThreshold;
      const timeoutMs = finalRetry ? Math.max(healthProbeTimeoutMs, healthProbeIntervalMs) : healthProbeTimeoutMs;
      let ok = false;
      let detail = 'invalid hub health response';
      try {
        ok = await probeHealth(url, timeoutMs, supervisorLifetime.signal);
      } catch (error) {
        if (error instanceof Error) {
          detail = error.name === 'TimeoutError' ? `timeout after ${String(timeoutMs)}ms` : error.message;
        }
      }
      if (stopping || generation !== activeGeneration || (state !== 'Ready' && state !== 'Suspect')) return;
      if (ok) {
        if (consecutiveProbeFailures > 0 || state === 'Suspect') {
          consecutiveProbeFailures = 0;
          emitState('Ready');
        }
      } else {
        consecutiveProbeFailures += 1;
        if (consecutiveProbeFailures >= healthProbeFailureThreshold) {
          handleGenerationFailure(
            generation,
            null,
            `health probe failed ${String(consecutiveProbeFailures)} consecutive times (last: ${detail})`,
          );
          return;
        }
        if (state === 'Ready') {
          emitState(
            'Suspect',
            `health probe failed (${String(consecutiveProbeFailures)}/${String(healthProbeFailureThreshold)}): ${detail}`,
          );
        }
      }
      scheduleNext();
    };
    scheduleNext();
  };

  const handleGenerationFailure = (generation: number, code: number | null, failureReason: string): void => {
    if (stopping || generation !== activeGeneration || failedGeneration === generation) return;
    failedGeneration = generation;
    clearProbeTimer();
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    const failingChild = child;
    emitState('Draining', failureReason);

    const decision = nextSupervisedRestart(code, { crashes, recycles }, Date.now(), policy);
    crashes = decision.crashes;
    recycles = decision.recycles;

    if (decision.stop) {
      const detail =
        decision.reason === 'recycle-loop'
          ? `headless server recycle loop exhausted (code ${String(code)}); entering Degraded state`
          : `headless server keeps exiting (code ${String(code)}); entering Degraded state`;
      emitState('Degraded', `${detail}: ${failureReason}`);
      options.onNotice(`${detail}; not restarting it again`);
      void stopChild(failingChild, options.onNotice).catch((error: unknown) => options.onNotice(String(error)));
      return;
    }

    emitState('Restarting', failureReason);
    options.onNotice(
      decision.kind === 'recycle'
        ? 'headless server recycled; restarting it'
        : `headless server ${failureReason}; restarting it`,
    );

    const spawnReplacement = async (): Promise<void> => {
      try {
        await stopChild(failingChild, options.onNotice);
      } catch (error) {
        options.onNotice(String(error));
        if (!stopping && generation === activeGeneration) emitState('Degraded', 'worker exit unconfirmed');
        return;
      }
      if (stopping || generation !== activeGeneration) return;
      const nextGeneration = activeGeneration + 1;
      activeGeneration = nextGeneration;
      consecutiveProbeFailures = 0;
      emitState('Starting');

      let next: ReturnType<typeof launch>;
      try {
        next = launch((error) => {
          handleGenerationFailure(nextGeneration, null, `spawn failed: ${error.message}`);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.onNotice(`headless restart failed: ${message}`);
        handleGenerationFailure(nextGeneration, null, `spawn threw: ${message}`);
        return;
      }

      child = next.child;
      supervise(next.child, nextGeneration);

      try {
        const becameReady = await waitUntilReady(next.child, url, next.failure, {
          timeoutMs: replacementReadyTimeoutMs,
          shouldStop: () => stopping || nextGeneration !== activeGeneration || child !== next.child,
          signal: supervisorLifetime.signal,
        });
        if (
          !becameReady ||
          stopping ||
          nextGeneration !== activeGeneration ||
          child !== next.child ||
          child.exitCode !== null ||
          child.signalCode !== null
        ) {
          return;
        }
        emitState('Ready');
        options.onNotice(`headless server on ${url}`);
        for (const callback of readyCallbacks) callback();
        startHealthProbes(nextGeneration);
      } catch (error) {
        if (stopping || nextGeneration !== activeGeneration || child !== next.child) return;
        const message = error instanceof Error ? error.message : String(error);
        options.onNotice(`headless restart failed: ${message}`);
        handleGenerationFailure(nextGeneration, next.child.exitCode, message);
      }
    };

    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      if (stopping || generation !== activeGeneration) return;
      void spawnReplacement();
    }, decision.delayMs);
  };

  // Same port and token file, so the presentation proxy's fixed upstream keeps working.
  const supervise = (current: HeadlessChildProcess, generation: number): void => {
    current.once('exit', (code, signal) => {
      if (stopping || generation !== activeGeneration) return;
      const detail =
        code === RECYCLE_EXIT_CODE
          ? 'deliberate recycle (exit 75)'
          : `exited (code ${String(code)}, signal ${String(signal)})`;
      handleGenerationFailure(generation, code, detail);
    });
  };

  supervise(child, activeGeneration);
  startHealthProbes(activeGeneration);

  let closePromise: Promise<void> | undefined;
  return {
    url,
    token,
    health: snapshot,
    onStateChange: (callback) => {
      if (!stopping) stateCallbacks.add(callback);
      return () => {
        stateCallbacks.delete(callback);
      };
    },
    onReady: (callback) => {
      if (!stopping) readyCallbacks.add(callback);
      return () => {
        readyCallbacks.delete(callback);
      };
    },
    close: () =>
      (closePromise ??= (async () => {
        stopping = true;
        clearProbeTimer();
        supervisorLifetime.abort();
        readyCallbacks.clear();
        if (restartTimer !== undefined) {
          clearTimeout(restartTimer);
          restartTimer = undefined;
        }
        emitState('Draining', 'closing');
        try {
          await stopAndDiscard();
        } finally {
          stateCallbacks.clear();
        }
      })()),
  };
}
