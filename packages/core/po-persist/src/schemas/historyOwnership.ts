export interface HistoryOwnershipLease {
  assertQuiescent(): void | Promise<void>;
  release(): void | Promise<void>;
}

/**
 * The caller must establish ownership and stop all managed writers before this
 * adapter reads or publishes a session. The lock only covers managed writers,
 * so the boundary stays explicit.
 */
export interface HistoryOwnership {
  acquire(sourcePath: string): HistoryOwnershipLease | Promise<HistoryOwnershipLease>;
}
