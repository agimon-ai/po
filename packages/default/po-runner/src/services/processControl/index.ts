import type { PoHostProcessService } from '@agimon-ai/po-core/serverPlugin';

import { LIVENESS_PROBE } from '../../constants/processControl';
import type { IProcessControl } from '../../types/processControl';
import type { ProcessSignal } from '../../types/spawner';
import type { RunnerHostPlatform } from '../runnerPlatform';

type HostProcessSignal = Exclude<Parameters<NonNullable<PoHostProcessService['kill']>>[1], 0 | undefined>;

const HOST_PROCESS_SIGNALS: ReadonlySet<string> = new Set<HostProcessSignal>([
  'SIGINT',
  'SIGTERM',
  'SIGKILL',
  'SIGHUP',
  'SIGQUIT',
  'SIGUSR1',
  'SIGUSR2',
]);

function isHostProcessSignal(signal: ProcessSignal): signal is HostProcessSignal {
  return HOST_PROCESS_SIGNALS.has(signal);
}

function isValidPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isAliveAfterKillError(error: unknown): boolean {
  // An inaccessible process is not evidence of exit.
  return errorCode(error) !== 'ESRCH';
}

function isHostGrantExpired(error: unknown): boolean {
  return typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'HostGrantExpired';
}

export type ProcessControlHost = Pick<RunnerHostPlatform, 'hostProcess'> | PoHostProcessService;

function resolveHostProcess(host: ProcessControlHost | undefined): PoHostProcessService | undefined {
  if (host === undefined) return undefined;
  return 'hostProcess' in host ? host.hostProcess : host;
}

function requireHostProcess(hostProcess: PoHostProcessService | undefined): PoHostProcessService {
  if (hostProcess === undefined) {
    throw new Error('NodeProcessControl requires an injected ProcessControlHost.');
  }
  return hostProcess;
}

/**
 * Wraps an injected `HostProcess` (`kill` / `isProcessAlive`) for liveness
 * probing and process-group signaling.
 */
export class NodeProcessControl implements IProcessControl {
  private readonly hostProcess: PoHostProcessService | undefined;

  constructor(host?: ProcessControlHost) {
    this.hostProcess = resolveHostProcess(host);
  }

  isAlive(pid: number): boolean {
    const hostProcess = requireHostProcess(this.hostProcess);
    if (!isValidPid(pid)) return false;

    if (hostProcess.kill !== undefined) {
      try {
        return hostProcess.kill(pid, LIVENESS_PROBE);
      } catch (error) {
        if (isHostGrantExpired(error)) throw error;
        return isAliveAfterKillError(error);
      }
    }
    if (hostProcess.isProcessAlive !== undefined) {
      return hostProcess.isProcessAlive(pid);
    }
    return false;
  }

  signalGroup(pid: number, signal: ProcessSignal): boolean {
    const hostProcess = requireHostProcess(this.hostProcess);
    if (!isValidPid(pid)) return false;

    // Windows lacks POSIX process groups; negative PIDs fail there, so signal the pid directly.
    const targetPid = hostProcess.platform === 'win32' ? pid : -pid;
    if (hostProcess.kill === undefined || !isHostProcessSignal(signal)) return false;
    try {
      return hostProcess.kill(targetPid, signal);
    } catch (error) {
      if (isHostGrantExpired(error)) throw error;
      return false;
    }
  }
}
