/** Process metadata used by Node's persisted optimizer shards. */
export function cacheProcessIdentity(): { pid: number; ppid: number } {
  return { pid: process.pid, ppid: process.ppid };
}

/** A process that exists but is owned by someone else is still alive. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM';
  }
}
