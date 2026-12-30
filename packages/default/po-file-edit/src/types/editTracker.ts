export interface IEditTracker {
  /** Returns whether this call was admitted for tracking. */
  start(id: string, tool: string, args: unknown, cwd: string): Promise<boolean>;
  /**
   * Closes out a call. The working directory comes back in because a bash call
   * is closed by asking git what moved under it, not only by re-reading the paths
   * the command named.
   */
  end(id: string, isError: boolean, cwd: string): Promise<void>;
  /**
   * Awaits the comparison `end` deferred so it does not hold up a tool result.
   * A caller about to clear this session's state needs it, or the comparison appends
   * behind the clear.
   */
  flush(): Promise<void>;
  /**
   * Drops the tree baseline so a new session does not inherit the last one's,
   * and takes the paths this session's own bookkeeping occupies, which must
   * never be reported as an edit.
   *
   * `isIgnored` carries the project's own ignore rules, so a path the project
   * disowns is dropped before it costs a git call, a read, or a stored blob.
   */
  reset(options?: { exclude?: readonly string[]; isIgnored?: (filePath: string) => boolean }): void;
}

/** Optional session feed. Paths are observed writes, not proof of which command authored them. */
export interface PoFileEditChanges {
  readonly sessionId: string;
  subscribe(listener: (paths: readonly string[]) => Promise<void>): () => void;
  /** Drain existing comparisons and their subscribers, without starting another scan. */
  flush(): Promise<void>;
}
