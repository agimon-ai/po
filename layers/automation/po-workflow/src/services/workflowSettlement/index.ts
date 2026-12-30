import type {
  PoWorkflowRunRef,
  PoWorkflowSettlementOutcome,
  PoWorkflowSettlementRequest,
} from '@agimon-ai/po-core/workflow';

import { WorkflowLifecycleError } from '../../dataTypes/workflowErrors';
import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';

/** `unsupported` is a coordinator without a settle hook: it manages what it holds itself. */
export type WorkflowSettlementDelivery = 'delivered' | 'unsupported' | 'unavailable';

/** What a terminal bound generation is owed and not yet acknowledged, or undefined when nothing is. */
export function owedSettlement(record: WorkflowRunRecord): PoWorkflowSettlementOutcome | undefined {
  const admission = record.admission;
  if (!admission?.binding || record.stage === 'running' || admission.settlement?.delivered === true) return undefined;
  return admission.settlement?.outcome ?? record.outcome ?? (record.stage === 'completed' ? 'success' : 'interrupted');
}

export interface WorkflowSettlementOptions {
  /** Settlements are delivered by the session that launched the run, where its coordinator is registered. */
  readonly sessionId: string;
  readonly signal: AbortSignal;
  registries(): Promise<readonly WorkflowRegistryService[]>;
  mountedRegistries?(): readonly WorkflowRegistryService[];
  settle(request: PoWorkflowSettlementRequest): Promise<WorkflowSettlementDelivery>;
  report(error: unknown, phase: string, target?: string): void;
}

/**
 * Durable settlement delivery. A held lock is released only through its coordinator, so every owed
 * settlement is retried (on coordinator registration and whenever a run settles) until acknowledged.
 */
export function createWorkflowSettlement(options: WorkflowSettlementOptions) {
  let sweeping: Promise<void> | undefined;
  let again = false;

  // Keep acknowledgements across failed writes. Across restarts coordinators still need their durable epoch fence.
  const pending = new Set<string>();

  // Only reads and the generation-guarded acknowledgement may be retried.
  const retryOnce = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (options.signal.aborted) throw error;
      return work();
    }
  };

  const deliverOne = async (
    registry: WorkflowRegistryService,
    record: WorkflowRunRecord,
    attempted: Set<string>,
  ): Promise<void> => {
    const outcome = owedSettlement(record);
    const admission = record.admission;
    if (!outcome || !admission?.binding || admission.launcherSessionId !== options.sessionId) return;
    const key = JSON.stringify([registry.authorityId, record.runId, admission.binding.epoch.operationId, outcome]);
    if (attempted.has(key)) return;
    attempted.add(key);
    if (!pending.has(key)) {
      const run = registry.runRef(record);
      if (!run) return;
      const delivery = await options.settle({
        binding: structuredClone(admission.binding),
        run,
        outcome,
        ...(record.failedJob === undefined ? {} : { failedJob: record.failedJob }),
        ownerSessionId: admission.ownerSessionId,
        launcherSessionId: admission.launcherSessionId,
        signal: options.signal,
      });
      if (delivery === 'unavailable') {
        // A concurrent coordinator registration may have made it available.
        attempted.delete(key);
        return;
      }
      pending.add(key);
    }
    try {
      const saved = await retryOnce(() => registry.recordSettlement(record, { outcome, delivered: true }, outcome));
      if (saved) pending.delete(key);
      else
        options.report(
          new WorkflowLifecycleError({ message: 'Workflow settlement acknowledgement was not applied.' }),
          'settlement_persist',
          record.runId,
        );
    } catch (error) {
      options.report(error, 'settlement_persist', record.runId);
    }
  };

  const sweep = async (attempted: Set<string>): Promise<void> => {
    if (options.signal.aborted) return;
    let registries: readonly WorkflowRegistryService[];
    try {
      registries = await retryOnce(() => options.registries());
    } catch (error) {
      if (options.signal.aborted) return;
      options.report(error, 'settlement_discovery');
      registries = options.mountedRegistries?.() ?? [];
    }
    for (const registry of new Set(registries)) {
      if (options.signal.aborted) return;
      let records: WorkflowRunRecord[];
      try {
        records = await retryOnce(() => registry.listRuns());
      } catch (error) {
        if (options.signal.aborted) return;
        options.report(error, 'settlement_list_runs', registry.authorityId);
        continue;
      }
      for (const record of records) {
        if (options.signal.aborted) return;
        try {
          await deliverOne(registry, record, attempted);
        } catch (error) {
          // The settlement stays owed and is retried on the next sweep.
          options.report(error, 'settlement_delivery', record.runId);
        }
      }
    }
  };

  /** Coalesces concurrent requests into one sweep, plus one more if a request arrived mid-sweep. */
  const deliver = (): Promise<void> => {
    if (sweeping) {
      again = true;
      return sweeping;
    }
    sweeping = (async () => {
      const attempted = new Set<string>();
      do {
        again = false;
        await sweep(attempted);
      } while (again && !options.signal.aborted);
    })().finally(() => {
      sweeping = undefined;
    });
    return sweeping;
  };

  /**
   * A person gives up a failed bound run: its coordinator releases what it holds and the run is never
   * recovered. Takes the recovery claim so it cannot race a recovery of the same run.
   */
  const abandon = async (registry: WorkflowRegistryService, run: PoWorkflowRunRef): Promise<void> => {
    const record = await registry.readRunByKey(run.registryWorkspace, 'error', run.runKey);
    if (record.runId !== run.runId) throw new WorkflowLifecycleError({ message: 'Workflow run generation changed.' });
    if (!record.admission?.binding)
      throw new WorkflowLifecycleError({ message: 'This run holds no lock, so there is nothing to abandon.' });
    if (record.admission.settlement?.outcome === 'abandoned') {
      void deliver();
      return;
    }
    const claim = await registry.claimRunRecovery(record.workspace, record.runKey, options.sessionId);
    try {
      if (!(await registry.recordSettlement(record, { outcome: 'abandoned', delivered: false })))
        throw new WorkflowLifecycleError({ message: 'Workflow run changed before it could be abandoned.' });
    } finally {
      await registry.releaseRunRecoveryClaim(record.workspace, record.runKey, claim.claimId);
    }
    await deliver();
  };

  return { deliver, abandon };
}

export type WorkflowSettlement = ReturnType<typeof createWorkflowSettlement>;
