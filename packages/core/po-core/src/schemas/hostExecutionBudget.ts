/** Permit returned for expensive local work. Calling it releases the slot. */
export interface PoHostExecutionPermit {
  (): void;
  attachProcess?(pid: number): Promise<void>;
}

export interface PoHostCommandCapRule {
  readonly id: string;
  readonly limit: number;
  readonly commands: readonly string[];
}

/** Host-wide admission for expensive local work. Release only after the owned process exits. */
export interface PoHostExecutionBudget {
  acquire(
    signal?: AbortSignal,
    options?: {
      /** Omitted means the legacy heavy bucket; an empty list needs no permit. */
      buckets?: readonly string[];
      /** One-based local FIFO position at insertion. Admission waits for this callback to succeed. */
      onQueued?: (info: { position: number; buckets: readonly string[] }) => void | Promise<void>;
    },
  ): Promise<PoHostExecutionPermit>;
  getCommandCaps?(): readonly PoHostCommandCapRule[];
  /** Suggested worker count for a newly admitted noninteractive command. */
  getWorkerLimit?(): number | undefined;
  getSnapshot(): Readonly<{ running: number; queued: number; limit: number }>;
}
