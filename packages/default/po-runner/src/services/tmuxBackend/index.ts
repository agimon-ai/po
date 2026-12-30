import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import {
  LOG_DRAIN_POLL_MS,
  LOG_DRAIN_TIMEOUT_MS,
  NON_INTERACTIVE_ENV,
  OWNED_TARGET_PATTERN,
  PANE_PROBE_MAX_MS,
  PANE_STATE_FORMAT,
  POLL_MS,
  SESSION_PREFIX,
  SOCKET_HASH_LENGTH,
  SOCKET_PREFIX,
  STOP_GRACE_MS,
} from '../../constants/tmuxBackend';
import type { RunHandle } from '../../types/launcher';
import type { ILifeline } from '../../types/lifeline';
import type { PtyRun } from '../../types/ptyHost';
import type { IRmuxBackend, RmuxLaunchRequest } from '../../types/rmuxBackend';
import type { RunnerSettings } from '../../types/runnerSettings';
import type { ExitResult } from '../../types/spawner';
import type { ITmuxClient } from '../../types/tmuxClient';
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
  type CommandSpec,
  type SupervisorPaths,
  cleanupSupervisorFiles,
  createSupervisorMonitors,
  releasePermitAfterMuxExit,
  NO_TERMINAL_INPUT_ENV,
  readExitMetadata,
  runtimeEntry,
  shellJoin,
  supervisorPaths,
  writeCommandSpec,
} from '../runnerSupervisor';
import { TmuxClient } from '../tmuxClient';

/** Pane liveness, its exit status, and whether the session still exists, in one read. */
/** Distinct from the RMUX prefix so a target names the backend that owns it. */

/**
 * Supervises runs in tmux panes, for hosts with no compatible RMUX binary.
 *
 * The pane runs the same runnerHost supervisor as the RMUX backend, so exit
 * metadata, log rotation, and lifeline handling are shared rather than
 * reimplemented: only the multiplexer differs. Kept beside the RMUX backend
 * rather than folded into it because that path has no unit coverage to
 * refactor against.
 */
export class TmuxBackend implements IRmuxBackend {
  private clientPromise: Promise<ITmuxClient | undefined> | undefined;
  private readonly runs = new Map<string, PtyRun>();
  private readonly monitors;
  private readonly effects: RunnerEffects | undefined;
  private readonly platform: RunnerHostPlatform | undefined;
  private readonly processControl: NodeProcessControl;
  private readonly createClient: (socket: string) => ITmuxClient;

  constructor(
    effects: RunnerEffects | undefined,
    private readonly paths: IRunnerPaths,
    createClient?: (socket: string) => ITmuxClient,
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
    this.createClient =
      createClient ?? ((socket) => new TmuxClient(socket, this.env, undefined, this.platform, this.effects));
  }

  async launch(request: RmuxLaunchRequest): Promise<RunHandle | undefined> {
    const monitors = this.monitors;
    if (!monitors) throw new Error('Pane launches require a Runner scope.');
    const tmux = await this.client();
    if (!tmux) return undefined;

    await this.paths.ensureDirectories();
    const target = `${SESSION_PREFIX}${request.id}`;
    const logPath = this.paths.logPathFor(request.id);
    const aux = this.auxPaths(request.id, request.sessionId);
    let created = false;

    try {
      await this.prepareFiles(request, logPath, aux);
      const host = requireRunnerHostPlatform(this.platform, 'TmuxBackend');
      const execPath = host.hostProcess.execPath;
      if (!execPath) throw new Error('TmuxBackend requires hostProcess.execPath.');
      // One quoted command rather than an argv: tmux takes shell-command as a
      // single word, and quoting here is what keeps a path with spaces intact.
      const supervisor = shellJoin([
        execPath,
        await runtimeEntry('runnerHost', undefined, host),
        aux.spec,
        aux.gate,
        aux.exit,
      ]);
      await this.checked(tmux, ['new-session', '-d', '-s', target, '-c', request.cwd, supervisor]);
      created = true;
      // Set before the gate opens, so it is in force by the time the command
      // can exit. A pane that vanishes on exit takes the log sink down with it
      // before Node has finished starting, losing the output of fast commands,
      // and leaves #{pane_dead} with nothing to report.
      await this.checked(tmux, ['set-option', '-t', target, 'remain-on-exit', 'on']);
      await this.checked(tmux, ['pipe-pane', '-t', target, await this.logPipeCommand(logPath, aux.logDone, request)]);

      const pid = await panePid(tmux, target);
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
        'tmux',
        this.platform,
      );
      const completion = monitors
        .watch(request.id, request.sessionId, (signal) =>
          this.monitor(tmux, target, pid, aux, signal, request.onProcessExit),
        )
        .then((outcome) => {
          if (!outcome) throw new Error(`Missing exit evidence for ${target}`);
          return outcome;
        });
      const handle: RunHandle = {
        id: request.id,
        name: request.name,
        pid,
        ...(startError ? { startError } : {}),
        logPath,
        backend: 'tmux',
        backendTarget: target,
        output: async () => readTail?.() ?? '',
        completion: () => completion,
        detach: () => {
          readTail = undefined;
        },
        stop: () => this.stop(target, pid),
      };

      if (request.interactive) this.runs.set(request.name, this.interactiveRun(handle, tmux, target, completion));
      void completion
        .finally(() => this.runs.delete(request.name))
        .catch((error: unknown) =>
          emitRunnerWarning(this.platform, `tmux completion failed for ${target}: ${errorMessage(error)}`),
        );
      return handle;
    } catch (error) {
      if (created) await killSession(tmux, target, this.platform);
      await cleanupSupervisorFiles(aux, undefined, this.platform);
      emitRunnerWarning(
        this.platform,
        request.interactive
          ? `tmux launch unavailable for interactive runner: ${errorMessage(error)}`
          : `tmux launch unavailable, using supervised subprocess: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  async stop(target: string, expectedPid: number): Promise<boolean> {
    if (!OWNED_TARGET_PATTERN.test(target) || !Number.isInteger(expectedPid) || expectedPid <= 0) return false;

    const tmux = await this.client();
    if (!tmux) return false;
    try {
      if (await tmux.sessionMissing(target)) return !this.processControl.isAlive(expectedPid);

      const pid = await panePid(tmux, target);
      if (pid !== expectedPid) return false;
      const signalled = signalPane(pid, target, this.platform);
      if (signalled === 'gone') return true;
      if (signalled === 'failed') return false;

      if (
        (await waitForPaneStop(tmux, target, STOP_GRACE_MS, this.effects)) &&
        !this.processControl.isAlive(expectedPid)
      )
        return true;
      if (await tmux.sessionMissing(target)) return !this.processControl.isAlive(expectedPid);

      // Revalidate after the grace period so a replacement pane is never closed.
      const currentPid = await panePid(tmux, target).catch(() => undefined);
      if (currentPid !== expectedPid || this.processControl.isAlive(expectedPid)) return false;

      return killSession(tmux, target, this.platform);
    } catch (error) {
      emitRunnerWarning(this.platform, `Could not stop tmux target ${target}: ${errorMessage(error)}`);
      return false;
    }
  }

  watch(id: string, target: string, sessionId = ''): Promise<ExitResult | undefined> {
    if (!this.monitors) return Promise.reject(new Error('Pane watches require a Runner scope.'));
    return this.monitors.watch(id, sessionId, async (signal) => {
      const tmux = await this.client();
      if (!tmux) return undefined;
      const aux = this.auxPaths(id, sessionId || undefined);
      const evidence = await readExitMetadata(aux.exit, this.platform);
      if (evidence) return evidence;
      const pid = await panePid(tmux, target).catch(() => undefined);
      if (!pid) return undefined;
      signal.throwIfAborted();
      return this.monitor(tmux, target, pid, aux, signal);
    });
  }

  async dispose(): Promise<void> {
    await this.monitors?.dispose();
  }

  async input(target: string, text: string): Promise<boolean> {
    const tmux = await this.client();
    if (!tmux) return false;
    const result = await tmux.run(['send-keys', '-t', target, '-l', text]).catch((error: unknown) => {
      emitRunnerWarning(this.platform, `Could not send input to tmux target ${target}: ${errorMessage(error)}`);
      return undefined;
    });
    return result?.returnCode === 0;
  }

  async capture(target: string): Promise<string | undefined> {
    const tmux = await this.client();
    if (!tmux) return undefined;
    const result = await tmux.run(['capture-pane', '-p', '-t', target]).catch((error: unknown) => {
      emitRunnerWarning(this.platform, `Could not capture tmux target ${target}: ${errorMessage(error)}`);
      return undefined;
    });
    return result?.returnCode === 0 ? result.stdout : undefined;
  }

  get(name: string): PtyRun | undefined {
    return this.runs.get(name);
  }

  readOutcome(id: string, sessionId: string): Promise<ExitResult | undefined> {
    return readExitMetadata(this.auxPaths(id, sessionId).exit, this.platform);
  }

  private client(): Promise<ITmuxClient | undefined> {
    this.clientPromise ??= this.resolveClient();
    return this.clientPromise;
  }

  private async resolveClient(): Promise<ITmuxClient | undefined> {
    const client = this.createClient(socketName(await this.paths.repositoryPath()));
    try {
      const version = await client.run(['-V']);
      if (version.returnCode !== 0) throw new Error(version.stderr.trim() || 'tmux reported no version');
      return client;
    } catch (error) {
      emitRunnerWarning(this.platform, `tmux is unavailable: ${errorMessage(error)}`);
      return undefined;
    }
  }

  private async checked(tmux: ITmuxClient, args: readonly string[]): Promise<void> {
    const result = await tmux.run(args);
    if (result.returnCode !== 0) {
      throw new Error(`tmux ${args[0] ?? ''} failed: ${result.stderr.trim() || `exit ${result.returnCode}`}`);
    }
  }

  private async prepareFiles(request: RmuxLaunchRequest, logPath: string, aux: SupervisorPaths): Promise<void> {
    const host = requireRunnerHostPlatform(this.platform, 'TmuxBackend');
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
    const spec: CommandSpec = {
      command: request.command,
      cwd: request.cwd,
      env,
      ownerLostCleanup: lifeline
        ? [
            'tmux',
            '-L',
            socketName(await this.paths.repositoryPath()),
            'kill-session',
            '-t',
            `${SESSION_PREFIX}${request.id}`,
          ]
        : undefined,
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
    const host = requireRunnerHostPlatform(this.platform, 'TmuxBackend');
    const execPath = host.hostProcess.execPath;
    if (!execPath) throw new Error('TmuxBackend requires hostProcess.execPath.');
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
    tmux: ITmuxClient,
    target: string,
    pid: number,
    aux: SupervisorPaths,
    signal: AbortSignal,
    onProcessExit?: () => void,
  ): Promise<ExitResult> {
    const paneCode = await waitForRunEnd(
      tmux,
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
    try {
      await waitForLogDrain(tmux, target, aux.logDone, signal, this.effects, this.platform);
    } finally {
      signal.throwIfAborted();
      const missing = await sessionMissing(tmux, target).catch(() => {
        emitRunnerWarning(
          this.platform,
          'Could not verify tmux session during cleanup; attempting exact-session removal',
        );
        return false;
      });
      if (!missing) await killSession(tmux, target, this.platform);
      await cleanupSupervisorFiles(aux, undefined, this.platform);
    }
    return outcome;
  }

  private interactiveRun(
    handle: RunHandle,
    tmux: ITmuxClient,
    target: string,
    completion: Promise<ExitResult>,
  ): PtyRun {
    let screen = '';
    let active = true;
    let capturing = false;
    const handlers = new Set<(data: string) => void>();
    // Every capture spawns a tmux client, so the screen is read only when someone asks for it:
    // continuously while a subscriber listens, and once per screen() read otherwise.
    const refresh = async (): Promise<void> => {
      if (capturing) return;
      capturing = true;
      try {
        while (active) {
          const captured = await tmux.run(['capture-pane', '-p', '-t', target]).catch((error: unknown) => {
            emitRunnerWarning(
              this.platform,
              `Could not capture tmux screen for ${handle.name}: ${errorMessage(error)}`,
            );
            return undefined;
          });
          const next = captured?.returnCode === 0 ? captured.stdout : screen;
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
          `tmux interactive completion failed for ${handle.name}: ${errorMessage(error)}`,
        ),
      );
    return {
      ...handle,
      write: (text) => {
        void tmux
          .run(['send-keys', '-t', target, '-l', text])
          .catch((error: unknown) => emitRunnerWarning(this.platform, errorMessage(error)));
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
        void tmux
          .run(['resize-window', '-t', target, '-x', String(cols), '-y', String(rows)])
          .catch((error: unknown) => emitRunnerWarning(this.platform, errorMessage(error)));
      },
    };
  }
}

function socketName(repositoryPath: string): string {
  const hash = sha256(repositoryPath).slice(0, SOCKET_HASH_LENGTH);
  return `${SOCKET_PREFIX}${hash}`;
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
    ...NO_TERMINAL_INPUT_ENV,
    PO_SESSION_ID: sessionId,
  };
  if (!interactive) delete values['FORCE_COLOR'];
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

async function killSession(tmux: ITmuxClient, target: string, platform?: RunnerHostPlatform): Promise<boolean> {
  const result = await tmux.run(['kill-session', '-t', target]).catch((error: unknown) => {
    emitRunnerWarning(platform, `Could not close tmux target ${target}: ${errorMessage(error)}`);
    return undefined;
  });
  return result?.returnCode === 0;
}

async function panePid(tmux: ITmuxClient, target: string): Promise<number> {
  const message = await tmux.format(target, '#{pane_pid}');
  const pid = Number(message);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`tmux did not report a pane pid for ${target}`);
  return pid;
}

/**
 * Waits for the run to end, preferring the supervisor's own record of it.
 *
 * The sidecar is written before the pane can end and outlives the server the
 * pane's exit takes down, so asking tmux is the fallback for a supervisor that
 * died without recording anything.
 */
async function waitForRunEnd(
  tmux: ITmuxClient,
  target: string,
  pid: number,
  exitPath: string,
  signal: AbortSignal,
  processControl: NodeProcessControl,
  effects: RunnerEffects | undefined,
  platform?: RunnerHostPlatform,
): Promise<number | null> {
  // The sidecar is checked every tick. Asking tmux spawns a client, so those asks back off.
  let reportedFailure = false;
  let wait = POLL_MS;
  let probeAt = 0;
  for (;;) {
    signal.throwIfAborted();
    if (await readExitMetadata(exitPath, platform)) return null;
    if (Date.now() >= probeAt) {
      const state = await readPaneExit(tmux, target).catch(() => {
        if (!reportedFailure)
          emitRunnerWarning(platform, 'Could not query tmux pane; still watching for exit evidence');
        reportedFailure = true;
        return undefined;
      });
      if (state) reportedFailure = false;
      if (state?.exited && !processControl.isAlive(pid)) return state.code;
      probeAt = Date.now() + wait;
      wait = Math.min(wait * 2, PANE_PROBE_MAX_MS);
    }
    await delay(POLL_MS, effects, signal);
  }
}

async function waitForLogDrain(
  tmux: ITmuxClient,
  target: string,
  donePath: string,
  signal: AbortSignal,
  effects: RunnerEffects | undefined,
  platform?: RunnerHostPlatform,
): Promise<void> {
  const host = requireRunnerHostPlatform(platform, 'waitForLogDrain');
  const deadline = Date.now() + LOG_DRAIN_TIMEOUT_MS;
  let reportedAccess = false;
  let querySession = true;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const exists = await host.fs.exists(donePath, BACKGROUND_CONTEXT);
    if (exists.ok) {
      if (exists.value) return;
    } else if (exists.error.code !== 'not_found' && !reportedAccess) {
      emitRunnerWarning(host, 'Could not access tmux log completion marker; allowing bounded drain');
      reportedAccess = true;
    }
    if (querySession) {
      try {
        if (await sessionMissing(tmux, target)) return;
      } catch {
        emitRunnerWarning(host, 'Could not query tmux session during log drain; waiting for completion marker');
        querySession = false;
      }
    }
    await delay(LOG_DRAIN_POLL_MS, effects, signal);
  }
}

async function sessionMissing(tmux: ITmuxClient, target: string): Promise<boolean> {
  const probe = await tmux.run(['has-session', '-t', target]).catch(() => {
    throw new Error('Could not query tmux session');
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
  throw new Error('Could not query tmux session');
}

async function waitForPaneStop(
  tmux: ITmuxClient,
  target: string,
  timeoutMs: number,
  effects: RunnerEffects | undefined,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await readPaneExit(tmux, target)).exited) return true;
    await delay(POLL_MS, effects);
  }
  return false;
}

/** One formatted read answers both questions this poll asks. */
async function readPaneExit(tmux: ITmuxClient, target: string): Promise<{ exited: boolean; code: number | null }> {
  const message = await tmux.format(target, PANE_STATE_FORMAT).catch(() => {
    throw new Error('Could not query tmux pane');
  });
  // format also returns undefined for transport errors. Confirm absence independently.
  if (message === undefined && (await sessionMissing(tmux, target))) return { exited: true, code: null };
  if (!message?.match(/^[^:]*:[^:]*:/)) throw new Error('Invalid tmux pane response');
  const [dead, status, ...rest] = message.trim().split(':');
  if (rest.join(':') === '') return { exited: true, code: null };
  if (dead === '1' || dead === 'true') {
    const code = Number(status);
    return { exited: true, code: Number.isInteger(code) ? code : null };
  }
  return { exited: false, code: null };
}

function signalPane(pid: number, target: string, platform?: RunnerHostPlatform): 'signalled' | 'gone' | 'failed' {
  const host = requireRunnerHostPlatform(platform, 'signalPane');
  if (host.hostProcess.kill === undefined) {
    emitRunnerWarning(host, `Could not signal tmux target ${target}: hostProcess.kill is unavailable`);
    return 'failed';
  }
  try {
    host.hostProcess.kill(pid, 'SIGTERM');
    return 'signalled';
  } catch (error) {
    if ((error as { code?: string }).code === 'ESRCH') return 'gone';
    emitRunnerWarning(host, `Could not signal tmux target ${target}: ${errorMessage(error)}`);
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
