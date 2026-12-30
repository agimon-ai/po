export interface PoResourceSnapshot {
  readonly cpuUtilization?: number;
  readonly parallelism?: number;
  readonly totalMemoryBytes?: number;
  readonly availableMemoryBytes?: number;
  readonly cpuPressure: boolean;
  readonly memoryPressure: boolean;
  /** Undefined keeps the embedding host's existing idle and worker policies. */
  readonly idleAfterMs?: number;
  readonly runnerWorkerBudget?: number;
  readonly heavyJobs: number;
  readonly sessionExecs: number;
  readonly hostExecs: number;
}

export interface PoResourceManager {
  snapshot(): PoResourceSnapshot;
  /** Non-blocking admission: nested runs must never wait on their parent to finish. */
  tryAcquireExec(
    session: string | symbol,
  ):
    | { readonly release: () => void }
    | { readonly scope: 'host' | 'session'; readonly active: number; readonly limit: number };
}
