import { defineMethod, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { FEEDBACK_SNAPSHOT_PAGE } from '../../../constants/feedback';
import { feedbackSnapshotMethod } from '../../../schemas/feedbackMethods';
import { runFeedback } from '../../../services/feedbackSession';
import hostRoot from '../root.server';

export default defineMethod(
  Effect.gen(function* () {
    const root = yield* hostRoot.tag;
    const invocation = yield* PoInvocation;
    return defineServerMethod(feedbackSnapshotMethod, async (input, caller) => {
      const detail = 'sessionId' in input ? input : undefined;
      const offset = 'offset' in input ? input.offset : 0;
      const permitted = () =>
        !!caller.connectionId &&
        !caller.signal?.aborted &&
        caller.actor?.kind === 'host' &&
        caller.hostOwner === true &&
        !caller.accountRelayApproval;
      if (!root || !permitted()) return { cards: [], nextOffset: null };
      const records = await runFeedback(invocation, caller.signal, () =>
        detail ? root.cards(detail.sessionId) : root.cards(undefined, { offset, limit: FEEDBACK_SNAPSHOT_PAGE + 1 }),
      );
      if (!permitted()) return { cards: [], nextOffset: null };
      const page = detail
        ? records.filter(
            (card) =>
              card.sessionId === detail.sessionId && card.id === detail.id && card.revision === detail.expectedRevision,
          )
        : records;
      const app = caller.interactiveChannel === 'phone' || caller.interactiveChannel === 'web';
      return {
        cards: page
          .slice(0, FEEDBACK_SNAPSHOT_PAGE)
          .filter((card) => app || !card.sessionId || !root?.voiceActive?.(card.sessionId))
          .map((card) => ({
            ...card,
            questions: card.questions.map((question) => ({
              ...question,
              options: question.options.map((option) => ({ ...option })),
            })),
          })),
        nextOffset: FEEDBACK_SNAPSHOT_PAGE < page.length ? offset + FEEDBACK_SNAPSHOT_PAGE : null,
      };
    });
  }),
);
