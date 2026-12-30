import type { InputLifecycleEvent } from '@agimon-ai/po-agent';
import { convertToLlm } from '@agimon-ai/po-agent/sessionFormat';

import type { PoVoiceAdmissionReceipt } from '../schemas/headlessSession';
import { heldRequestId } from '../services/durableQueue';
import type { OperatorAdmissionOptions } from '../types/server/directHarnessRuntime';

export type OperatorTicket = ReturnType<typeof createTicket>;

function createTicket(options: OperatorAdmissionOptions, release: () => void, notify: (work: () => void) => void) {
  const id = crypto.randomUUID();
  const context = options.context && convertToLlm([options.context])[0];
  if (options.context && context?.role !== 'user') throw new Error('Invalid operator context');
  const input = { placementGuard: 'operator:' + id, ...(context?.role === 'user' ? { hiddenContext: context } : {}) };
  let receipt: PoVoiceAdmissionReceipt | undefined;
  let reason: string | undefined;
  function admit(handle: Pick<PoVoiceAdmissionReceipt, 'admissionKind' | 'submissionId' | 'heldEntryId'>) {
    if (!receipt) {
      receipt = {
        requestId: options.requestId,
        requestedDelivery: options.requestedDelivery,
        ...handle,
        ...(reason ? { reason } : {}),
      };
      const admitted = { ...receipt };
      notify(() => options.onAdmission?.(admitted));
    }
    return receipt;
  }
  function settle(status: string, reason?: string) {
    release();
    if (receipt) {
      const terminal = { ...receipt, status, ...(reason ? { reason } : {}) };
      notify(() => options.onSettlement?.(terminal));
    }
  }
  return {
    id,
    input,
    options,
    settle,
    check() {
      if (!options.isAuthorized()) throw new Error('Operator admission revoked');
    },
    waiting() {
      reason = 'waiting_for_tool';
    },
    held(why: string) {
      reason = why;
      return admit({ admissionKind: 'held_queue', heldEntryId: id });
    },
    submitted(submissionId: string) {
      return admit({ admissionKind: 'harness_submission', submissionId });
    },
    lifecycle(event: InputLifecycleEvent) {
      const admission = this.submitted(String(event.submissionId));
      if (event.status === 'placed')
        notify(() =>
          options.onPlacement?.({
            ...admission,
            consumingRunId: event.consumingRunId,
            effectivePlacement: event.effectivePlacement,
            entryId: String(event.entryId),
          }),
        );
      else settle(event.status, event.status === 'unanswered' ? event.reason : undefined);
    },
  };
}

/** Native IDs are activation-local, never caller-selected. A stale persisted guard fails closed. */
export function operatorReceipts(report: (error: unknown) => void) {
  // Observer failures must never turn a committed submission into a retryable admission failure.
  function notify(work: () => void) {
    try {
      work();
    } catch (error) {
      report(error);
    }
  }
  const pending = new Map<string, OperatorTicket>();
  return {
    async track<T>(
      options: OperatorAdmissionOptions | undefined,
      work: (ticket?: OperatorTicket) => Promise<T>,
    ): Promise<T> {
      if (!options) return work();
      for (const active of pending.values()) {
        if (active.options.requestId === options.requestId) throw new Error('Operator request already pending');
      }
      const ticket = createTicket({ ...options }, () => pending.delete(ticket.id), notify);
      ticket.check();
      pending.set(ticket.id, ticket);
      try {
        return await work(ticket);
      } catch (error) {
        pending.delete(ticket.id);
        throw error;
      }
    },
    authorized: (id: string) => pending.get(id)?.options.isAuthorized() === true,
    get: (id: string) => pending.get(id),
    onInputLifecycle(event: InputLifecycleEvent) {
      const key = event.requestId;
      if (key)
        pending.get(key.startsWith(heldRequestId('')) ? key.slice(heldRequestId('').length) : key)?.lifecycle(event);
    },
    dispose() {
      for (const ticket of pending.values()) ticket.settle('disposed');
    },
  };
}
