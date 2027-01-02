import type { AssistantActionReader, AssistantProgressAction } from '@agimon-ai/po-core/hubChannel';

import type { ApprovalRoot } from '../../../services/approvalRoot/type';

/** Read the queue once, matching each session to one current host-admitted tenure. */
export function createApprovalProgress(root: Pick<ApprovalRoot, 'open'>): AssistantActionReader {
  return {
    async read(inputs, caller) {
      const authorized = () =>
        caller.hostOwner === true &&
        caller.actor?.kind === 'host' &&
        !caller.accountRelayApproval &&
        !caller.signal?.aborted &&
        inputs.every((input) => input.current());
      const sessions = new Map(inputs.map((input) => [input.sessionId, input]));
      if (sessions.size !== inputs.length || !authorized()) return { coverage: 'unavailable', items: [] };
      const cards = await root.open();
      if (!authorized()) return { coverage: 'unavailable', items: [] };
      const items: AssistantProgressAction[] = [];
      for (const card of cards) {
        if (card.state !== 'pending' || card.sessionGone) continue;
        const input = sessions.get(card.sessionId);
        if (!input || (card.workspaceId !== undefined && card.workspaceId !== input.workspaceId)) continue;
        const { authorityPartition, workspaceId, sessionId, positionId, tenureId } = input;
        items.push({
          authorityPartition,
          workspaceId,
          sessionId,
          positionId,
          tenureId,
          kind: 'approval',
          id: card.id,
          revision: card.revision,
          title: card.description.title,
          ...(card.description.details?.length
            ? { details: card.description.details.slice(0, 2).map(({ label, value }) => ({ label, value })) }
            : {}),
          canResolve: input.live && caller.canInteract?.(sessionId) === true,
        });
      }
      return { coverage: 'complete', items };
    },
  };
}
