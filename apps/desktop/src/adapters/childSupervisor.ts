import type { ChildProcess } from 'node:child_process';

import { nextSupervisedRestart, type RestartPolicy } from '@agimon-ai/po-host-node/restartPolicy';
import { Duration, Effect } from 'effect';

import type { HubChildName, HubChildState, HubSupervision } from '../types/hub';

const STOP_TIMEOUT_MS = 10_000;
const KILL_TIMEOUT_MS = 2_000;
const PROBE_INTERVAL_MS = 10_000;
const PROBE_TIMEOUT_MS = 3_000;
const MISSED_PROBE_LIMIT = 3;

export interface ChildSupervisorOptions extends HubSupervision {
  name: HubChildName;
  /** Name used in notices and errors, such as "headless server". */
  label: string;
  url: string;
  /** The hub's lifetime: once aborted, nothing restarts and every wait ends. */
  signal: AbortSignal;
  restartPolicy: RestartPolicy;
  spawn: () => ChildProcess;
  /** Connects a fresh child's output and IPC bridges. */
  attach: (child: ChildProcess) => void;
  /** Resolves once the child serves; rejects when the signal aborts or the deadline passes. */
  waitUntilReady: (signal: AbortSignal, restarted: boolean) => Promise<void>;
  isAlive: (signal: AbortSignal) => Promise<boolean>;
  /** The child failed before `supervise`; the hub gives up instead of restarting it. */
  onStartupFailure: (error: Error) => void;
  /** A supervised child failed, before its restart is scheduled. */
  onDown?: () => void;
  onNotice: (message: string) => void;
}

export interface ChildSupervisor {
  child: () => ChildProcess | undefined;
  start: () => Promise<void>;
  /** Hands the started child over to health probes and automatic restarts. */
  supervise: () => void;
  /** Runs the next health probe now. */
  recheck: () => void;
  /** Ends the current child. Abort the hub's lifetime first, or its exit counts as a crash. */
  stop: () => Promise<void>;
}

/** One spawned process. Its signal aborts when it fails, so its late events and probes change nothing. */
interface Generation {
  id: number;
  over: AbortController;
  signal: AbortSignal;
  child?: ChildProcess;
  stopped?: Promise<boolean>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Resolves true after the delay, or false as soon as the signal aborts. */
export function pause(delayMs: number, signal: AbortSignal): Promise<boolean> {
  return Effect.runPromise(Effect.sleep(Duration.millis(delayMs)), { signal }).then(
    () => true,
    () => false,
  );
}

/** Ends a child, escalating from SIGTERM to SIGKILL. Resolves false when its exit was never seen. */
function stopChild(child: ChildProcess): Promise<boolean> {
  // A child without a pid never started, so it has no exit to wait for.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return Effect.runPromise(
    Effect.callback<boolean>((resume) => {
      const onExit = (): void => {
        clearTimeout(timer);
        resume(Effect.succeed(true));
      };
      let timer = setTimeout(() => {
        timer = setTimeout(() => {
          child.off('exit', onExit);
          resume(Effect.succeed(false));
        }, KILL_TIMEOUT_MS);
        child.kill('SIGKILL');
      }, STOP_TIMEOUT_MS);
      child.once('exit', onExit);
      child.kill('SIGTERM');
    }),
  );
}

/** Keeps one hub child running: it restarts on exit, spawn failure or missed health checks, within the restart policy. */
export function createChildSupervisor(options: ChildSupervisorOptions): ChildSupervisor {
  const { label, signal, onNotice } = options;
  const probeIntervalMs = options.probeIntervalMs ?? PROBE_INTERVAL_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const missedProbeLimit = options.missedProbeLimit ?? MISSED_PROBE_LIMIT;
  let current: Generation | undefined;
  let supervising = false;
  let crashes: number[] = [];
  let recycles: number[] = [];
  let wake = new AbortController();

  const report = (generation: Generation, state: HubChildState, reason?: string): void =>
    options.onState?.({
      child: options.name,
      state,
      generation: generation.id,
      ...(reason === undefined ? {} : { reason }),
    });

  const stopGeneration = (generation: Generation): Promise<boolean> =>
    (generation.stopped ??= generation.child === undefined ? Promise.resolve(true) : stopChild(generation.child));

  const degrade = (generation: Generation, reason: string): void => {
    report(generation, 'Degraded', reason);
    onNotice(`${label} ${reason}; not restarting it again`);
  };

  const fail = (generation: Generation, exitCode: number | null, reason: string): void => {
    if (generation.signal.aborted) return;
    const error = new Error(`The ${label} process ${reason}.`);
    generation.over.abort(error);
    if (!supervising) {
      options.onStartupFailure(error);
      return;
    }
    options.onDown?.();
    const decision = nextSupervisedRestart(exitCode, { crashes, recycles }, Date.now(), options.restartPolicy);
    ({ crashes, recycles } = decision);
    if (decision.stop) {
      degrade(generation, `${decision.reason === 'recycle-loop' ? 'keeps recycling' : 'keeps failing'} (${reason})`);
      void stopGeneration(generation);
      return;
    }
    report(generation, 'Restarting', reason);
    onNotice(`${label} ${decision.kind === 'recycle' ? 'recycled' : reason}; restarting it`);
    void restart(generation, decision.delayMs);
  };

  const launch = (): Generation => {
    const over = new AbortController();
    const generation: Generation = {
      id: (current?.id ?? 0) + 1,
      over,
      signal: AbortSignal.any([signal, over.signal]),
    };
    current = generation;
    report(generation, 'Starting');
    try {
      const child = options.spawn();
      generation.child = child;
      child.on('error', (error) => {
        // Node also reports failed signals and IPC sends here. Only a child without a pid never started.
        if (child.pid === undefined) fail(generation, null, `could not start (${error.message})`);
        else onNotice(`${label} process error: ${error.message}`);
      });
      child.once('exit', (code, exitSignal) =>
        fail(generation, code, `exited (code ${String(code)}, signal ${String(exitSignal)})`),
      );
      options.attach(child);
    } catch (error) {
      fail(generation, null, `could not start (${messageOf(error)})`);
    }
    return generation;
  };

  const restart = async (failed: Generation, delayMs: number): Promise<void> => {
    if (!(await pause(delayMs, signal))) return;
    // Every generation binds the same port, so the old process must be gone first.
    const exited = await stopGeneration(failed);
    if (signal.aborted) return;
    if (!exited) {
      degrade(failed, 'did not exit when stopped');
      return;
    }
    const generation = launch();
    try {
      await options.waitUntilReady(generation.signal, true);
    } catch (error) {
      fail(generation, null, `did not become ready (${messageOf(error)})`);
      return;
    }
    if (generation.signal.aborted) return;
    report(generation, 'Healthy');
    onNotice(`${label} serving at ${options.url}`);
    void watch(generation);
  };

  const watch = async (generation: Generation): Promise<void> => {
    let missed = 0;
    while (true) {
      await pause(probeIntervalMs, AbortSignal.any([generation.signal, wake.signal]));
      if (generation.signal.aborted) return;
      const alive = await options
        .isAlive(AbortSignal.any([generation.signal, AbortSignal.timeout(probeTimeoutMs)]))
        .catch(() => false);
      if (generation.signal.aborted) return;
      if (alive) {
        if (missed > 0) report(generation, 'Healthy');
        missed = 0;
        continue;
      }
      missed += 1;
      if (missed >= missedProbeLimit) {
        fail(generation, null, 'stopped answering health checks');
        return;
      }
      if (missed === 1) report(generation, 'Suspect', 'missed a health check');
    }
  };

  return {
    child: () => current?.child,
    start: async () => {
      const generation = launch();
      await options.waitUntilReady(generation.signal, false);
      generation.signal.throwIfAborted();
      report(generation, 'Healthy');
    },
    supervise: () => {
      supervising = true;
      if (current !== undefined) void watch(current);
    },
    recheck: () => {
      wake.abort();
      wake = new AbortController();
    },
    stop: async () => {
      if (current !== undefined && !(await stopGeneration(current))) onNotice(`${label} did not exit when stopped`);
    },
  };
}
