import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import {
  OBSERVE_SESSIONS_FLAG,
  OBSERVER_TIMEOUT_MS,
  SOCKET_MODE,
  SOCKET_NAME,
  SOCKET_PATH_LIMIT,
} from '../../constants/lifeline';
import type { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerBoundaryFailure } from '../../models/runnerBoundaryFailure';
import type { ILifeline, LifelineAdmission, LifelineWatch } from '../../types/lifeline';
import type { RunnerEffects } from '../runnerEffects';
import type { IRunnerPaths } from '../runnerPaths/type';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  type RunnerExtendedRawProcess,
  type RunnerHostPlatform,
  type RunnerLifelineServer,
} from '../runnerPlatform';
import { runtimeEntry } from '../runnerSupervisor';

/** Session lifeline and external cleanup observer. */

export class NodeLifeline implements ILifeline {
  private server: RunnerLifelineServer | undefined;
  private target: string | undefined;
  private ownerGeneration: string | undefined;
  /** Started for this lifeline alone when no shared observer was given, and closed with it. */
  private ownObserver: LifelineObserver | undefined;

  /** Without `environment` nothing observes the lifeline; `observer` is shared by every session of this owner. */
  constructor(
    private readonly paths: IRunnerPaths,
    private readonly environment?: Readonly<Record<string, string | undefined>>,
    private readonly observer?: LifelineObserver,
    private readonly platform?: RunnerHostPlatform,
    private readonly effects?: RunnerEffects,
  ) {}

  async arm(sessionId: string): Promise<string | undefined> {
    if (this.target) return this.target;
    const host = requireRunnerHostPlatform(this.platform, 'NodeLifeline');
    try {
      await this.paths.ensureDirectories(sessionId);
      const generation = crypto.randomUUID();
      const marker = host.path.join(this.paths.stateDirectory(sessionId), '.owner');
      if (host.fs.writeFileWithOptions) {
        getOrThrow(await host.fs.writeFileWithOptions(marker, generation, { mode: SOCKET_MODE }, BACKGROUND_CONTEXT));
      } else {
        getOrThrow(await host.fs.writeFile(marker, generation, BACKGROUND_CONTEXT));
        if (host.fs.setMode) getOrThrow(await host.fs.setMode(marker, SOCKET_MODE, BACKGROUND_CONTEXT));
      }
      this.ownerGeneration = generation;
      const socketPath = this.socketPath(host, sessionId, generation);
      // A socket left behind by a SIGKILLed predecessor refuses connections, never accepts them.
      if (socketPath) getOrThrow(await host.fs.remove(socketPath, { force: true }, BACKGROUND_CONTEXT));
      if (!host.hostNetwork?.createLifelineServer) {
        throw new Error('NodeLifeline requires hostNetwork.createLifelineServer.');
      }
      const server = await host.hostNetwork.createLifelineServer({
        ...(socketPath ? { path: socketPath } : {}),
        onError: (error: Error) => emitRunnerWarning(host, `po-runner lifeline failed: ${error.message}`),
      });
      this.server = server;
      if (socketPath && host.fs.setMode) {
        getOrThrow(await host.fs.setMode(socketPath, SOCKET_MODE, BACKGROUND_CONTEXT));
      }
      const target = server.address;
      this.target = target;
      if (this.environment !== undefined) {
        const observer =
          this.observer ?? (this.ownObserver ??= new LifelineObserver(this.environment, host, this.effects));
        await observer.watch({
          sessionId,
          target,
          repository: await this.paths.repositoryPath(),
          ownerPid: host.hostProcess.pid,
          generation,
          marker,
          environment: this.environment,
        });
      }
      return target;
    } catch (error) {
      await this.dispose();
      // Runners stay unwatched rather than unlaunchable, so a session without a
      // lifeline degrades to running them unsupervised instead of failing.
      emitRunnerWarning(host, `Could not arm the po-runner lifeline: ${String(error)}`);
      return undefined;
    }
  }

  path(): string | undefined {
    return this.target;
  }

  forget(): Promise<void> | void {
    if (this.ownerGeneration) return (this.observer ?? this.ownObserver)?.forget(this.ownerGeneration);
  }

  generation(): string | undefined {
    return this.ownerGeneration;
  }

  async dispose(): Promise<void> {
    const ownObserver = this.ownObserver;
    this.ownObserver = undefined;
    let closeError: unknown;
    if (ownObserver) {
      try {
        await ownObserver.close();
      } catch (error) {
        closeError = error;
      }
    }
    if (this.server) {
      try {
        this.server.close();
      } catch (error) {
        emitRunnerWarning(this.platform, `Could not close the po-runner lifeline: ${String(error)}`);
      }
      this.server = undefined;
    }
    const target = this.target;
    this.target = undefined;
    if (target && !target.startsWith('tcp://') && this.platform) {
      const removed = await this.platform.fs.remove(target, { force: true }, BACKGROUND_CONTEXT);
      if (!removed.ok && removed.error.code !== 'not_found') {
        emitRunnerWarning(this.platform, `Could not remove the po-runner lifeline: ${removed.error.message}`);
      }
    }
    if (closeError !== undefined) throw closeError;
  }

  /** The socket must never escape the admitted session temp directory. */
  private socketPath(host: RunnerHostPlatform, sessionId: string, generation: string): string {
    const target = host.path.join(this.paths.stateDirectory(sessionId), `${generation.slice(0, 8)}-${SOCKET_NAME}`);
    if (new TextEncoder().encode(target).byteLength > SOCKET_PATH_LIMIT) {
      return ''; // Bind loopback instead of writing a socket outside the session.
    }
    return target;
  }
}

/**
 * One detached process that cleans up after every session of this owner, SIGKILL included.
 *
 * Sessions share it rather than each starting their own: an idle observer costs a whole Node
 * process, and it only waits on sockets. Each armed lifeline is sent to it over IPC and
 * confirmed once it is connected. Neither the process nor its channel keeps the owner alive.
 */
export class LifelineObserver {
  /** One child at a time: set from spawn until that child exits. */
  private starting: Promise<RunnerExtendedRawProcess> | undefined;
  private child: RunnerExtendedRawProcess | undefined;
  private abortStartup: (() => void) | undefined;
  private closed = false;
  private readonly admissions = new Map<string, (error?: Error) => void>();
  /** `environment` is the observer process's own; each watch carries its session's. */
  constructor(
    private readonly environment: Readonly<Record<string, string | undefined>>,
    private readonly platform?: RunnerHostPlatform,
    private readonly effects?: RunnerEffects,
  ) {}

  /** Resolves once the observer holds the lifeline, so an owner death from then on is cleaned up. */
  async watch(watch: LifelineWatch): Promise<void> {
    const child = await this.start();
    const effects = this.effects;
    if (!effects) throw new Error('LifelineObserver requires a Runner scope.');
    await effects
      .run(
        Effect.callback<void, RunnerBoundaryFailure>((resume) => {
          const timeout = setTimeout(
            () => settle(new Error('Runner observer admission timed out')),
            OBSERVER_TIMEOUT_MS,
          );
          const settle = (error?: Error): void => {
            clearTimeout(timeout);
            this.admissions.delete(watch.generation);
            if (error) resume(Effect.fail(runnerBoundaryFailure(error)));
            else resume(Effect.void);
          };
          this.admissions.set(watch.generation, settle);
          if (!child.send) {
            settle(new Error('Runner observer IPC channel is unavailable'));
            return;
          }
          child.send(watch, (error) => {
            if (error) settle(error);
          });
          return Effect.sync(() => {
            clearTimeout(timeout);
            this.admissions.delete(watch.generation);
          });
        }),
      )
      .catch(rethrowRunnerCause);
  }

  /** The observer exits once every lifeline it still holds has closed and been cleaned up. */
  async close(): Promise<void> {
    this.closed = true;
    for (const settle of this.admissions.values()) settle(new Error('Runner observer is closed'));
    const abortStartup = this.abortStartup;
    this.abortStartup = undefined;
    abortStartup?.();
    const child = this.child;
    if (child) {
      this.child = undefined;
      this.starting = undefined;
      if (child.connected) child.disconnect?.();
      return;
    }
    const starting = this.starting;
    if (!starting) return;
    let started: RunnerExtendedRawProcess;
    try {
      started = await starting;
    } catch {
      // Startup failure was already reported to the caller of watch().
      return;
    }
    if (this.starting === starting) this.starting = undefined;
    if (this.child === started) this.child = undefined;
    if (started.connected) started.disconnect?.();
  }

  async forget(generation: string): Promise<void> {
    if (this.closed) return;
    let child = this.child;
    if (!child) {
      const starting = this.starting;
      if (!starting) return;
      try {
        child = await starting;
      } catch {
        // Startup failure was already reported to the caller of watch().
        return;
      }
      if (this.closed) return;
    }
    if (!child.connected || !child.send) return;
    const effects = this.effects;
    if (!effects) throw new Error('LifelineObserver requires a Runner scope.');
    await effects
      .run(
        Effect.callback<void, RunnerBoundaryFailure>((resume) => {
          try {
            child.send?.({ forget: generation }, (error) => {
              if (error) resume(Effect.fail(runnerBoundaryFailure(error)));
              else resume(Effect.void);
            });
          } catch (error) {
            resume(Effect.fail(runnerBoundaryFailure(error)));
          }
        }),
      )
      .catch(rethrowRunnerCause);
  }

  private start(): Promise<RunnerExtendedRawProcess> {
    if (this.closed) return Promise.reject(new Error('Runner observer is closed'));
    this.starting ??= this.spawn().catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    });
    return this.starting;
  }

  private async spawn(): Promise<RunnerExtendedRawProcess> {
    const host = requireRunnerHostPlatform(this.platform, 'LifelineObserver');
    const spawnExtended = host.hostRuntime.spawnExtendedProcess;
    const execPath = host.hostProcess.execPath;
    if (!spawnExtended || !execPath) {
      throw new Error('LifelineObserver requires hostRuntime.spawnExtendedProcess and hostProcess.execPath.');
    }
    const entry = await runtimeEntry('runnerHost', undefined, host);
    if (this.closed) throw new Error('Runner observer is closed');
    const child = spawnExtended(execPath, [entry, OBSERVE_SESSIONS_FLAG], {
      env: this.environment,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
      ipc: true,
    });
    if (!child.send) {
      child.kill();
      throw new Error('Runner observer IPC channel is unavailable');
    }
    if (this.closed) {
      if (child.connected) child.disconnect?.();
      child.kill();
      throw new Error('Runner observer is closed');
    }
    const effects = this.effects;
    if (!effects) throw new Error('LifelineObserver requires a Runner scope.');
    await effects
      .run(
        Effect.callback<void, RunnerBoundaryFailure>((resume) => {
          const timeout = setTimeout(() => {
            this.abortStartup = undefined;
            child.kill();
            resume(Effect.fail(runnerBoundaryFailure(new Error('Runner observer startup timed out'))));
          }, OBSERVER_TIMEOUT_MS);
          const fail = (error: Error): void => {
            clearTimeout(timeout);
            this.abortStartup = undefined;
            resume(Effect.fail(runnerBoundaryFailure(error)));
          };
          this.abortStartup = () => {
            clearTimeout(timeout);
            this.abortStartup = undefined;
            if (child.connected) child.disconnect?.();
            child.kill();
            resume(Effect.fail(runnerBoundaryFailure(new Error('Runner observer is closed'))));
          };
          child.on('error', (error) => {
            fail(error);
            emitRunnerWarning(host, `po-runner observer failed: ${error.message}`);
          });
          child.once('exit', () => {
            fail(new Error('Runner observer exited before admission'));
            // A dead observer fails what it was admitting, and the next arm starts a fresh one.
            this.starting = undefined;
            if (this.child === child) this.child = undefined;
            for (const settle of this.admissions.values()) settle(new Error('Runner observer exited'));
          });
          child.on('message', (message: unknown) => {
            if (message === 'ready') {
              clearTimeout(timeout);
              this.abortStartup = undefined;
              resume(Effect.void);
              return;
            }
            const admission = message as Partial<LifelineAdmission> | null;
            const settle =
              typeof admission?.generation === 'string' ? this.admissions.get(admission.generation) : undefined;
            settle?.(typeof admission?.error === 'string' ? new Error(admission.error) : undefined);
          });
          return Effect.sync(() => {
            clearTimeout(timeout);
            this.abortStartup = undefined;
          });
        }),
      )
      .catch(rethrowRunnerCause);
    // The observer must never be the reason the owner stays alive.
    child.unref?.();
    child.unrefChannel?.();
    if (this.closed) {
      if (child.connected) child.disconnect?.();
    } else {
      this.child = child;
    }
    return child;
  }
}
