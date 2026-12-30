import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { it } from 'vitest';

import { FEEDBACK_WITHDRAW_TOOL_NAME } from '../../src/constants/feedback';
import { createAskUserHeadlessTool } from '../../src/extensions/workspaces/sessions/(backend)/_tools/askUserHeadless';
import { FeedbackWithdrawParametersSchema } from '../../src/schemas/feedbackMethods';
import type { FeedbackSession } from '../../src/services/feedbackSession/type';

it('satisfies assertToolContract for "askUserQuestion"', async () => {
  const fakeSession = {
    ask: async () => ({ id: 'q-1', route: 'card' as const }),
  } as unknown as FeedbackSession;
  const tool = createAskUserHeadlessTool(undefined, undefined, () => fakeSession);
  await assertToolContract(tool, {
    context: { sessionId: 'sess-1' } as unknown as PoHeadlessExecutionContext,
    boundedOutput: 'askUserQuestion returns a short confirmation receipt with the question id',
    args: {
      questions: [
        {
          question: 'Pick one?',
          header: 'Choice',
          options: [
            { label: 'Option A', description: 'First choice' },
            { label: 'Option B', description: 'Second choice' },
          ],
        },
      ],
    },
  });
});

it('satisfies assertToolContract for "feedback-withdraw"', async () => {
  const tool: PoHeadlessTool<typeof FeedbackWithdrawParametersSchema> = {
    name: FEEDBACK_WITHDRAW_TOOL_NAME,
    label: 'Withdraw feedback question',
    description: 'Withdraw a pending question.',
    parameters: FeedbackWithdrawParametersSchema,
    async execute(_toolCallId, { id }, signal) {
      signal?.throwIfAborted();
      return { content: [{ type: 'text', text: `Withdrew ${id}.` }], details: { id } };
    },
  };
  await assertToolContract(tool, {
    context: { sessionId: 'sess-1' } as unknown as PoHeadlessExecutionContext,
    boundedOutput: 'feedback-withdraw returns a single-line withdrawal confirmation',
    args: { id: 'q-1' },
  });
});
