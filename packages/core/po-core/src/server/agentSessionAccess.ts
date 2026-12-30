import { poForbidden, PoProtocolError, type PoCall, type PoImplementation } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';

import type { PoSessionContract } from '../exports/sessionProtocol';
import { boundDeliveryActorKey } from '../services/durableQueue/receiptIdentity';
import type { DirectHarnessRuntime } from '../types/server/directHarnessRuntime';
import { STOP_ALL_OPERATION, type AgentSessionRuntime } from './agentSessionRuntimeSupport';
import type { AgentSessionBinding } from './agentSessionServe';

/** Only host-bound identity can opt an ordinary prompt into durable reconciliation. */
export async function promptReceipt(binding: AgentSessionBinding, args: string | { text: string; requestId?: string }) {
  if (typeof args === 'string' || args.text.trimStart().startsWith('/') || binding.methods || binding.forward) return;
  const clientRequestId = args.requestId;
  if (typeof clientRequestId !== 'string' || !clientRequestId.trim() || clientRequestId.length > 256) return;
  const actor = binding.humanActor;
  const actorKey = boundDeliveryActorKey(actor, binding.receiptOwnerHostId);
  if (!actorKey) return;
  if (actor?.kind === 'member' && (await binding.isActorCurrent?.(actor)) !== true)
    throw poForbidden('Prompt requires a current verified caller.');
  return { clientRequestId, actorKey };
}

export async function requireAssistant(
  runtime: Pick<DirectHarnessRuntime, 'assistantParticipation'>,
  allowOff = false,
) {
  if (!runtime.assistantParticipation) return;
  const state = await runtime.assistantParticipation();
  if (state === 'on' || (allowOff && state === 'off')) return;
  const reason = state === 'pending-off' ? 'assistant_turning_off' : 'assistant_off';
  throw new PoProtocolError({ code: 'conflict', message: reason, reason });
}

/** Legacy personal bindings have no principal or authority provider. Never infer ownership for a member. */
async function canManage(binding: AgentSessionBinding, emergency = false) {
  if (emergency && binding.humanActor?.kind === 'host' && (await binding.authorizeHostOwner?.())) return true;
  if (binding.authorizeSessionOwner) return (await binding.authorizeSessionOwner()) === true;
  return !binding.authorizeHostOwner && binding.humanActor?.kind !== 'member';
}

export async function requireManager(binding: AgentSessionBinding, command?: string) {
  // A fixed profile cannot be changed even by the owner. Refuse before dispatch without querying any catalog.
  if (binding.allowProfileHandoff === false && command && /^\/profile\s+\S/.test(command))
    throw poForbidden('Private profile admission refused.');
  if (!(await canManage(binding)) || !binding.permitted() || binding.interactive?.() === false)
    throw poForbidden('Session ownership required.');
}

export async function requireQueueAuthor(
  binding: AgentSessionBinding,
  runtime: DirectHarnessRuntime,
  id: string,
  operationId?: string,
) {
  const actor = binding.humanActor;
  if (!actor && !binding.authorizeSessionOwner && !binding.authorizeHostOwner) return;
  if (
    !actor ||
    !(await runtime.ownsQueued?.(actor, id)) ||
    // Internal inputs can join a personal run without a human author. Only explicit,
    // target-checked promotion of the owner's own message may use this exception.
    (operationId &&
      !(await runtime.ownsOperation?.(actor, operationId)) &&
      !(
        actor.kind === 'host' &&
        (await binding.personalSession?.()) &&
        (await binding.authorizeHostOwner?.()) &&
        (await binding.authorizeSessionOwner?.())
      ))
  )
    throw poForbidden('Waiting message unavailable');
}

export function legacyOperationControls<P extends Record<string, unknown>>(
  binding: AgentSessionBinding,
  direct: DirectHarnessRuntime,
  live: (ctx: PoCall<P>) => [AgentSessionRuntime, Context],
): Pick<
  PoImplementation<typeof PoSessionContract, P>,
  'abort' | 'abortOperation' | 'removeQueued' | 'promoteQueued' | 'resumeQueue' | 'clearQueue'
> {
  const authorizeStop = async (requested?: string) => {
    if (await canManage(binding, true)) return requested;
    const actor = binding.humanActor;
    const id = requested ?? (await direct.readLifecycle()).operation?.id;
    if (!id || id === STOP_ALL_OPERATION || !actor || !(await direct.ownsOperation?.(actor, id)))
      throw poForbidden('Run author or session owner required.');
    return id;
  };
  return {
    abort: async (ctx) => {
      live(ctx);
      const target = await authorizeStop();
      const [runtime, context] = live(ctx);
      return target ? runtime.abortOperation({ operationId: target }, context) : runtime.abort(context);
    },
    abortOperation: async (args, ctx) => {
      live(ctx);
      await authorizeStop(args.operationId);
      const [runtime, context] = live(ctx);
      return runtime.abortOperation(args, context);
    },
    removeQueued: async (args, ctx) => {
      live(ctx);
      if (!(await canManage(binding))) await requireQueueAuthor(binding, direct, args.id);
      const [runtime, context] = live(ctx);
      return runtime.removeQueued(args, context);
    },
    promoteQueued: async (args, ctx) => {
      live(ctx);
      await requireQueueAuthor(binding, direct, args.id, args.operationId);
      const [runtime, context] = live(ctx);
      return runtime.promoteQueued(args, context);
    },
    resumeQueue: (ctx) => {
      if (!binding.humanActor && binding.authorizeSessionOwner) throw poForbidden('Verified actor required.');
      const [runtime, context] = live(ctx);
      return runtime.resumeQueue(context, binding.humanActor);
    },
    clearQueue: async (ctx) => {
      live(ctx);
      if (!(await canManage(binding))) {
        const { queue } = await direct.readLifecycle();
        // Delete only the checked snapshot, never another arrival during authorization.
        for (const { id } of queue) await requireQueueAuthor(binding, direct, id);
        for (const { id } of queue) {
          const [runtime, context] = live(ctx);
          await runtime.removeQueued({ id }, context);
        }
        return { steering: [], followUp: [] };
      }
      const [runtime, context] = live(ctx);
      return runtime.clearQueue(context);
    },
  };
}
