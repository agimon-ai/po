/**
 * WorkflowTerminalService - Types
 *
 * The contract for reading and driving the terminal a run was launched into.
 *
 * DESIGN PATTERNS:
 * - Command execution is injected. A host that already owns an exec helper
 *   keeps using it, and a test needs neither tmux nor cmux installed
 * - Capabilities are data, not thrown errors: a surface asks what it may offer
 *   before it offers it, and shows the reason when it may not
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 *
 * AVOID:
 * - Leaking a launcher's vocabulary (pane, workspace, socket) to callers
 */

/** One command's outcome, shaped like the exec helpers a host already has. */
export interface TerminalCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface TerminalCommandOptions {
  timeoutMs: number;
}

/** Runs one multiplexer command on behalf of the service. */
export type TerminalCommandRunner = (
  command: string,
  args: readonly string[],
  options: TerminalCommandOptions,
) => Promise<TerminalCommandResult>;

/**
 * What a surface may offer for one run, and why anything is missing.
 *
 * `resizable` is false for cmux because its pane resize takes a direction and
 * an amount rather than a column count, so a cmux run keeps its own geometry.
 */
export interface WorkflowTerminalCapabilities {
  readable: boolean;
  writable: boolean;
  resizable: boolean;
  /** Present whenever something is unavailable, worded for a reader. */
  reason?: string;
}

export interface WorkflowTerminalScreenOptions {
  /** Lines of scrollback to return, newest last. */
  lines?: number;
}

/**
 * The legacy native-launcher half, reached over the run's compatibility socket.
 *
 * RMUX owns the terminal, while the detached host keeps the socket transport
 * stable for existing consumers. Injection keeps this service free of socket
 * and RMUX discovery details.
 */
export interface NativeTerminalBridge {
  snapshot(socketPath: string, options: WorkflowTerminalScreenOptions): Promise<string[]>;
  write(socketPath: string, data: string): Promise<void>;
  resize(socketPath: string, columns: number, rows: number): Promise<void>;
}

export interface WorkflowTerminalServiceOptions {
  run?: TerminalCommandRunner;
  /** Read to tell a run launched into the caller's own terminal from any other. */
  env?: Record<string, string | undefined>;
  /** Defaults to reaching the run over the socket its record names. */
  native?: NativeTerminalBridge;
  /** Per-command timeout; a multiplexer that does not answer must not hold a surface open. */
  timeoutMs?: number;
  /** Lines returned when a caller names no count. */
  lines?: number;
}
