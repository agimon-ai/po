import { Value } from 'typebox/value';

import {
  ExecutionAdmissionSchema,
  type ExecutionAdmission,
  type ExecutionReceipt,
  type RemoteExecutionService,
} from '../../../schemas/remoteExecution';
import { sha256 } from '../../../services/runtimeIdentity';
import type { ChildRunSupervisor } from './childRunSupervisor';

type ChildAdmission = Extract<ExecutionAdmission, { kind: 'child' }>;
type ChildStart = Omit<ChildAdmission, 'kind' | 'parentGeneration'>;

export interface RemoteChildBinding {
  readonly execution: RemoteExecutionService;
  readonly parentGeneration: number;
  /** The same parent-scoped journal reserved by execution.admit. Never stores prompts. */
  readonly journal: {
    child(
      attemptId: string,
    ): Promise<{ delegationId: string; parentGeneration: number; cancelled: boolean; cursor?: string } | undefined>;
    cancelChild(attemptId: string, parentGeneration: number): Promise<boolean>;
    advanceCursor(attemptId: string, previous: string | undefined, cursor: string): Promise<boolean>;
  };
}

function unavailable() {
  return new Error('Remote child unavailable.');
}

/** Shutdown detaches like a local child. Only explicit parent cancellation stops a durable run. */
export function createRemoteChildren(binding: RemoteChildBinding, supervisor: Pick<ChildRunSupervisor, 'isClosed'>) {
  const { execution, parentGeneration, journal } = binding;
  async function owned(attemptId: string) {
    const child = await journal.child(attemptId);
    if (!child || child.parentGeneration !== parentGeneration || supervisor.isClosed()) throw unavailable();
    return child;
  }
  function checked(attemptId: string, receipt: ExecutionReceipt, input?: ChildAdmission) {
    if (receipt.attemptId !== attemptId) throw unavailable();
    if (receipt.state === 'registered') {
      const { kind, target } = receipt.ref;
      const placement = input?.placement;
      if (
        kind !== 'child' ||
        (input && target.workspaceId !== input.workspaceId) ||
        (placement?.mode === 'host' &&
          (placement.target.networkId !== target.networkId || placement.target.hostId !== target.hostId))
      )
        throw unavailable();
    }
    return receipt;
  }
  async function reconcile(attemptId: string) {
    const child = await owned(attemptId);
    const receipt = await execution.read(attemptId);
    if (!receipt) return undefined;
    checked(attemptId, receipt);
    // Replay the same fenced control after an uncertain reply or a cancellation during pending admission.
    if (child.cancelled && receipt.state === 'registered') {
      await execution.control({
        action: 'cancel',
        attemptId,
        generation: receipt.generation,
        controlId: 'parent-cancel:' + sha256(attemptId),
      });
    }
    return receipt;
  }
  async function guarded<T>(operation: () => Promise<T>) {
    try {
      if (supervisor.isClosed()) throw unavailable();
      return await operation();
    } catch {
      throw unavailable();
    }
  }
  return {
    start: ({ attemptId, workspaceId, placement, prompt, delegationId }: ChildStart) =>
      guarded(async () => {
        const input: ChildAdmission = {
          kind: 'child',
          attemptId,
          workspaceId,
          placement,
          prompt,
          delegationId,
          parentGeneration,
        };
        if (placement.mode === 'local' || !Value.Check(ExecutionAdmissionSchema, input)) throw unavailable();
        // A lost reply is uncertain, never a reason to create a local lane or launch again.
        const receipt = await execution.admit(input).catch(async () => {
          const child = await journal.child(attemptId);
          if (!child) return undefined;
          if (child.parentGeneration !== parentGeneration || child.delegationId !== delegationId) throw unavailable();
          return execution.read(attemptId);
        });
        return checked(attemptId, receipt ?? { attemptId, state: 'pending' }, input);
      }),
    read: (attemptId: string) => guarded(() => reconcile(attemptId)),
    observe: ({ attemptId, limit }: { attemptId: string; limit?: number }) =>
      guarded(async () => {
        const { cursor } = await owned(attemptId);
        const receipt = await execution.read(attemptId);
        if (!receipt || checked(attemptId, receipt).state !== 'registered' || supervisor.isClosed())
          throw unavailable();
        return { ...(await execution.observe({ attemptId, cursor, limit })), previous: cursor };
      }),
    // Advance only after the parent has durably consumed the page, never on delivery alone.
    acknowledge: (attemptId: string, previous: string | undefined, cursor: string) =>
      guarded(async () => {
        await owned(attemptId);
        return journal.advanceCursor(attemptId, previous, cursor);
      }),
    cancel: (attemptId: string) =>
      guarded(async () => {
        if (!(await journal.cancelChild(attemptId, parentGeneration))) throw unavailable();
        return reconcile(attemptId);
      }),
  };
}
