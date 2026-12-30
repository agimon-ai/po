import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { type Pane, RMUX, type Rmux } from '@rmux/sdk';
import { Effect, Option } from 'effect';

import {
  EXECUTABLE_BITS,
  EXECUTABLE_MODE,
  LOG_DRAIN_POLL_MS,
  LOG_DRAIN_TIMEOUT_MS,
  NON_INTERACTIVE_ENV,
  OWNED_TARGET_PATTERN,
  PANE_PID_FORMAT,
  PANE_PROBE_MAX_MS,
  PANE_STATE_FORMAT,
  POLL_MS,
  RMUX_BINARY_ENV,
  SESSION_PREFIX,
  SOCKET_HASH_LENGTH,
  STOP_CLOSE_TIMEOUT_MS,
  STOP_GRACE_MS,
  VENDOR_DIRECTORY,
} from '../../constants/rmuxBackend';
import type { RunHandle } from '../../types/launcher';
import type { ILifeline } from '../../types/lifeline';
import type { PtyRun } from '../../types/ptyHost';
import type { IRmuxBackend, RmuxLaunchRequest } from '../../types/rmuxBackend';
import type { RunnerSettings } from '../../types/runnerSettings';
import type { ExitResult } from '../../types/spawner';
import { LIFELINE_ENV } from '../lifeline/client';
import { createMuxTail } from '../logTail';
import { NodeProcessControl } from '../processControl';
import { getLogMaxBytes, getResultMaxBytes, noninteractiveEnvironment } from '../runnerConfig';
import { type RunnerEffects, sleepEffect } from '../runnerEffects';
import type { IRunnerPaths } from '../runnerPaths/type';
import {
  emitRunnerWarning,
  requireRunnerHostPlatform,
  tryResolveRunnerHostPlatformFromEffects,
  type RunnerHostPlatform,
} from '../runnerPlatform';
import {
  cleanupSupervisorFiles,
  createSupervisorMonitors,
  releasePermitAfterMuxExit,
  type CommandSpec,
  NO_TERMINAL_INPUT_ENV,
  readExitMetadata,
  runtimeEntry,
  shellJoin,
  type SupervisorPaths,
  supervisorPaths,
  watchForFile,
  writeCommandSpec,
} from '../runnerSupervisor';

/** Pane liveness, its exit status, and whether the session still exists, in one read. */
const PACKAGE_BY_PLATFORM: Readonly<Record<string, string>> = {
  'darwin-arm64': '@agimon-ai/po-runner-rmux-darwin-arm64',
  'darwin-x64': '@agimon-ai/po-runner-rmux-darwin-x64',
  'linux-arm64': '@agimon-ai/po-runner-rmux-linux-arm64',
  'linux-x64': '@agimon-ai/po-runner-rmux-linux-x64',
};

export class RmuxBackend implements IRmuxBackend {
  private ownerLostCleanup: string[] | undefined;
  private clientPromise: Promise<Rmux | undefined> | undefined;
  private readonly runs = new Map<string, PtyRun>();
  private readonly monitors;
  private readonly effects: RunnerEffects | undefined;
  private readonly platform: RunnerHostPlatform | undefined;
  private readonly processControl: NodeProcessControl;

  constructor(
    effects: RunnerEffects | undefined,
    private readonly paths: IRunnerPaths,
    private readonly env: Readonly<Record<string, string | undefined>> = {},
    private readonly settings?: RunnerSettings,
    private readonly lifeline?: ILifeline,
    platform?: RunnerHostPlatform,
  ) {
    // The HTTP input adapter cannot launch or supervise panes.
    this.effects = effects;
    this.monitors = effects && createSupervisorMonitors(effects);
    this.platform = platform ?? (effects ? tryResolveRunnerHostPlatformFromEffects(effects) : undefined);
    this.processControl = new NodeProcessControl(this.platform);
  }

  async launch(request: RmuxLaunchRequest): Promise<RunHandle | undefined> {
    const monitors = this.monitors;
    if (!monitors) throw new Error('Pane launches require a Runner scope.');
    const rmux = await this.client();
    if (!rmux) return undefined;

    await this.paths.ensureDirectories();
    const target = `${SESSION_PREFIX}${request.id}`;
    const logPath = this.paths.logPathFor(request.id);
    const aux = this.auxPaths(request.id, request.sessionId);
    let created = false;

    try {
      await this.prepareFiles(request, logPath, aux);
      const host = requireRunnerHostPlatform(this.platform, 'RmuxBackend');
      const execPath = host.hostProcess.execPath;
      if (!execPath) throw new Error('RmuxBackend requires hostProcess.execPath.');
      // `-P -F` reports the pane pid from the call that creates the pane, so the
      // launch does not spend a second round trip asking for it.
      const opened = await rmux.cmd(
        'new-session',
        '-d',
        '-P',
        '-F',
        PANE_PID_FORMAT,
        '-s',
        target,
        '-c',
        request.cwd,
        execPath,
        await runtimeEntry('runnerHost', undefined, host),
        aux.spec,
        aux.gate,
        aux.exit,
        { check: true },
      );
      created = true;
      // Keep the pane until the log reader drains. Otherwise a fast shell can
      // end the session before the reader starts, losing its final output.
      await rmux.cmd('set-option', '-t', target, 'remain-on-exit', 'on', { check: true });
      await rmux.cmd('pipe-pane', '-t', target, await this.logPipeCommand(logPath, aux.logDone, request), {
        check: true,
      });

      const pane = rmux.session(target).pane(0, 0);
      const pid = reportedPid(String(opened.stdout ?? '')) ?? (await panePid(rmux, target));
      let startError: Error | undefined;
      try {
        await request.beforeStart?.(pid);
        if (host.fs.writeFileWithOptions) {
          getOrThrow(await host.fs.writeFileWithOptions(aux.gate, '', { mode: 0o600 }, BACKGROUND_CONTEXT));
        } else {
          getOrThrow(await host.fs.writeFile(aux.gate, '', BACKGROUND_CONTEXT));
          if (host.fs.setMode) getOrThrow(await host.fs.setMode(aux.gate, 0o600, BACKGROUND_CONTEXT));
        }
      } catch (error) {
        startError = error instanceof Error ? error : new Error(String(error));
      }

      let readTail: (() => Promise<string>) | undefined = createMuxTail(
        logPath,
        getResultMaxBytes(this.env, this.settings) * 2,
        'RMUX',
        this.platform,
      );
      const completion = monitors
        .watch(request.id, request.sessionId, (signal) =>
          this.monitor(rmux, pane, target, pid, aux, signal, request.onProcessExit),
        )
        .then((outcome) => {
          if (!outcome) throw new Error(`Missing exit evidence for ${target}`);
          return outcome;
        });
      const stop = (): Promise<boolean> => this.stop(target, pid);
      const handle: RunHandle = {
        id: request.id,
        name: request.name,
        pid,
        ...(startError ? { startError } : {}),
        logPath,
        backend: 'rmux',
        backendTarget: target,
        output: async () => readTail?.() ?? '',
        completion: () => completion,
        detach: () => {
          readTail = undefined;
        },
        stop,
      };

      if (request.interactive) this.runs.set(request.name, this.interactiveRun(handle, pane, completion));
      void completion
        .finally(() => this.runs.delete(request.name))
        .catch((error: unknown) =>
          emitRunnerWarning(this.platform, `RMUX completion failed for ${target}: ${errorMessage(error)}`),
        );
      return handle;
    } catch (error) {
      if (created) {
        await rmux
          .session(target)
          .kill()
          .catch((cleanupError: unknown) =>
            emitRunnerWarning(
              this.platform,
              `Could not clean up failed RMUX launch ${target}: ${errorMessage(cleanupError)}`,
            ),
          );
      }
      await cleanupSupervisorFiles(aux, undefined, this.platform);
      emitRunnerWarning(
        this.platform,
        request.interactive
          ? `RMUX launch unavailable for interactive runner: ${errorMessage(error)}`
          : `RMUX launch unavailable, using supervised subprocess: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  async stop(target: string, expectedPid: number): Promise<boolean> {
    if (!OWNED_TARGET_PATTERN.test(target) || !Number.isInteger(expectedPid) || expectedPid <= 0) return false;

    const rmux = await this.client();
    if (!rmux) return false;
    try {
      // A session that already ended took its process group with it.
      if (await sessionMissing(rmux, target)) return !this.processControl.isAlive(expectedPid);

      const pid = await panePid(rmux, target);
      if (pid !== expectedPid) return false;
      const signalled = signalPane(pid, target, this.platform);
      if (signalled === 'gone') return true;
      if (signalled === 'failed') return false;

      if (
        (await waitForPaneStop(rmux, target, STOP_GRACE_MS, this.effects, this.platform)) &&
        !this.processControl.isAlive(expectedPid)
      )
        return true;
      if (await sessionMissing(rmux, target)) return !this.processControl.isAlive(expectedPid);

      // Revalidate after the grace period so a replacement pane is never closed.
      const currentPid = await panePid(rmux, target);
      if (currentPid !== expectedPid || this.processControl.isAlive(expectedPid)) return false;

      return closeOwnedSession(rmux, target, this.effects, this.platform);
    } catch (error) {
      emitRunnerWarning(this.platform, `Could not stop RMUX target ${target}: ${errorMessage(error)}`);
      return false;
    }
  }

  watch(id: string, target: string, sessionId = ''): Promise<ExitResult | undefined> {
    if (!this.monitors) return Promise.reject(new Error('Pane watches require a Runner scope.'));
    return this.monitors.watch(id, sessionId, async (signal) => {
      const rmux = await this.client();
      if (!rmux) return undefined;
      const aux = this.auxPaths(id, sessionId || undefined);
      const evidence = await readExitMetadata(aux.exit, this.platform);
      if (evidence) return evidence;
      const pid = await panePid(rmux, target).catch((error: unknown) => {
        emitRunnerWarning(this.platform, `Could not watch RMUX target ${target}: ${errorMessage(error)}`);
        return undefined;
      });
      if (!pid) return undefined;
      signal.throwIfAborted();
      return this.monitor(rmux, rmux.session(target).pane(0, 0), target, pid, aux, signal);
    });
  }

  async dispose(): Promise<void> {
    await this.monitors?.dispose();
  }

  async input(target: string, text: string): Promise<boolean> {
    const rmux = await this.client();
    if (!rmux) return false;
    const result = await rmux
      .session(target)
      .pane(0, 0)
      .sendText(text)
      .catch((error: unknown) => {
        emitRunnerWarning(this.platform, `Could not send input to RMUX target ${target}: ${errorMessage(error)}`);
        return undefined;
      });
    return result !== undefined;
  }

  async capture(target: string): Promise<string | undefined> {
    const rmux = await this.client();
    if (!rmux) return undefined;
    return rmux
      .session(target)
      .pane(0, 0)
      .captureText()
      .catch((error: unknown) => {
        emitRunnerWarning(this.platform, `Could not capture RMUX target ${target}: ${errorMessage(error)}`);
        return undefined;
      });
  }

  get(name: string): PtyRun | undefined {
    return this.runs.get(name);
  }

  readOutcome(id: string, sessionId: string): Promise<ExitResult | undefined> {
    return readExitMetadata(this.auxPaths(id, sessionId).exit, this.platform);
  }

  private client(): Promise<Rmux | undefined> {
    this.clientPromise ??= this.resolveClient();
    return this.clientPromise;
  }

  private async resolveClient(): Promise<Rmux | undefined> {
    const binaries = [resolveBundledRmuxBinary(import.meta.url, this.env, this.platform), 'rmux'].filter(
      (value): value is string => value !== undefined,
    );
    for (const binary of binaries) {
      try {
        if (binary !== 'rmux') await ensureExecutablePayload(binary, this.platform);
        const socket = socketName(await this.paths.repositoryPath());
        const client = new RMUX({ binary, socketName: socket });
        await client.capabilities();
        this.ownerLostCleanup = [binary, '-L', socket, 'kill-session', '-t'];
        return client;
      } catch (error) {
        emitRunnerWarning(this.platform, `RMUX candidate ${binary} is unavailable: ${errorMessage(error)}`);
        // Try the next compatible candidate. Non-interactive calls can use the subprocess launcher.
      }
    }
    return undefined;
  }

  private async prepareFiles(request: RmuxLaunchRequest, logPath: string, aux: SupervisorPaths): Promise<void> {
    const host = requireRunnerHostPlatform(this.platform, 'RmuxBackend');
    await cleanupSupervisorFiles(aux, { clearSeal: true }, host);
    if (host.fs.writeFileWithOptions) {
      getOrThrow(await host.fs.writeFileWithOptions(logPath, '', { mode: 0o600 }, BACKGROUND_CONTEXT));
    } else {
      getOrThrow(await host.fs.writeFile(logPath, '', BACKGROUND_CONTEXT));
      if (host.fs.setMode) getOrThrow(await host.fs.setMode(logPath, 0o600, BACKGROUND_CONTEXT));
    }
    const { [LIFELINE_ENV]: _inheritedLifeline, ...hostEnvironment } = this.env;
    const env = environment(
      request.sessionId,
      request.interactive,
      { ...hostEnvironment, ...request.variables },
      request.workerLimit,
    );
    const lifeline = this.lifeline?.path();
    if (lifeline) env[LIFELINE_ENV] = lifeline;
    // runnerHost supervises the command and watches the lifeline itself, so an
    // owner that dies mid-run is handled inside the pane rather than around it.
    const spec: CommandSpec = {
      command: request.command,
      cwd: request.cwd,
      env,
      ownerLostCleanup:
        lifeline && this.ownerLostCleanup ? [...this.ownerLostCleanup, `${SESSION_PREFIX}${request.id}`] : undefined,
    };
    await writeCommandSpec(aux.spec, spec, host);
  }

  private auxPaths(id: string, sessionId?: string): SupervisorPaths {
    return supervisorPaths(this.paths.stateDirectory(sessionId), id, this.platform);
  }

  /**
   * The sink the pane pipes into.
   *
   * An interactive run also asks for a raw copy: the scrubbed log it writes
   * beside it has had cursor movement taken out, which is what a terminal
   * needs most. Only interactive runs pay for it, because only they can be
   * attached to.
   */
  private async logPipeCommand(logPath: string, donePath: string, request: RmuxLaunchRequest): Promise<string> {
    const host = requireRunnerHostPlatform(this.platform, 'RmuxBackend');
    const execPath = host.hostProcess.execPath;
    if (!execPath) throw new Error('RmuxBackend requires hostProcess.execPath.');
    const id = host.path.basename(logPath, '.log');
    return shellJoin([
      execPath,
      await runtimeEntry('logSink', undefined, host),
      logPath,
      String(getLogMaxBytes(this.env)),
      donePath,
      ...(request.interactive ? [this.paths.rawLogPathFor(id)] : []),
    ]);
  }

  private async monitor(
    rmux: Rmux,
    pane: Pane,
    target: string,
    pid: number,
    aux: SupervisorPaths,
    signal: AbortSignal,
    onProcessExit?: () => void,
  ): Promise<ExitResult> {
    const paneCode = await waitForRunEnd(
      rmux,
      target,
      pid,
      aux.exit,
      signal,
      this.processControl,
      this.effects,
      this.platform,
    ).catch((error: unknown) => {
      if (onProcessExit) releasePermitAfterMuxExit(pid, onProcessExit, undefined, this.processControl);
      throw error;
    });
    onProcessExit?.();
    const outcome = (await readExitMetadata(aux.exit, this.platform)) ?? { code: paneCode, signal: null };
    let failure: { error: unknown } | undefined;
    try {
      await waitForLogDrain(rmux, target, aux.logDone, signal, this.effects, this.platform);
    } catch (error: unknown) {
      failure = { error };
    }
    if (signal.aborted) {
      if (failure) throw failure.error;
      signal.throwIfAborted();
    }
    // The pane stays alive for log capture. Remove its session after draining,
    // allowing the last completed run to shut down the mux server too.
    const cleanup = async (): Promise<void> => {
      if (!(await sessionMissing(rmux, target))) await pane.server.session(target).kill();
    };
    try {
      if (!this.effects) throw new Error('Pane cleanup requires a Runner scope.');
      const completed = await this.effects.run(
        Effect.tryPromise({
          try: cleanup,
          catch: (error: unknown) => {
            emitRunnerWarning(
              this.platform,
              `Could not clean up completed RMUX target ${target}: ${errorMessage(error)}`,
            );
          },
        }).pipe(Effect.ignore, Effect.timeoutOption(STOP_CLOSE_TIMEOUT_MS)),
      );
      if (Option.isNone(completed)) {
        emitRunnerWarning(
          this.platform,
          `Timed out cleaning up RMUX target ${target} after ${STOP_CLOSE_TIMEOUT_MS}ms`,
        );
      }
    } catch (error: unknown) {
      if (failure) {
        emitRunnerWarning(this.platform, `Could not clean up completed RMUX target ${target}: ${errorMessage(error)}`);
      } else {
        failure = { error };
      }
    } finally {
      await cleanupSupervisorFiles(aux, undefined, this.platform);
    }
    if (failure) throw failure.error;
    return outcome;
  }

  private interactiveRun(handle: RunHandle, pane: Pane, completion: Promise<ExitResult>): PtyRun {
    let screen = '';
    let active = true;
    let capturing = false;
    const handlers = new Set<(data: string) => void>();
    // Every capture spawns an rmux client, so the screen is read only when someone asks for it:
    // continuously while a subscriber listens, and once per screen() read otherwise.
    const refresh = async (): Promise<void> => {
      if (capturing) return;
      capturing = true;
      try {
        while (active) {
          const next = await pane.captureText().catch((error: unknown) => {
            emitRunnerWarning(
              this.platform,
              `Could not capture RMUX screen for ${handle.name}: ${errorMessage(error)}`,
            );
            return screen;
          });
          if (next !== screen) {
            screen = next;
            for (const handler of handlers) handler(next);
          }
          if (handlers.size === 0) return;
          await delay(POLL_MS, this.effects);
        }
      } finally {
        capturing = false;
      }
    };
    void completion
      .finally(() => {
        active = false;
      })
      .catch((error: unknown) =>
        emitRunnerWarning(
          this.platform,
          `RMUX interactive completion failed for ${handle.name}: ${errorMessage(error)}`,
        ),
      );
    return {
      ...handle,
      write: (text) => {
        void pane.sendText(text).catch((error: unknown) => emitRunnerWarning(this.platform, errorMessage(error)));
      },
      screen: () => {
        if (active) void refresh();
        return screen;
      },
      onData: (handler) => {
        handlers.add(handler);
        if (active) void refresh();
        return () => handlers.delete(handler);
      },
      resize: (cols, rows) => {
        void pane
          .resize({ width: cols, height: rows })
          .catch((error: unknown) => emitRunnerWarning(this.platform, errorMessage(error)));
      },
    };
  }
}

export function rmuxPackageForTarget(
  platform: string,
  architecture: string,
  hostPlatform?: RunnerHostPlatform,
): string | undefined {
  const target = `${platform}-${architecture}`;
  const packageName = PACKAGE_BY_PLATFORM[target];
  if (!packageName)
    emitRunnerWarning(hostPlatform, `Bundled RMUX binary is unavailable for unsupported target ${target}`);
  return packageName;
}

export function resolveBundledRmuxBinary(
  moduleUrl = import.meta.url,
  env: Readonly<Record<string, string | undefined>> = {},
  platform?: RunnerHostPlatform,
): string | undefined {
  const configured = env[RMUX_BINARY_ENV];
  if (configured !== undefined && configured !== '') return configured;
  const host = requireRunnerHostPlatform(platform, 'resolveBundledRmuxBinary');
  const packageName = rmuxPackageForTarget(host.hostProcess.platform, host.hostProcess.arch ?? '', host);
  if (!packageName) return undefined;
  const moduleLoader = host.moduleLoader;
  if (!moduleLoader) return undefined;
  try {
    const manifest = moduleLoader.resolve(`${packageName}/package.json`, new URL(moduleUrl));
    return host.path.join(host.path.dirname(manifest), VENDOR_DIRECTORY, 'bin', 'rmux');
  } catch (error) {
    emitRunnerWarning(host, `Bundled RMUX binary is unavailable for ${packageName}: ${errorMessage(error)}`);
    return undefined;
  }
}

async function collectVendorFiles(host: RunnerHostPlatform, directory: string): Promise<string[]> {
  const entries = getOrThrow(await host.fs.listDir(directory, BACKGROUND_CONTEXT));
  const collected: string[] = [];
  for (const entry of entries) {
    if (entry.kind === 'file') collected.push(entry.path);
    else if (entry.kind === 'directory') collected.push(...(await collectVendorFiles(host, entry.path)));
  }
  return collected;
}

/**
 * Make the bundled payload runnable before the launcher is spawned.
 *
 * The prebuilt packages reach npm with plain 0644 files, so the executable bit
 * the build set is not what lands on a user machine. Restoring it on the one
 * binary we spawn is not enough: rmux execs two files of its own,
 * `bin/rmux-daemon` and `libexec/rmux/rmux`, and the launcher fails on that
 * first exec with a permission error. Every file the payload ships is restored
 * here instead, which also covers a helper a later rmux release adds.
 *
 * A configured override (PO_RMUX_BINARY) usually points at a stand-alone
 * binary, so only paths that really sit inside a package vendor tree get the
 * walk. Files that are already executable are left untouched, since chmod on a
 * binary owned by someone else would throw and drop an otherwise usable
 * candidate.
 */
export async function ensureExecutablePayload(binary: string, platform?: RunnerHostPlatform): Promise<void> {
  const host = requireRunnerHostPlatform(platform, 'ensureExecutablePayload');
  const vendor = host.path.resolve(host.path.dirname(binary), '..');
  const payload = host.path.basename(vendor) === VENDOR_DIRECTORY ? await collectVendorFiles(host, vendor) : [binary];
  for (const file of payload) {
    const mode = host.hostProcess.fileMode ? await host.hostProcess.fileMode(file) : undefined;
    if (mode !== undefined && (mode & EXECUTABLE_BITS) === 0) {
      if (host.hostProcess.setFileMode) await host.hostProcess.setFileMode(file, EXECUTABLE_MODE);
      else if (host.fs.setMode) getOrThrow(await host.fs.setMode(file, EXECUTABLE_MODE, BACKGROUND_CONTEXT));
    }
  }
}

function socketName(repositoryPath: string): string {
  const hash = sha256(repositoryPath).slice(0, SOCKET_HASH_LENGTH);
  return `${SESSION_PREFIX}${hash}`;
}

function environment(
  sessionId: string,
  interactive: boolean,
  env: Readonly<Record<string, string | undefined>>,
  workerLimit?: number,
): Record<string, string> {
  const values: Record<string, string | undefined> = {
    ...env,
    ...(interactive ? {} : { ...NON_INTERACTIVE_ENV, ...noninteractiveEnvironment(env, workerLimit) }),
    // Applied to interactive runs as well: a pane is a tty either way, and an
    // agent sending input to a prompt still has no way past a pager.
    ...NO_TERMINAL_INPUT_ENV,
    PO_SESSION_ID: sessionId,
  };
  if (!interactive) delete values['FORCE_COLOR'];
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

async function panePid(rmux: Rmux, target: string): Promise<number> {
  const response = await rmux.displayMessage(PANE_PID_FORMAT, { target });
  const message = typeof response['message'] === 'string' ? response['message'] : '';
  const pid = reportedPid(message);
  if (pid === undefined) throw new Error(`RMUX did not report a pane pid for ${target}`);
  return pid;
}

/** A pane pid as rmux prints it, or nothing when the output holds no usable pid. */
function reportedPid(output: string): number | undefined {
  const pid = Number(output.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * Waits for the run to end, preferring the supervisor's own record of it.
 *
 * The sidecar is written before the command's pane can end, and it outlives the
 * server that the pane's exit takes down with it. Watching for it means a run
 * that finishes inside a poll interval is observed when it finishes rather than
 * on the next tick. Asking the server stays the fallback for a supervisor that
 * died without recording anything.
 */
async function waitForRunEnd(
  rmux: Rmux,
  target: string,
  pid: number,
  exitPath: string,
  signal: AbortSignal,
  processControl: NodeProcessControl,
  effects: RunnerEffects | undefined,
  platform?: RunnerHostPlatform,
): Promise<number | null> {
  signal.throwIfAborted();
  const landed = watchForFile(exitPath, platform, effects);
  const abort = () => landed.close();
  signal.addEventListener('abort', abort, { once: true });
  let active = true;
  const readEvidence = async (): Promise<null> => {
    while (active) {
      if (await landed.appeared(POLL_MS)) {
        if (await readExitMetadata(exitPath, platform)) return null;
        await delay(POLL_MS, effects, signal);
      }
      signal.throwIfAborted();
    }
    return null;
  };
  // The sidecar watch answers a normal end. Asking the server covers a supervisor that died
  // without writing one, and each ask spawns an rmux client, so the asks back off.
  const probePane = async (): Promise<number | null> => {
    let reportedFailure = false;
    let wait = POLL_MS;
    while (active) {
      await delay(wait, effects, signal);
      wait = Math.min(wait * 2, PANE_PROBE_MAX_MS);
      if (!active) return null;
      const state = await readPaneExit(rmux, target).catch(() => {
        if (!reportedFailure)
          emitRunnerWarning(platform, 'Could not query RMUX pane; still watching for exit evidence');
        reportedFailure = true;
        return undefined;
      });
      if (state) reportedFailure = false;
      if (state?.exited && !processControl.isAlive(pid)) return state.code;
    }
    return null;
  };
  try {
    // A stalled SDK request must not block the supervisor's durable evidence.
    // Keep only one pane request in flight, even when it never answers.
    return await Promise.race([readEvidence(), probePane()]);
  } finally {
    active = false;
    signal.removeEventListener('abort', abort);
    landed.close();
  }
}

/**
 * Gives the log sink a moment to mark the log complete.
 *
 * Normal completion retains the session until the sink records its final
 * writes. A lost session cannot guarantee a later marker, so it ends the wait.
 */
async function waitForLogDrain(
  rmux: Rmux,
  target: string,
  donePath: string,
  signal: AbortSignal,
  effects: RunnerEffects | undefined,
  platform?: RunnerHostPlatform,
): Promise<void> {
  const deadline = Date.now() + LOG_DRAIN_TIMEOUT_MS;
  signal.throwIfAborted();
  const landed = watchForFile(donePath, platform, effects);
  const abort = () => landed.close();
  signal.addEventListener('abort', abort, { once: true });
  let active = true;
  const readEvidence = async (): Promise<void> => {
    while (active && Date.now() < deadline) {
      if (await landed.appeared(LOG_DRAIN_POLL_MS)) return;
      signal.throwIfAborted();
    }
  };
  const probeSession = async (): Promise<void> => {
    let querySession = true;
    while (active && Date.now() < deadline) {
      await delay(LOG_DRAIN_POLL_MS, effects, signal);
      if (!active) return;
      if (!querySession) continue;
      try {
        if (await sessionMissing(rmux, target)) return;
      } catch {
        emitRunnerWarning(platform, 'Could not query RMUX session during log drain; waiting for completion marker');
        querySession = false;
      }
    }
  };
  try {
    // The file loop enforces the deadline while a session query is outstanding.
    await Promise.race([readEvidence(), probeSession()]);
  } finally {
    active = false;
    signal.removeEventListener('abort', abort);
    landed.close();
  }
}

async function closeOwnedSession(
  rmux: Rmux,
  target: string,
  effects: RunnerEffects | undefined,
  platform?: RunnerHostPlatform,
): Promise<boolean> {
  if (!effects) {
    emitRunnerWarning(platform, `Could not close RMUX target ${target}: missing Runner scope`);
    return false;
  }
  const outcome = await effects.run(
    Effect.tryPromise({
      try: () => rmux.session(target).kill(),
      catch: (error: unknown) => {
        emitRunnerWarning(platform, `Could not close RMUX target ${target}: ${errorMessage(error)}`);
      },
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.timeoutOption(STOP_CLOSE_TIMEOUT_MS),
    ),
  );
  if (Option.isNone(outcome)) {
    emitRunnerWarning(platform, `Timed out closing RMUX target ${target} after ${STOP_CLOSE_TIMEOUT_MS}ms`);
    return false;
  }
  return outcome.value;
}

async function waitForPaneStop(
  rmux: Rmux,
  target: string,
  timeoutMs: number,
  effects: RunnerEffects | undefined,
  platform?: RunnerHostPlatform,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await readPaneExit(rmux, target)).exited) return true;
    } catch (error) {
      emitRunnerWarning(platform, `Could not verify RMUX target ${target} stopped: ${errorMessage(error)}`);
      return false;
    }
    await delay(POLL_MS, effects);
  }
  return false;
}

/**
 * One formatted read answers both questions this poll asks, so watching a run
 * costs the same single rmux call it always did.
 */
async function readPaneExit(rmux: Rmux, target: string): Promise<{ exited: boolean; code: number | null }> {
  let message: string;
  try {
    const response = await rmux.displayMessage(PANE_STATE_FORMAT, { target });
    message = typeof response['message'] === 'string' ? response['message'] : '';
  } catch {
    if (await sessionMissing(rmux, target)) return { exited: true, code: null };
    throw new Error('Could not query RMUX pane');
  }
  if (!message.match(/^[^:]*:[^:]*:/)) throw new Error('Invalid RMUX pane response');
  const [dead, status, ...rest] = message.trim().split(':');
  // A missing session formats as a live pane with no name rather than failing,
  // so the name is what says whether there is still anything to watch.
  if (rest.join(':') === '') return { exited: true, code: null };
  if (dead === '1' || dead === 'true') {
    const code = Number(status);
    return { exited: true, code: Number.isInteger(code) ? code : null };
  }
  return { exited: false, code: null };
}

/** A session that cannot be found, on a server that may itself be gone. */
async function sessionMissing(rmux: Rmux, target: string): Promise<boolean> {
  const probe = await rmux.cmd('has-session', '-t', target).catch(() => {
    throw new Error('Could not query RMUX session');
  });
  if (probe.returnCode === 0) return false;
  // Permission errors also exit 1. Only accept known absence diagnostics.
  const reason = probe.stderr?.trim() ?? '';
  if (
    probe.returnCode === 1 &&
    (!reason ||
      reason === `can't find session: ${target}` ||
      /^no server running on .+$|^error connecting to .+ \(No such file or directory\)$/.test(reason))
  )
    return true;
  throw new Error('Could not query RMUX session');
}

/**
 * A pane that was already gone and a signal that could not be delivered are
 * opposite answers to "is it stopped", so they are reported apart.
 */
function signalPane(pid: number, target: string, platform?: RunnerHostPlatform): 'signalled' | 'gone' | 'failed' {
  const host = requireRunnerHostPlatform(platform, 'signalPane');
  if (host.hostProcess.kill === undefined) {
    emitRunnerWarning(host, `Could not signal RMUX target ${target}: hostProcess.kill is unavailable`);
    return 'failed';
  }
  try {
    host.hostProcess.kill(pid, 'SIGTERM');
    return 'signalled';
  } catch (error) {
    if ((error as { code?: string }).code === 'ESRCH') return 'gone';
    emitRunnerWarning(host, `Could not signal RMUX target ${target}: ${errorMessage(error)}`);
    return 'failed';
  }
}

function delay(ms: number, effects: RunnerEffects | undefined, signal?: AbortSignal): Promise<void> {
  if (!effects) return Promise.reject(new Error('Pane timers require a Runner scope.'));
  return effects.run(sleepEffect(ms, { unref: true }), signal ? { signal } : undefined);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
