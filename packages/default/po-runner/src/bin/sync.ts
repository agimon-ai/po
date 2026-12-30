import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';

import type { PoTelemetry } from '@agimon-ai/po-core/telemetry';

import { OBSERVE_SESSIONS_FLAG } from '../constants/lifeline';
import { LIFELINE_ENV, observeSessions, watchOwner } from '../services/lifeline/client';
import type { RunnerEffects } from '../services/runnerEffects';
import type { LifelineWatch } from '../types/lifeline';
import { createNodeRunnerPlatform } from './platform';

// Everything heavier loads on first use: the observer idles for its owner's whole life and
// these imports alone would more than double its memory. A command's host loads none of it:
// the server records the runner when it completes the record from this host's exit file.

interface CommandSpec {
  command: string;
  cwd: string;
  env: Record<string, string>;
  ownerLostCleanup?: string[];
}

const POLL_MS = 10;
const FORWARDED_SIGNAL_GRACE_MS = 2_000;
const INVALID_COMMAND_SPEC_ERROR = 'invalid runner command spec';
const OWNER_LOST_EXIT = { reason: 'stopped', terminationReason: 'owner_lost', stopReason: 'owner session ended' };

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  if (argv[0] === OBSERVE_SESSIONS_FLAG) {
    observeSessions(cleanupSessions, createNodeRunnerPlatform(), process);
    return 0;
  }
  const [specPath, gatePath, exitPath] = argv;
  if (!specPath || !gatePath || !exitPath) throw new Error('runnerHost requires spec, gate, and exit paths');
  const spec = await readSpec(specPath);
  let ownerLost = false;
  let onOwnerLost = (): void => undefined;
  // Watched from before the gate: an owner that dies before opening it never will, and nothing
  // else would end that wait.
  //
  // The lifeline comes from the spec rather than this process's environment: an
  // rmux server outlives the session that started it, so its own environment can
  // still name a previous session's socket.
  const detachLifeline = watchOwner(
    () => {
      ownerLost = true;
      onOwnerLost();
    },
    spec.env[LIFELINE_ENV],
    createNodeRunnerPlatform(),
  );
  if (!(await waitForGate(gatePath, () => ownerLost))) {
    detachLifeline();
    await writeAtomic(exitPath, { code: null, signal: null, ...OWNER_LOST_EXIT });
    await cleanupOwnerSession(spec);
    return 1;
  }
  let child: ChildProcess | undefined;
  let forwardedSignal: ChildProcess['signalCode'] = null;
  let escalationTimer: ReturnType<typeof setTimeout> | undefined;
  const signalChild = (signal: NonNullable<ChildProcess['signalCode']>): void => {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  const forward = (signal: NonNullable<ChildProcess['signalCode']>): void => {
    forwardedSignal = signal;
    signalChild(signal);
    escalationTimer ??= setTimeout(() => signalChild('SIGKILL'), FORWARDED_SIGNAL_GRACE_MS);
  };
  const signals: NonNullable<ChildProcess['signalCode']>[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const signal of signals) process.on(signal, () => forward(signal));

  child = spawn(spec.command, {
    cwd: spec.cwd,
    env: spec.env,
    shell: '/bin/bash',
    stdio: 'inherit',
    detached: true,
  });
  if (ownerLost) forward('SIGTERM');

  // This process supervises the command for its whole life, so it is also the
  // right place to notice an owner that died without stopping it.
  onOwnerLost = () => forward('SIGTERM');

  try {
    const { Effect, effects, rethrowRunnerCause, runnerBoundaryFailure } = await loadSyncEffectRuntime();
    const result = await effects
      .run(
        Effect.callback<
          { code: number | null; signal: ChildProcess['signalCode'] },
          ReturnType<typeof runnerBoundaryFailure>
        >((resume) => {
          if (!child) {
            resume(Effect.fail(runnerBoundaryFailure(new Error('runner child process was not started'))));
            return;
          }
          const onError = (error: Error): void => {
            resume(Effect.fail(runnerBoundaryFailure(error)));
          };
          const onExit = (code: number | null, signal: ChildProcess['signalCode']): void => {
            resume(Effect.succeed({ code, signal: signal ?? forwardedSignal }));
          };
          child.once('error', onError);
          child.once('exit', onExit);
          return Effect.sync(() => {
            child?.off('error', onError);
            child?.off('exit', onExit);
          });
        }),
      )
      .catch(rethrowRunnerCause);
    await writeAtomic(exitPath, { ...result, ...(ownerLost ? OWNER_LOST_EXIT : {}) });
    if (ownerLost) await cleanupOwnerSession(spec);
    return result.code !== null ? result.code : result.signal ? 128 + os.constants.signals[result.signal] : 1;
  } finally {
    detachLifeline();
    if (escalationTimer) clearTimeout(escalationTimer);
  }
}

/** The backend supplies an exact kill-session argv, never a shared-server shutdown. */
async function cleanupOwnerSession(spec: CommandSpec): Promise<void> {
  const [binary, ...args] = spec.ownerLostCleanup ?? [];
  if (!binary) return;
  const { Effect, effects, rethrowRunnerCause, runnerBoundaryFailure } = await loadSyncEffectRuntime();
  await effects
    .run(
      Effect.callback<void, ReturnType<typeof runnerBoundaryFailure>>((resume) => {
        const child = execFile(binary, args, { env: spec.env, timeout: 10_000 }, (error) => {
          if (error) resume(Effect.fail(runnerBoundaryFailure(error)));
          else resume(Effect.void);
        });
        return Effect.sync(() => {
          child.kill('SIGTERM');
        });
      }),
    )
    .catch(rethrowRunnerCause);
}

async function readSpec(target: string): Promise<CommandSpec> {
  const value: unknown = JSON.parse(await fs.readFile(target, 'utf8'));
  if (typeof value !== 'object' || value === null) throw new Error(INVALID_COMMAND_SPEC_ERROR);
  const spec = value as Partial<CommandSpec>;
  if (typeof spec.command !== 'string' || typeof spec.cwd !== 'string' || !spec.env) {
    throw new Error(INVALID_COMMAND_SPEC_ERROR);
  }
  return { command: spec.command, cwd: spec.cwd, env: spec.env, ownerLostCleanup: spec.ownerLostCleanup };
}

/** False once the owner is gone, since only the owner opens the gate. */
async function waitForGate(target: string, abandoned: () => boolean): Promise<boolean> {
  while (!abandoned()) {
    try {
      await fs.access(target);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
    const { effects, sleepEffect } = await loadSyncEffectRuntime();
    await effects.run(sleepEffect(POLL_MS));
  }
  return false;
}

async function writeAtomic(target: string, value: unknown): Promise<void> {
  const temporary = `${target}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await fs.rename(temporary, target);
}

/** Loaded on the first session an owner leaves behind, then shared by every later one. */
let cleaner: Promise<(watch: LifelineWatch) => Promise<void>> | undefined;
let telemetry: Promise<PoTelemetry> | undefined;

/**
 * A separate process survives SIGKILL of the owner, even if that session has no active runners.
 * The owner cleans up each session it ends with its own shared services and removes its marker,
 * so only a session still marked with its generation is left here; the rest load nothing.
 */
async function cleanupSessions(watches: readonly LifelineWatch[]): Promise<void> {
  const failures: { watch: LifelineWatch; error: unknown }[] = [];
  // One session failing to clean up must not stop the others.
  for (const watch of watches) {
    try {
      // The same fence cleanupRunnerSession applies, checked before anything loads for it.
      if ((await readMarker(watch.marker)) !== watch.generation) continue;
      const clean = await (cleaner ??= loadCleaner());
      await clean(watch);
    } catch (error) {
      failures.push({ watch, error });
    }
  }
  const [first] = failures;
  if (!first) return;
  const log = await (telemetry ??= loadTelemetry(first.watch.environment));
  for (const { watch, error } of failures) {
    await log.recordError(
      'po_runner.observer_cleanup_failed',
      error,
      { 'session.id': watch.sessionId },
      { includeException: true },
    );
  }
  await log.flush();
  throw new AggregateError(
    failures.map(({ error }) => error),
    `Could not clean up runner sessions ${failures.map(({ watch }) => watch.sessionId).join(', ')}`,
  );
}

async function readMarker(marker: string): Promise<string | undefined> {
  try {
    return await fs.readFile(marker, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The lifeline child has no host registry authority. */
async function loadCleaner(): Promise<(watch: LifelineWatch) => Promise<void>> {
  const [{ cleanupRunnerSession }, { RunnerPaths }, { effects }] = await Promise.all([
    import('../services/runnerHost'),
    import('../services/runnerPaths'),
    loadSyncEffectRuntime(),
  ]);
  const platform = createNodeRunnerPlatform();
  return (watch) => {
    return cleanupRunnerSession({
      sessionId: watch.sessionId,
      paths: new RunnerPaths(watch.repository, watch.environment, platform, effects),
      processRegistry: undefined,
      ownerPid: watch.ownerPid,
      generation: watch.generation,
      platform,
      effects,
    });
  };
}

let syncEffectRuntime:
  | Promise<{
      Effect: (typeof import('effect'))['Effect'];
      effects: RunnerEffects;
      sleepEffect: (typeof import('../services/runnerEffects'))['sleepEffect'];
      runnerBoundaryFailure: (typeof import('../models/runnerBoundaryFailure'))['runnerBoundaryFailure'];
      rethrowRunnerCause: (typeof import('../models/runnerBoundaryFailure'))['rethrowRunnerCause'];
    }>
  | undefined;

function loadSyncEffectRuntime() {
  syncEffectRuntime ??= Promise.all([
    import('effect'),
    import('../services/runnerEffects'),
    import('../models/runnerBoundaryFailure'),
  ]).then(
    async ([
      { Effect },
      { createStandaloneRunnerEffects, sleepEffect },
      { runnerBoundaryFailure, rethrowRunnerCause },
    ]) => {
      const bound = await createStandaloneRunnerEffects();
      process.once('beforeExit', () => {
        void bound.close();
      });
      return {
        Effect,
        effects: bound.effects,
        sleepEffect,
        runnerBoundaryFailure,
        rethrowRunnerCause,
      };
    },
  );
  return syncEffectRuntime;
}

async function loadTelemetry(environment: LifelineWatch['environment']): Promise<PoTelemetry> {
  const { createRunnerTelemetry } = await import('./telemetry');
  const shared = createRunnerTelemetry({
    serviceName: 'po-runner-host',
    packageName: '@agimon-ai/po-runner',
    env: environment,
    enableLogs: true,
  });
  process.once('beforeExit', () => {
    void shared.shutdown().catch((cause: unknown) => {
      process.emitWarning(new Error('Failed to shut down runner host telemetry', { cause }));
    });
  });
  return shared;
}
