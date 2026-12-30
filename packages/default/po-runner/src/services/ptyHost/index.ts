import headless, { type Terminal } from '@xterm/headless';
import { Deferred, Effect } from 'effect';

import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  LIVENESS_POLL_MS,
  MEMORY_BUFFER_FACTOR,
  NEWLINE,
  SCROLLBACK,
  TERM_GRACE_MS,
} from '../../constants/ptyHost';
import { PO_SESSION_ID_ENV } from '../../constants/session';
import type { RunnerBoundaryFailure } from '../../dataTypes/runnerBoundaryFailure';
import { rethrowRunnerCause, runnerBoundaryFailure } from '../../models/runnerBoundaryFailure';
import type { IClock } from '../../types/clock';
import type { ILogFile } from '../../types/logFile';
import type { IProcessControl } from '../../types/processControl';
import type { IPtyHost, PtyLaunchRequest, PtyRun } from '../../types/ptyHost';
import type { IPtySpawner, PtyProcess } from '../../types/ptySpawner';
import type { RunnerSettings } from '../../types/runnerSettings';
import type { ExitResult } from '../../types/spawner';
import { scrubTerminalOutput } from '../ansiScrub';
import { getResultMaxBytes } from '../runnerConfig';
import { type RunnerEffects, clockAfterEffect } from '../runnerEffects';
import { emitRunnerWarning, type RunnerHostPlatform } from '../runnerPlatform';
import { NO_TERMINAL_INPUT_ENV } from '../runnerSupervisor';

/** Enough history for the overlay to scroll without holding a whole build. */

// Use the CommonJS default export: Node cannot detect this package's named exports.
// A static import also lets server bundles include it without a live node_modules lookup.
const { Terminal: HeadlessTerminal } = headless;

export class PtyHost implements IPtyHost {
  private readonly runs = new Map<string, PtyRun>();

  constructor(
    private readonly spawner: IPtySpawner,
    private readonly logFile: ILogFile,
    private readonly processControl: IProcessControl,
    private readonly clock: IClock,
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
    private readonly settings?: RunnerSettings,
    private readonly platform?: RunnerHostPlatform,
    private readonly effects?: RunnerEffects,
  ) {}

  async launch(request: PtyLaunchRequest): Promise<PtyRun> {
    const effects = this.effects;
    if (!effects) throw new Error('PtyHost requires a Runner scope.');
    const cols = request.cols ?? DEFAULT_COLS;
    const rows = request.rows ?? DEFAULT_ROWS;
    const writer = await this.logFile.open(request.id);
    const terminal = new HeadlessTerminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    const memoryLimit = getResultMaxBytes(this.environment, this.settings) * MEMORY_BUFFER_FACTOR;

    let child: PtyProcess;
    try {
      child = await this.spawner.spawn({
        command: request.command,
        cwd: request.cwd,
        env: { ...this.environment, ...NO_TERMINAL_INPUT_ENV, [PO_SESSION_ID_ENV]: request.sessionId },
        cols,
        rows,
      });
    } catch (error) {
      terminal.dispose();
      await writer.close().catch((failure: unknown) => emitRunnerWarning(this.platform, String(failure)));
      throw error;
    }

    let buffer = '';
    let buffering = true;
    let settled = false;
    const completion = Deferred.makeUnsafe<ExitResult, RunnerBoundaryFailure>();
    const resolveCompletion = (result: ExitResult) => Deferred.doneUnsafe(completion, Effect.succeed(result));
    const rejectCompletion = (error: unknown) =>
      Deferred.doneUnsafe(completion, Effect.fail(runnerBoundaryFailure(error)));
    const dataHandlers = new Set<(data: string) => void>();

    child.onData((data) => {
      if (settled) return;
      // The terminal keeps the screen; the log keeps text worth grepping.
      terminal.write(data);
      const scrubbed = scrubTerminalOutput(data);
      void writer.append(scrubbed).catch((error: unknown) => emitRunnerWarning(this.platform, String(error)));
      if (buffering) {
        buffer += scrubbed;
        if (buffer.length > memoryLimit) buffer = buffer.slice(-memoryLimit);
      }
      for (const handler of dataHandlers) handler(data);
    });

    child.onExit(async (result) => {
      if (settled) return;
      settled = true;
      if (this.runs.get(request.name)?.pid === child.pid) this.runs.delete(request.name);
      dataHandlers.clear();
      terminal.dispose();
      try {
        await writer.close();
        resolveCompletion({ code: result.exitCode, signal: null });
      } catch (error) {
        rejectCompletion(error);
      }
    });

    const run: PtyRun = {
      id: request.id,
      name: request.name,
      pid: child.pid,
      logPath: writer.path,
      backend: 'native',
      output: async () => buffer,
      completion: () => effects.run(Deferred.await(completion)).catch(rethrowRunnerCause),
      detach: () => {
        buffering = false;
        buffer = '';
      },
      stop: () => this.stopChild(child),
      write: (text) => child.write(text),
      screen: () => renderScreen(terminal),
      onData: (handler) => {
        dataHandlers.add(handler);
        return () => dataHandlers.delete(handler);
      },
      resize: (nextCols, nextRows) => {
        child.resize(nextCols, nextRows);
        terminal.resize(nextCols, nextRows);
      },
    };

    this.runs.set(request.name, run);
    return run;
  }

  get(name: string): PtyRun | undefined {
    return this.runs.get(name);
  }

  write(name: string, text: string): boolean {
    const run = this.runs.get(name);
    if (!run) return false;
    run.write(text.endsWith(NEWLINE) ? text : `${text}${NEWLINE}`);
    return true;
  }

  list(): PtyRun[] {
    return [...this.runs.values()];
  }

  async disposeAll(): Promise<void> {
    const runs = [...this.runs.values()];
    for (const run of runs) await run.stop();
  }

  private async stopChild(child: PtyProcess): Promise<boolean> {
    if (!this.processControl.isAlive(child.pid)) return false;

    child.kill('SIGTERM');
    const deadline = this.clock.now() + TERM_GRACE_MS;
    while (this.clock.now() < deadline) {
      if (!this.processControl.isAlive(child.pid)) return true;
      if (!this.effects) throw new Error('PtyHost timers require a Runner scope.');
      await this.effects.run(clockAfterEffect(this.clock, LIVENESS_POLL_MS));
    }
    child.kill('SIGKILL');
    return !this.processControl.isAlive(child.pid);
  }
}

/** The visible rows, trimmed of trailing blanks, as plain text. */
function renderScreen(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let row = buffer.baseY; row < buffer.baseY + terminal.rows; row += 1) {
    lines.push(buffer.getLine(row)?.translateToString(true) ?? '');
  }
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines.join(NEWLINE);
}
