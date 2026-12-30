import type { PoShellEnvironmentBinding } from '@agimon-ai/po-core/shell';

import type { BashFailureReason } from './bashResult';
import type { RtkProcessedOutput } from './rtkProcessor';
import type { ProcessSignal } from './spawner';

export interface BashRunRequest {
  command: string;
  cwd?: string;
  /** Internal package launch path. Native bypasses all terminal multiplexers. */
  backend?: 'native';
  /** Per-run environment overrides, only accepted on the native path. */
  env?: Record<string, string>;
  /**
   * Stops the command outright once it has run this long. Only meaningful
   * below the background threshold: past that the command is promoted instead.
   */
  timeoutMs?: number;
  /** Runs in the background immediately, skipping the wait entirely. */
  background?: boolean;
  /** Only the owner that watches this individual promotion requests an exit message. */
  wakeOnExit?: boolean;
  /** Runs under a pseudo terminal so the command can prompt for input. */
  interactive?: boolean;
  /**
   * Hosts the command on a terminal when a multiplexer is available and runs it
   * as a plain subprocess otherwise. `interactive` fails instead of falling back.
   */
  preferInteractive?: boolean;
  /** Preferred runner name. A colliding name gets a numbered variant. */
  name?: string;
  /** Receives bounded output snapshots while the command remains in the foreground. */
  onOutput?: (output: string) => void;
  /** Stops this run, including after promotion to a supervised background runner. */
  signal?: AbortSignal;
  /** Internal sequence mode: wait for terminal exit instead of returning on promotion. */
  waitForExit?: boolean;
  /** Commits the queued handoff before admission may start a process. */
  onQueued?: (info: { position: number; buckets: readonly string[] }, signal: AbortSignal) => Promise<void>;
  /** Rechecks durable cancellation and records the starting stage before launch. May run more than once. */
  onStarting?: () => Promise<void>;
  /** Records the real stage identity once supervision is attached. */
  onStarted?: (run: { id: string; name: string; logPath: string }) => void | Promise<void>;
  /** Trusted selection binding captured at admission, never supplied by scripts. */
  expectedBinding?: PoShellEnvironmentBinding;
  /** Session that owns the runner, so shutdown can stop what it started. */
  sessionId: string;
}

/** The command finished inside the foreground window. */
export interface CompletedRun {
  kind: 'completed';
  id: string;
  name: string;
  output: string;
  exitCode: number | null;
  signal: ProcessSignal | null;
  logPath: string;
  backend: 'rmux' | 'tmux' | 'native';
  /** Present only when an eligible completed command was safely processed by RTK. */
  rtkOutput?: RtkProcessedOutput;
  /** RTK failure notice. The command outcome and raw output remain unchanged. */
  rtkWarning?: string;
  /** True when the run was stopped by the caller's timeout rather than finishing. */
  timedOut?: boolean;
  /** True when the run was stopped by the caller's abort signal. */
  aborted?: boolean;
}

/** The command is still running and is now a supervised background runner. */
export interface PromotedRun {
  kind: 'promoted';
  id: string;
  name: string;
  pid: number;
  logPath: string;
  backend: 'rmux' | 'tmux' | 'native';
  /**
   * `requested` when the caller asked for it, `threshold` when it outlived the
   * foreground window, `interactive` when it was hosted on a terminal.
   */
  reason: 'requested' | 'threshold' | 'interactive';
}

/** The process could not be started at all, or lost supervision before it finished. */
export interface FailedRun {
  kind: 'failed';
  id: string;
  name: string;
  error: string;
  reason?: Extract<BashFailureReason, 'cancelled' | 'launch_failed' | 'supervision_failed'>;
}

export type BashRunResult = CompletedRun | PromotedRun | FailedRun;

/** Runs one bash command, promoting it to a background runner when it outlives the threshold. */
export interface IBashRunService {
  dispose?(): Promise<void>;
  run(request: BashRunRequest): Promise<BashRunResult>;
}
