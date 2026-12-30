export interface ProcessLivenessHost {
  isProcessAlive?(pid: number): boolean;
  kill?(pid: number, signal?: 0): boolean;
}

/**
 * Is a process still running?
 *
 * Delegates to the injected host process service when available. Without a
 * host capable of probing PIDs, fails safe by returning `true` so work is
 * never treated as orphaned without proof the owning process is gone.
 */
export function isProcessAlive(pid: number, host?: ProcessLivenessHost): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!host) return true;
  if (host.isProcessAlive) return host.isProcessAlive(pid);
  if (!host.kill) return true;
  try {
    host.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}
