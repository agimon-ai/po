import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { Deferred, Effect } from 'effect';

import {
  GATE_MODE,
  LIVENESS_POLL_MS,
  MEMORY_BUFFER_FACTOR,
  NON_INTERACTIVE_ENV,
  TERM_GRACE_MS,
} from '../../constants/launcher';
import { PO_SESSION_ID_ENV } from '../../constants/session';
import { RunExitError } from '../../dataTypes/runExitError';
import type { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerBoundaryFailure } from '../../models/runnerBoundaryFailure';
import type { IClock } from '../../types/clock';
import type { ILauncher, LaunchRequest, RunHandle } from '../../types/launcher';
import type { ILifeline } from '../../types/lifeline';
import type { ILogFile } from '../../types/logFile';
import type { IProcessControl } from '../../types/processControl';
import type { RunnerSettings } from '../../types/runnerSettings';
import type { ExitResult, ISpawner, SpawnedProcess } from '../../types/spawner';
import { LIFELINE_ENV } from '../lifeline/client';
import { writeLogSeal } from '../logFile';
import { getResultMaxBytes, noninteractiveEnvironment } from '../runnerConfig';
import { type RunnerEffects, clockAfterEffect } from '../runnerEffects';
import type { IRunnerPaths } from '../runnerPaths/type';
import { emitRunnerWarning, requireRunnerHostPlatform, type RunnerHostPlatform } from '../runnerPlatform';
import {
  cleanupSupervisorFiles,
  NO_TERMINAL_INPUT_ENV,
  readExitMetadata,
  supervisorCommand,
  supervisorPaths,
  writeCommandSpec,
} from '../runnerSupervisor';

/**
 * Prompts belong on a screen, not in a log file, so `CI` stays set.
 *
 * Colour is kept: the log is replayed into the transcript, and the scrub keeps
 * SGR while still removing the cursor moves that made raw output unreadable.
 */
/** In-memory output is a multiple of the result ceiling; the log holds the rest. */

export class Launcher implements ILauncher {
  constructor(
    private readonly spawner: ISpawner,
    private readonly processControl: IProcessControl,
    private readonly logFile: ILogFile,
    private readonly clock: IClock,
    private readonly paths: IRunnerPaths,
    private readonly lifeline?: ILifeline,
    private readonly environment?: Readonly<Record<string, string | undefined>>,
    private readonly settings?: RunnerSettings,
    private readonly platform?: RunnerHostPlatform,
    private readonly effects?: RunnerEffects,
  ) {}

  async launch(request: LaunchRequest): Promise<RunHandle> {
    const host = requireRunnerHostPlatform(this.platform, 'Launcher');
    const effects = this.effects;
    if (!effects) throw new Error('Launcher requires a Runner scope.');
    const sourceEnvironment = this.environment ?? host.hostRuntime.environment ?? {};
    await this.paths.ensureDirectories(request.sessionId);
    const supervisor = supervisorPaths(this.paths.stateDirectory(request.sessionId), request.id, host);
    await cleanupSupervisorFiles(supervisor, { clearSeal: true }, host);
    const writer = await this.logFile.open(request.id);
    const memoryLimit = getResultMaxBytes(sourceEnvironment, this.settings) * MEMORY_BUFFER_FACTOR;

    let buffer = '';
    let buffering = true;
    let settled = false;
    const completion = Deferred.makeUnsafe<ExitResult, RunnerBoundaryFailure>();
    const resolveCompletion = (result: ExitResult) => Deferred.doneUnsafe(completion, Effect.succeed(result));
    const rejectCompletion = (error: RunExitError) =>
      Deferred.doneUnsafe(completion, Effect.fail(runnerBoundaryFailure(error)));

    const { [LIFELINE_ENV]: _inheritedLifeline, ...environment } = sourceEnvironment;
    const env = {
      ...environment,
      ...request.env,
      ...NON_INTERACTIVE_ENV,
      ...noninteractiveEnvironment({ ...environment, ...request.env }, request.workerLimit),
      ...NO_TERMINAL_INPUT_ENV,
      [PO_SESSION_ID_ENV]: request.sessionId,
      [LIFELINE_ENV]: this.lifeline?.path(),
    };
    let child: SpawnedProcess;
    try {
      await writeCommandSpec(supervisor.spec, { command: request.command, cwd: request.cwd, env: defined(env) }, host);
      const command = await supervisorCommand(supervisor, host);
      child = this.spawner.spawn({
        // runnerHost supervises the command and kills its group if the owner dies.
        command,
        cwd: request.cwd,
        env,
        detached: true,
      });
    } catch (error) {
      await writer.close().catch((closeError: unknown) => emitRunnerWarning(host, String(closeError)));
      await cleanupSupervisorFiles(supervisor, undefined, host);
      throw error;
    }

    let failure: Error | undefined;
    const failLaunch = (error: unknown): void => {
      if (settled || failure) return;
      failure = error instanceof Error ? error : new Error(String(error));
      try {
        child.kill('SIGTERM');
      } catch (killError) {
        emitRunnerWarning(host, `Could not stop runner after supervision failure: ${String(killError)}`);
      }
    };
    // Deferred retains the outcome without rejecting before the caller awaits completion().
    const onOutput = async (chunk: string): Promise<void> => {
      if (settled || failure) return;
      try {
        const pending = writer.append(chunk);
        if (buffering) {
          buffer += chunk;
          if (buffer.length > memoryLimit) buffer = buffer.slice(-memoryLimit);
        }
        await pending;
      } catch (error) {
        failLaunch(error);
      }
    };
    if (child.onOutputAwaited) child.onOutputAwaited(onOutput);
    else child.onOutput((chunk) => void onOutput(chunk));

    const finish = async (result: ExitResult): Promise<void> => {
      if (settled) return;
      settled = true;
      request.onProcessExit?.();
      try {
        await writer.close();
        if (!failure && !result.outputIncomplete) {
          await writeLogSeal(
            supervisor.logDone,
            { log: { bytes: writer.size(), generation: writer.generation } },
            host,
          ).catch((error: unknown) => {
            // A seal failure makes the output incomplete, not the process outcome.
            emitRunnerWarning(host, `Could not seal runner output: ${String(error)}`);
          });
        }
        // The supervisor's sidecar preserves the original signal.
        const outcome = (await readExitMetadata(supervisor.exit, host)) ?? result;
        await cleanupSupervisorFiles(supervisor, undefined, host);
        if (failure) rejectCompletion(new RunExitError({ cause: failure }));
        else resolveCompletion(outcome);
      } catch (error) {
        await cleanupSupervisorFiles(supervisor, undefined, host);
        rejectCompletion(new RunExitError({ cause: failure ?? error }));
      }
    };
    child.onExit(finish);
    child.onError((error) => {
      failLaunch(error);
      if (child.pid === undefined || !this.processControl.isAlive(child.pid)) void finish({ code: null, signal: null });
    });

    // The launcher must never hold the pi process open on a runner's behalf.
    child.unref();

    let startError: Error | undefined;
    if (child.pid !== undefined) {
      try {
        await request.beforeStart?.(child.pid);
        if (failure) throw failure;
        if (host.fs.writeFileWithOptions) {
          getOrThrow(await host.fs.writeFileWithOptions(supervisor.gate, '', { mode: GATE_MODE }, BACKGROUND_CONTEXT));
        } else {
          getOrThrow(await host.fs.writeFile(supervisor.gate, '', BACKGROUND_CONTEXT));
          if (host.fs.setMode) getOrThrow(await host.fs.setMode(supervisor.gate, GATE_MODE, BACKGROUND_CONTEXT));
        }
      } catch (error) {
        startError = error instanceof Error ? error : new Error(String(error));
        failLaunch(startError);
      }
    }

    const stop = async (): Promise<boolean> => (child.pid === undefined ? false : this.stop(child.pid));

    return {
      id: request.id,
      name: request.name,
      pid: child.pid,
      ...(startError ? { startError } : {}),
      logPath: writer.path,
      backend: 'native',
      output: async () => buffer,
      completion: () => effects.run(Deferred.await(completion)).catch(rethrowRunnerCause),
      detach: () => {
        buffering = false;
        buffer = '';
      },
      stop,
    };
  }

  async stop(pid: number): Promise<boolean> {
    if (!this.processControl.isAlive(pid)) return false;

    this.processControl.signalGroup(pid, 'SIGTERM');
    const deadline = this.clock.now() + TERM_GRACE_MS;
    while (this.clock.now() < deadline) {
      if (!this.processControl.isAlive(pid)) return true;
      await this.sleep(LIVENESS_POLL_MS);
    }

    // runnerHost escalates against its own child group. Killing the supervisor here
    // could orphan that group and make its attached permit appear free.
    return !this.processControl.isAlive(pid);
  }

  private sleep(ms: number): Promise<void> {
    if (!this.effects) return Promise.reject(new Error('Launcher timers require a Runner scope.'));
    return this.effects.run(clockAfterEffect(this.clock, ms));
  }
}

/** The spec is JSON, which has no way to carry an unset variable. */
function defined(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
