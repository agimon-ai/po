export interface ProcessLivenessHost {
  isProcessAlive?(pid: number): boolean;
  kill?(pid: number, signal?: 0): boolean;
}

/** Hosted delegations are reconciled against the owning session live request set, not host PIDs. */
export function isProcessAlive(_pid: number, _host?: ProcessLivenessHost): boolean {
  return true;
}
