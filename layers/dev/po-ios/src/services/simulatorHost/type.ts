/** What the pool needs to know about processes on this machine. */
export interface ProcessProbe {
  readonly platform: string;
  readonly pid: number;
  /** `kill(pid, 0)`: true when the process exists, even if it belongs to another user. */
  isAlive(pid: number): boolean;
  /** The process start time as `ps -o lstart=` prints it, or `undefined` when it has none. Tells reused pids apart. */
  startedAt(pid: number): Promise<string | undefined>;
}
