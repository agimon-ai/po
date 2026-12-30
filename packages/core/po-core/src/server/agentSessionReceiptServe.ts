import { poForbidden, PoProtocolError, type PoServeSelf } from '@agimon-ai/po-contract';

import {
  PoSessionDeliveryContract,
  PoSessionPromptReceiptContract,
  PoSessionTargetedSteerContract,
} from '../exports/sessionProtocol';
import { boundDeliveryActorKey } from '../services/durableQueue/receiptIdentity';
import type { serveSessionHistory } from './agentSessionHistoryServe';
import { VIEW_ONLY } from './agentSessionServe';

/** Both receipt sidecars are local to the authoritative session and its verified caller. */
export function serveSessionReceipts<P extends Record<string, unknown>>(
  ...[server, resolve, openSidecarCore, contextOf]: Parameters<typeof serveSessionHistory<P>>
) {
  const openReceipts = (sessionId: string, principal: P, self: PoServeSelf, name: string) => {
    const binding = resolve(sessionId, principal);
    if (binding === undefined) throw poForbidden(`No session ${sessionId}`);
    if (binding.forward !== undefined || binding.options === undefined || binding.methods !== undefined) {
      binding.onRelease?.();
      throw new PoProtocolError({ code: 'not_found', message: `${name} is not served on this route.` });
    }
    const actor = binding.humanActor && { ...binding.humanActor };
    const actorKey = boundDeliveryActorKey(actor, binding.receiptOwnerHostId);
    const opened = openSidecarCore(self, sessionId, 'delivery', binding, binding.options);
    self.subscribe(() => () => binding.onRelease?.());
    const guard = async () => {
      if (!actorKey || (actor?.kind === 'member' && (await binding.isActorCurrent?.(actor)) !== true))
        throw poForbidden('Delivery requires a current verified caller.');
      if (!binding.permitted()) throw poForbidden('This session belongs to Desktop.');
      if (binding.interactive?.() === false) throw poForbidden(VIEW_ONLY);
      return actorKey;
    };
    return { opened, guard, actor, binding };
  };
  server.serve(PoSessionTargetedSteerContract, ({ sessionId }, principal, self) => {
    const { opened, guard, actor, binding } = openReceipts(
      sessionId,
      principal,
      self,
      PoSessionTargetedSteerContract.name,
    );
    return {
      steer: async ({ targetOperationId, ...args }, ctx) => {
        const actorKey = await guard();
        if (!targetOperationId.trim() || !args.requestId.trim() || args.text.trimStart().startsWith('/'))
          throw new PoProtocolError({ code: 'conflict', message: 'Invalid Steer request.' });
        binding.onPersonMessage?.(args.text);
        await opened.value.runtime.prompt(
          { ...args, waitFor: 'accepted' },
          contextOf(ctx),
          binding.client,
          actor,
          binding.mediaRegistration?.(),
          { actorKey, clientRequestId: args.requestId, expectedRunId: targetOperationId },
        );
      },
    };
  });
  server.serve(PoSessionPromptReceiptContract, ({ sessionId }, principal, self) => {
    const { opened, guard } = openReceipts(sessionId, principal, self, PoSessionPromptReceiptContract.name);
    return {
      lookupReceipt: async ({ clientRequestId }, ctx) => {
        const actorKey = await guard();
        const result = await opened.value.runtime.lookupPromptReceipt?.(clientRequestId, actorKey, contextOf(ctx));
        await guard();
        return result ?? { status: 'not_seen' as const };
      },
    };
  });
  server.serve(PoSessionDeliveryContract, ({ sessionId }, principal, self) => {
    const { opened, guard, actor } = openReceipts(sessionId, principal, self, PoSessionDeliveryContract.name);
    return {
      submit: async (args, ctx) => opened.value.runtime.submitDelivery(args, await guard(), contextOf(ctx), actor),
      lookupReceipt: async (args, ctx) => {
        const result = await opened.value.runtime.lookupDeliveryReceipt(args, await guard(), contextOf(ctx));
        await guard();
        return result;
      },
    };
  });
}
