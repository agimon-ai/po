import type { AssistantActionReader, AssistantProgressAction } from '@agimon-ai/po-core/hubChannel';

import type { FeedbackRoot } from '../../../services/feedbackRoot/type';

/** Read the queue once, matching each session to one current host-admitted tenure. */
export function createFeedbackProgress(root: Pick<FeedbackRoot, 'cards'>): AssistantActionReader {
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
      const cards = await root.cards();
      if (!authorized()) return { coverage: 'unavailable', items: [] };
      const items: AssistantProgressAction[] = [];
      for (const card of cards) {
        if (!card.sessionId || card.lasting) continue;
        const input = sessions.get(card.sessionId);
        if (!input) continue;
        const { authorityPartition, workspaceId, sessionId, positionId, tenureId } = input;
        items.push({
          authorityPartition,
          workspaceId,
          sessionId,
          positionId,
          tenureId,
          kind: 'user_feedback',
          id: card.id,
          revision: card.revision,
          title: 'Feedback requested',
          canResolve: input.live && caller.canInteract?.(sessionId) === true,
        });
      }
      return { coverage: 'complete', items };
    },
  };
}
