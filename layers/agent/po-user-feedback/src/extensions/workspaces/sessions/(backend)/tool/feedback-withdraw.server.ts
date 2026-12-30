import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { FEEDBACK_WITHDRAW_TOOL_NAME } from '../../../../../constants/feedback';
import { FeedbackWithdrawParametersSchema } from '../../../../../schemas/feedbackMethods';
import sessionRoot from '../root.server';

// web-plugin-tool-renderers: ignore feedback_withdraw - uses the standard tool display on both clients.
export default defineServerTool(
  Effect.gen(function* () {
    const root = yield* sessionRoot.tag;
    return {
      name: FEEDBACK_WITHDRAW_TOOL_NAME,
      effect: 'session',
      label: 'Withdraw feedback question',
      description:
        'Withdraw a pending question you no longer need answered. Only this session’s questions can be withdrawn.',
      parameters: FeedbackWithdrawParametersSchema,
      mainAgentOnly: true,
      async execute(_toolCallId, { id }, signal) {
        signal?.throwIfAborted();
        const session = root.current();
        if (!session) throw new Error('Feedback is not kept in this session.');
        // Once admitted, let the write settle so the host can reject a disposed loan.
        const text = await session.withdraw(id);
        return { content: [{ type: 'text', text }], details: { id } };
      },
    };
  }),
);
