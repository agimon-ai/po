/**
 * Portable runtime-agnostic types and helpers for edge-reachable workflow modules.
 * Keeps Node runtime types and built-in imports confined to Node-only host and loader modules.
 */

export type WorkflowSignal =
  | 'SIGABRT'
  | 'SIGALRM'
  | 'SIGBUS'
  | 'SIGCHLD'
  | 'SIGCONT'
  | 'SIGFPE'
  | 'SIGHUP'
  | 'SIGILL'
  | 'SIGINT'
  | 'SIGIO'
  | 'SIGIOT'
  | 'SIGKILL'
  | 'SIGPIPE'
  | 'SIGPOLL'
  | 'SIGPROF'
  | 'SIGPWR'
  | 'SIGQUIT'
  | 'SIGSEGV'
  | 'SIGSTKFLT'
  | 'SIGSTOP'
  | 'SIGSYS'
  | 'SIGTERM'
  | 'SIGTRAP'
  | 'SIGTSTP'
  | 'SIGTTIN'
  | 'SIGTTOU'
  | 'SIGUNUSED'
  | 'SIGURG'
  | 'SIGUSR1'
  | 'SIGUSR2'
  | 'SIGVTALRM'
  | 'SIGWINCH'
  | 'SIGXCPU'
  | 'SIGXFSZ'
  | 'SIGBREAK'
  | 'SIGLOST'
  | 'SIGINFO';

/** Portable structural subset of a readable child-process stream. */
export interface WorkflowReadableStream {
  readonly readableEnded?: boolean;
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: 'end' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown;
  once(event: 'end' | 'close' | 'error', listener: () => void): unknown;
}

/** Portable structural subset of a writable child-process stream. */
export interface WorkflowWritableStream {
  on(event: 'error', listener: (error: Error) => void): unknown;
  end(chunk?: string | Uint8Array): unknown;
}

/** Portable subset of child-process stdio configuration. */
export type WorkflowStdioOption = 'pipe' | 'ignore' | 'inherit';

/** Portable subset of child-process spawn options. */
export interface WorkflowSpawnOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdio?: [WorkflowStdioOption, WorkflowStdioOption, WorkflowStdioOption] | WorkflowStdioOption;
  readonly detached?: boolean;
  readonly shell?: boolean | string;
}

/** Portable structural subset of a spawned child process. */
export interface WorkflowProcess {
  readonly pid?: number | undefined;
  readonly killed: boolean;
  readonly stdin: WorkflowWritableStream | null;
  readonly stdout: WorkflowReadableStream | null;
  readonly stderr: WorkflowReadableStream | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal: WorkflowSignal | null) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal: WorkflowSignal | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit' | 'close', listener: (code: number | null, signal: WorkflowSignal | null) => void): unknown;
  kill(signal?: WorkflowSignal | number): boolean;
}

/** Portable structural subset of a line-based interactive prompt reader. */
export interface WorkflowPromptReader {
  on(event: 'line', listener: (line: string) => void): unknown;
  on(event: 'SIGINT' | 'close', listener: () => void): unknown;
  close(): void;
}

/** Portable timer handle returned by `setTimeout` / `setInterval`. */
export type WorkflowTimer = ReturnType<typeof setTimeout>;

/** Return the string `code` property of an errno-like error, if present. */
export function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error as { code?: unknown };
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}
