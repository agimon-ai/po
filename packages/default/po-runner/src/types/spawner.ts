export type ProcessSignal = Exclude<import('effect/process').ChildProcess.Signal, 'SIGEMT'>;

/** Outcome of a finished child process. */
export interface ExitResult {
  code: number | null;
  signal: ProcessSignal | null;
  /** The pipe drain deadline elapsed before EOF. */
  outputIncomplete?: boolean;
  /** Supervisor evidence, never inferred from a numeric exit code or signal. */
  reason?: 'stopped';
  terminationReason?: 'owner_lost';
  stopReason?: string;
}

export type OutputStream = 'stdout' | 'stderr';

export interface SpawnRequest {
  /** Shell command line, run through the login shell like pi's built-in bash. */
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
  /** Detached puts the child in its own process group, so the whole tree stays killable. */
  detached: boolean;
}

export interface SpawnedProcess {
  readonly pid: number | undefined;
  onOutput(handler: (chunk: string, stream: OutputStream) => void): void;
  /** Pause both native pipes until each ordered output write finishes. */
  onOutputAwaited?(handler: (chunk: string, stream: OutputStream) => Promise<void>): void;
  onExit(handler: (result: ExitResult) => void): void;
  onError(handler: (error: Error) => void): void;
  kill(signal?: ProcessSignal): void;
  /** Lets the host process exit while the child keeps running. */
  unref(): void;
}

/** Subprocess creation as a port, so launching is testable without real processes. */
export interface ISpawner {
  spawn(request: SpawnRequest): SpawnedProcess;
}
