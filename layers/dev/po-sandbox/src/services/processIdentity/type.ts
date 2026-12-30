export type ProcessPlatform =
  | 'aix'
  | 'android'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'openbsd'
  | 'sunos'
  | 'win32'
  | 'cygwin'
  | 'netbsd';
export type ProcessSignal = Exclude<import('effect/process').ChildProcess.Signal, 'SIGEMT'>;

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Host capabilities process identity reads through: `po/shell` and `po/fs`, never ambient Node. */
export interface ProcessIdentityDeps {
  /** Runs argv with no shell. */
  run(argv: readonly string[]): Promise<CommandResult>;
  /** A file's text, or undefined when it cannot be read. */
  readText(filePath: string): Promise<string | undefined>;
  readonly platform: ProcessPlatform;
  /** The hub's own pid, never counted as a sandbox process. */
  readonly hubPid: number;
}

/** What identifies one process across pid reuse. */
export interface ProcessInfo {
  readonly startTime: string;
  readonly command: string;
}
