/** Durable Object shards have no OS process. Zero also skips process-liveness checks during cleanup. */
export function cacheProcessIdentity(): { pid: number; ppid: number } {
  return { pid: 0, ppid: 0 };
}

/** Worker shards have no operating system process to probe. */
export function isProcessAlive(_pid: number): boolean {
  return false;
}
