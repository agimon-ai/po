import { COMPLETED_STATE } from '../../constants/reconcile';
import type { ILauncher } from '../../types/launcher';
import type { IProcessControl } from '../../types/processControl';
import type { IRmuxBackend } from '../../types/rmuxBackend';
import type { IRunnerRegistry, RunnerRecord, RunnerTerminationIntent } from '../../types/runnerRegistry';
import { NodeProcessControl, type ProcessControlHost } from '../processControl';

const MULTIPLEXER_BACKENDS = new Set(['rmux', 'tmux']);

interface ReconcileDependencies {
  registry: IRunnerRegistry;
  launcher: ILauncher;
  rmuxBackend: IRmuxBackend;
  processControl: IProcessControl;
  currentHostPid: number;
  startup: boolean;
  /** Same-host restart cleanup belongs only to this session. */
  startupSessionId?: string;
  active?: readonly RunnerRecord[];
}

export interface RunnerReconcileResult {
  reclaimed: string[];
  errors: string[];
}

export async function stopRunnerProcess(
  record: RunnerRecord,
  launcher: ILauncher,
  rmuxBackend: IRmuxBackend,
  termination?: { registry: IRunnerRegistry; intent: RunnerTerminationIntent },
  processControl?: IProcessControl,
  host?: ProcessControlHost,
): Promise<boolean> {
  if (record.processLease) {
    if (!termination?.registry.processAlive) return false;
    if (!(await termination.registry.processAlive(record))) return true;
  }
  if (termination) await termination.registry.requestTermination(record.id, termination.intent, record.sessionId);
  if (MULTIPLEXER_BACKENDS.has(record.backend) && record.backendTarget) {
    await rmuxBackend.stop(record.backendTarget, record.pid);
  } else {
    if (record.processLease) return termination?.registry.stopLeasedProcess?.(record) ?? false;
    await launcher.stop(record.pid);
  }
  const control = processControl ?? new NodeProcessControl(host);
  return !control.isAlive(record.pid);
}

/** Repairs active registry entries that lost their original completion observer. */
export async function reconcileActiveRunners(dependencies: ReconcileDependencies): Promise<RunnerReconcileResult> {
  const result: RunnerReconcileResult = { reclaimed: [], errors: [] };
  const active = dependencies.active ?? (await dependencies.registry.list());
  for (const record of active) {
    try {
      const persisted = await dependencies.registry.get(record.id, record.sessionId);
      if (persisted?.state === COMPLETED_STATE) {
        await dependencies.registry.release(record.id, record.sessionId);
        result.reclaimed.push(record.id);
        continue;
      }

      const rmuxOutcome = MULTIPLEXER_BACKENDS.has(record.backend)
        ? await dependencies.rmuxBackend.readOutcome(record.id, record.sessionId)
        : undefined;
      if (rmuxOutcome) {
        await dependencies.registry.complete(
          record.id,
          {
            reason:
              rmuxOutcome.reason ??
              (rmuxOutcome.signal ? 'signaled' : rmuxOutcome.code === 0 ? COMPLETED_STATE : 'failed'),
            code: rmuxOutcome.code,
            signal: rmuxOutcome.signal,
            ...(rmuxOutcome.terminationReason ? { terminationReason: rmuxOutcome.terminationReason } : {}),
            ...(rmuxOutcome.stopReason ? { stopReason: rmuxOutcome.stopReason } : {}),
          },
          record.sessionId,
        );
        result.reclaimed.push(record.id);
        continue;
      }

      const alive = dependencies.registry.processAlive
        ? await dependencies.registry.processAlive(record)
        : dependencies.processControl.isAlive(record.pid);
      if (!alive) {
        await dependencies.registry.complete(
          record.id,
          { reason: 'backend_lost', code: null, signal: null },
          record.sessionId,
        );
        result.reclaimed.push(record.id);
        continue;
      }

      const previousRuntime =
        dependencies.startup &&
        record.hostPid === dependencies.currentHostPid &&
        record.sessionId === dependencies.startupSessionId;
      const ownerLost = !dependencies.processControl.isAlive(record.hostPid);
      if (!previousRuntime && !ownerLost) continue;

      const stopped = await stopRunnerProcess(
        record,
        dependencies.launcher,
        dependencies.rmuxBackend,
        {
          registry: dependencies.registry,
          intent: {
            reason: 'stopped',
            terminationReason: ownerLost ? 'owner_lost' : 'parent_session_cleanup',
            stopReason: 'owner session ended',
          },
        },
        dependencies.processControl,
      );
      if (!stopped) {
        result.errors.push(`Could not stop orphaned runner ${record.id}`);
        continue;
      }
      await dependencies.registry.complete(
        record.id,
        {
          reason: 'stopped',
          code: null,
          signal: 'SIGTERM',
          stopReason: 'owner session ended',
        },
        record.sessionId,
      );
      result.reclaimed.push(record.id);
    } catch (error) {
      result.errors.push(`Could not reconcile runner ${record.id}: ${String(error)}`);
    }
  }
  return result;
}
