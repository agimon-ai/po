import { defineMethod, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { feedbackReply } from '../../../../(backend)/_lib/feedback-methods.server';
import { feedbackDeclineMethod } from '../../../../../schemas/feedbackMethods';
import sessionRoot from '../root.server';

export default defineMethod(
  Effect.gen(function* () {
    const root = yield* sessionRoot.tag;
    const invocation = yield* PoInvocation;
    return defineServerMethod(feedbackDeclineMethod, ({ id, revision }, caller) =>
      feedbackReply(
        async () => {
          const session = root.current();
          if (!session) throw new Error('Feedback is not kept in this session.');
          await session.decline(id, revision, caller.hostOwner === true);
        },
        invocation,
        caller.signal,
      ),
    );
  }),
);
