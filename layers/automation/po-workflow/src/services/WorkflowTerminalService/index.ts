import { getOrThrow } from '@agimon-ai/po-core/platform';
/**
 * WorkflowTerminalService
 *
 * Reads and drives the terminal a workflow run was launched into, whichever
 * launcher hosts it.
 *
 * WHY THIS LIVES HERE:
 * A run's terminal identity is recorded by this package, in `run.json`, so the
 * knowledge of how to reach it belongs beside the record rather than in each
 * host that wants to show a run. Before this service every host reimplemented
 * `capture-pane`, `send-keys` and the cmux replay RPC against that record.
 *
 * DESIGN PATTERNS:
 * - One facade over three launchers. Callers ask for a screen, not for tmux
 * - Capabilities before actions: `capabilities()` answers what a run allows, so
 *   a surface can say why it is read-only instead of failing on the keystroke
 * - No caching. Every host that renders a run has its own cadence, and the one
 *   that repaints five times a second must coalesce for itself
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 * - Errors carry the reason a reader would want, not a command line
 *
 * AVOID:
 * - Throwing for an unreadable run: a screen answers with a line saying why,
 *   because every caller renders that answer somewhere
 */
import { Schema as S } from 'effect';
import { Effect, Layer } from 'effect';

import { WorkflowExecutionError } from '../../dataTypes/WorkflowExecutionError';
import { WorkflowLifecycleError } from '../../dataTypes/WorkflowLifecycleError';
import type { WorkflowLauncherMetadata, WorkflowRunRecord } from '../../schemas/workflowEngine';
import { terminalReplaySchema } from '../../schemas/workflowRenderGrid';
import { connectNativeTerminal } from '../NativeTerminalService/terminalSocket';
import { WorkflowRuntimeEnv, WorkflowTerminal } from '../workflowLayers';
import { requireShell } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { renderGridLines } from './renderGrid';
import type {
  NativeTerminalBridge,
  TerminalCommandOptions,
  TerminalCommandResult,
  TerminalCommandRunner,
  WorkflowTerminalCapabilities,
  WorkflowTerminalScreenOptions,
  WorkflowTerminalServiceOptions,
} from './types';

const LAUNCHER_TMUX = 'tmux';
const LAUNCHER_CMUX = 'cmux';
const LAUNCHER_NATIVE = 'native';
const CMUX_REPLAY_METHOD = 'terminal.replay';
const CMUX_WORKSPACE_ID_ENV = 'CMUX_WORKSPACE_ID';
const TMUX_PANE_ENV = 'TMUX_PANE';
const WORKFLOW_TMUX_SESSION_NAME_ENV = 'WORKFLOW_TMUX_SESSION_NAME';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LINES = 24;
/** Below this a full-screen run has no room to draw anything a reader could use. */
const MIN_RESIZE_COLUMNS = 40;
const MIN_RESIZE_ROWS = 10;
const EXEC_FAILURE_CODE = 1;

const NO_LAUNCHER_RECORDED = 'No durable launcher identity is recorded for this run.';
const HOST_TERMINAL_BLOCKED =
  "This run points at the caller's own terminal, so reading or driving it would fight with the caller.";
const NATIVE_NOT_EXPOSED = 'This RMUX-hosted run is not exposing its compatibility terminal socket.';
const CMUX_FIXED_GEOMETRY =
  'cmux resizes by direction rather than by column count, so this run keeps the geometry it was launched with.';

/** Runs a bounded command on the admitted shell. */
export async function defaultTerminalCommandRunner(
  runtime: WorkflowRuntimeContext,
  command: string,
  args: readonly string[],
  options: TerminalCommandOptions,
): Promise<TerminalCommandResult> {
  let stdout = '';
  let stderr = '';
  try {
    const result = getOrThrow(
      await requireShell(runtime).exec(
        [command, ...args],
        {
          cwd: runtime.cwd,
          env: Object.fromEntries(
            Object.entries(runtime.baseEnvironment).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
          inheritEnv: false,
          timeout: options.timeoutMs,
          onOutput: (text, _context, info) => {
            if (info.stream === 'stderr') stderr += text;
            else stdout += text;
          },
        },
        runtime.ioContext,
      ),
    );
    return { code: result.exitCode, stdout, stderr };
  } catch (error) {
    return { code: EXEC_FAILURE_CODE, stdout, stderr: stderr || String(error) };
  }
}

/** The tmux target for a run, most specific identity first. */
function tmuxTarget(launcher: Extract<WorkflowLauncherMetadata, { type: 'tmux' }>): string {
  return launcher.paneId ?? launcher.sessionId ?? launcher.sessionName;
}

/** The tmux target for geometry, which is a window property rather than a pane one. */
function tmuxWindowTarget(launcher: Extract<WorkflowLauncherMetadata, { type: 'tmux' }>): string {
  return launcher.windowId ?? launcher.paneId ?? launcher.sessionId ?? launcher.sessionName;
}

export class WorkflowTerminalService {
  private readonly run: TerminalCommandRunner;
  private readonly env: Record<string, string | undefined>;
  private readonly runtime: WorkflowRuntimeContext;
  private nativeBridge?: NativeTerminalBridge;
  private readonly timeoutMs: number;
  private readonly lines: number;

  constructor(runtime: WorkflowRuntimeContext, options: WorkflowTerminalServiceOptions = {}) {
    this.run =
      options.run ?? ((command, args, options) => defaultTerminalCommandRunner(runtime, command, args, options));
    this.env = options.env ?? runtime.baseEnvironment;
    this.runtime = runtime;
    // Defaulted rather than required: a natively hosted run records the socket
    // it answers on, so reaching it needs no wiring from the caller. A host
    // that owns the run in its own process passes its own bridge instead.
    this.nativeBridge = options.native;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.lines = options.lines ?? DEFAULT_LINES;
  }

  /**
   * Whether the run was launched into the terminal this process is itself
   * running in.
   *
   * Reading it back would show the reader their own screen, and writing to it
   * would race the reader's own keyboard, so both are refused.
   */
  targetsCurrentTerminal(record: WorkflowRunRecord): boolean {
    const launcher = record.launcher;
    if (launcher?.type === LAUNCHER_CMUX) {
      const workspaceId = this.env[CMUX_WORKSPACE_ID_ENV];
      return Boolean(workspaceId) && launcher.workspaceId === workspaceId;
    }
    if (launcher?.type !== LAUNCHER_TMUX) return false;
    const paneId = this.env[TMUX_PANE_ENV];
    const sessionName = this.env[WORKFLOW_TMUX_SESSION_NAME_ENV];
    return (
      (Boolean(paneId) && launcher.paneId === paneId) || (Boolean(sessionName) && launcher.sessionName === sessionName)
    );
  }

  /** What a surface may offer for this run, and why anything is missing. */
  capabilities(record: WorkflowRunRecord): WorkflowTerminalCapabilities {
    const launcher = record.launcher;
    if (!launcher) return { readable: false, writable: false, resizable: false, reason: NO_LAUNCHER_RECORDED };
    if (this.targetsCurrentTerminal(record)) {
      return { readable: false, writable: false, resizable: false, reason: HOST_TERMINAL_BLOCKED };
    }
    if (launcher.type === LAUNCHER_TMUX) return { readable: true, writable: true, resizable: true };
    if (launcher.type === LAUNCHER_CMUX) {
      return { readable: true, writable: true, resizable: false, reason: CMUX_FIXED_GEOMETRY };
    }
    if (record.terminalSocket && this.native) return { readable: true, writable: true, resizable: true };
    return { readable: false, writable: false, resizable: false, reason: NATIVE_NOT_EXPOSED };
  }

  /**
   * The run's recent screen, newest line last, carrying the colour it printed.
   *
   * Answers with one explanatory line rather than throwing when the run cannot
   * be read: every caller renders this where a screen would go.
   */
  async screen(record: WorkflowRunRecord, options: WorkflowTerminalScreenOptions = {}): Promise<string[]> {
    const limit = options.lines ?? this.lines;
    const launcher = record.launcher;
    if (!launcher) return [NO_LAUNCHER_RECORDED];
    if (this.targetsCurrentTerminal(record)) return [HOST_TERMINAL_BLOCKED];
    if (launcher.type === LAUNCHER_TMUX) return this.tmuxScreen(record, tmuxTarget(launcher), limit);
    if (launcher.type === LAUNCHER_NATIVE) return this.nativeScreen(record, limit);
    const grid = await this.cmuxRenderGrid(launcher.workspaceId, limit);
    return grid ?? this.cmuxPlainScreen(record, launcher.workspaceId, limit);
  }

  /**
   * Forward literal text to the run's terminal.
   *
   * `tmux send-keys -l` and `cmux send` both take text verbatim, which keeps
   * escape sequences intact: an arrow key must arrive as one sequence, not as a
   * bracket and a letter.
   */
  async write(record: WorkflowRunRecord, data: string): Promise<void> {
    const capabilities = this.capabilities(record);
    if (!capabilities.writable)
      throw new WorkflowExecutionError({
        message: capabilities.reason ?? NO_LAUNCHER_RECORDED,
        code: 'WORKFLOW_TERMINAL_NOT_WRITABLE',
      });
    const launcher = record.launcher;
    if (launcher?.type === LAUNCHER_TMUX) {
      await this.exec(LAUNCHER_TMUX, ['send-keys', '-t', tmuxTarget(launcher), '-l', data]);
      return;
    }
    if (launcher?.type === LAUNCHER_CMUX) {
      await this.exec(LAUNCHER_CMUX, ['send', '--workspace', launcher.workspaceId, data]);
      return;
    }
    if (!record.terminalSocket || !this.native)
      throw new WorkflowLifecycleError({
        message: NATIVE_NOT_EXPOSED,
        code: 'WORKFLOW_NATIVE_TERMINAL_UNAVAILABLE',
      });
    await this.native.write(record.terminalSocket, data);
  }

  /**
   * Match the run's own terminal to the surface showing it, where the launcher
   * can do that.
   *
   * A run draws at whatever geometry its launcher gave it, so a surface
   * narrower than that shows a clipped window onto a wider screen rather than a
   * smaller rendering of it. False means the size was left alone, which is the
   * answer for a geometry too small to be worth drawing at and for a launcher
   * that cannot be told a column count.
   */
  async resize(record: WorkflowRunRecord, columns: number, rows: number): Promise<boolean> {
    if (!this.capabilities(record).resizable) return false;
    if (columns < MIN_RESIZE_COLUMNS || rows < MIN_RESIZE_ROWS) return false;
    const launcher = record.launcher;
    if (launcher?.type === LAUNCHER_TMUX) {
      const target = tmuxWindowTarget(launcher);
      await this.exec(LAUNCHER_TMUX, ['resize-window', '-t', target, '-x', String(columns), '-y', String(rows)]);
      return true;
    }
    if (!record.terminalSocket || !this.native) return false;
    await this.native.resize(record.terminalSocket, columns, rows);
    return true;
  }

  /** Connected on first use, so a host without native terminals never builds a bridge for runs that have none. */
  private get native(): NativeTerminalBridge | undefined {
    this.nativeBridge ??= connectNativeTerminal(this.runtime);
    return this.nativeBridge;
  }

  private exec(command: string, args: readonly string[]): Promise<TerminalCommandResult> {
    return this.run(command, args, { timeoutMs: this.timeoutMs });
  }

  private async tmuxScreen(record: WorkflowRunRecord, target: string, limit: number): Promise<string[]> {
    // `-e` is what keeps the pane's colour: without it tmux renders the capture
    // as plain text and every attribute is dropped at the source.
    const result = await this.exec(LAUNCHER_TMUX, ['capture-pane', '-p', '-e', '-t', target, '-S', `-${limit}`]);
    if (result.code !== 0) return [unreadable(record, LAUNCHER_TMUX, result)];
    return result.stdout.trimEnd().split('\n').slice(-limit);
  }

  private async nativeScreen(record: WorkflowRunRecord, limit: number): Promise<string[]> {
    if (!record.terminalSocket || !this.native) return [NATIVE_NOT_EXPOSED];
    try {
      return await this.native.snapshot(record.terminalSocket, { lines: limit });
    } catch (error) {
      return [`Unable to read ${record.runKey}: ${error instanceof Error ? error.message : String(error)}`];
    }
  }

  /**
   * A cmux workspace's screen WITH its colour, or undefined when this cmux
   * cannot answer that way.
   *
   * Undefined rather than an error line, because the caller has a plain-text
   * command that still works: a cmux without `terminal.replay` loses the
   * colour, not the output. A malformed payload is treated the same way.
   */
  private async cmuxRenderGrid(workspaceId: string, limit: number): Promise<string[] | undefined> {
    const result = await this.exec(LAUNCHER_CMUX, [
      'rpc',
      CMUX_REPLAY_METHOD,
      JSON.stringify({ workspace_id: workspaceId }),
    ]);
    if (result.code !== 0) return undefined;
    let payload: unknown;
    try {
      payload = JSON.parse(result.stdout);
    } catch {
      return undefined;
    }
    const parsed = S.decodeUnknownResult(terminalReplaySchema)(payload);
    if (parsed._tag === 'Failure') return undefined;
    const lines = renderGridLines(parsed.success.render_grid, limit);
    return lines.length > 0 ? lines : undefined;
  }

  /** The monochrome fallback for a cmux too old to answer `terminal.replay`. */
  private async cmuxPlainScreen(record: WorkflowRunRecord, workspaceId: string, limit: number): Promise<string[]> {
    const result = await this.exec(LAUNCHER_CMUX, [
      'read-screen',
      '--workspace',
      workspaceId,
      '--scrollback',
      '--lines',
      String(limit),
    ]);
    if (result.code !== 0) return [unreadable(record, LAUNCHER_CMUX, result)];
    return result.stdout.trimEnd().split('\n').slice(-limit);
  }
}

export const makeWorkflowTerminalLayer = (options: WorkflowTerminalServiceOptions = {}) =>
  Layer.effect(
    WorkflowTerminal,
    Effect.gen(function* () {
      return new WorkflowTerminalService(yield* WorkflowRuntimeEnv, options);
    }),
  );

export const WorkflowTerminalLayer = makeWorkflowTerminalLayer();

function unreadable(record: WorkflowRunRecord, command: string, result: TerminalCommandResult): string {
  return `Unable to read ${record.runKey}: ${result.stderr.trim() || `${command} exited ${result.code}`}`;
}
