import { defineMethod, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { feedbackGlobalAnswerMethod } from '../../../schemas/feedbackMethods';
import { feedbackReply } from '../_lib/feedback-methods.server';
import hostRoot from '../root.server';

export default defineMethod(
  Effect.gen(function* () {
    const root = yield* hostRoot.tag;
    const invocation = yield* PoInvocation;
    return defineServerMethod(feedbackGlobalAnswerMethod, ({ sessionId, id, revision, answers }, caller) =>
      feedbackReply(
        async () => {
          if (!root) throw new Error('Feedback is not available on this host.');
          await root.answer(sessionId, id, revision, answers, caller.hostOwner === true);
        },
        invocation,
        caller.signal,
      ),
    );
  }),
);
