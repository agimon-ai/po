import { type PoHeadlessTool, type PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';

import { FEEDBACK_TEXT } from '../../../../../constants/feedback';
import { ASK_USER_QUESTION_TOOL_NAME } from '../../../../../constants/tool';
import type { QuestionParams } from '../../../../../schemas/questionnaire';
import { QuestionParamsSchema } from '../../../../../schemas/questionnaire';
import { runFeedback } from '../../../../../services/feedbackSession';
import type { FeedbackSession } from '../../../../../services/feedbackSession/type';
import { QuestionnaireCoordinator } from '../../../../../services/questionnaireCoordinator';
import { runQuestionnaire, type QuestionnaireInteraction } from '../../../../../services/questionnaireService';
import { buildQuestionnaireResponse, buildToolResult } from '../../../../../services/responseService';
import { validateQuestionnaire } from '../../../../../services/validationService';
import type { QuestionnaireResult } from '../../../../../types/questionnaire';

function output(result: {
  content: Array<{ type: 'text'; text: string }>;
  details: QuestionnaireResult;
}): PoHeadlessToolResult {
  return { content: result.content, details: result.details };
}

export function createAskUserHeadlessTool(
  coordinator?: QuestionnaireCoordinator,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => formatMessage(fallback, vars),
  feedback?: () => FeedbackSession | undefined,
): PoHeadlessTool<typeof QuestionParamsSchema> {
  const tool: PoHeadlessTool<typeof QuestionParamsSchema> = {
    name: ASK_USER_QUESTION_TOOL_NAME,
    effect: 'session',
    label: 'Ask User Question',
    description: 'Ask the user one or more structured questions during execution.',
    parameters: QuestionParamsSchema,
    promptSnippet: 'Ask the user structured questions when requirements are ambiguous',
    executionMode: 'serial',
    mainAgentOnly: true,
    async execute(_toolCallId, parameters, signal, _onUpdate, executionContext) {
      signal?.throwIfAborted();
      const params = parameters as QuestionParams;
      const validation = validateQuestionnaire(params);
      if (!validation.ok) {
        return output(buildToolResult(validation.message, { answers: [], cancelled: true, error: validation.error }));
      }
      const session = feedback?.();
      if (session) {
        const receipt = await runFeedback(coordinator?.invocation, signal, (request) =>
          session.ask(_toolCallId, params, request),
        );
        return {
          content: [
            {
              type: 'text',
              text: ('route' in receipt ? FEEDBACK_TEXT.manager : FEEDBACK_TEXT.asked).replace('{id}', receipt.id),
            },
          ],
          details: receipt,
        };
      }
      const activeCoordinator = coordinator ?? new QuestionnaireCoordinator();
      try {
        const result = await activeCoordinator.enqueue(async ({ signal: requestSignal, reportProgress }) => {
          requestSignal.throwIfAborted();
          const interaction: QuestionnaireInteraction = {
            select: async (title, options, interactionSignal) => {
              requestSignal.throwIfAborted();
              const multiple = params.questions.find(
                (question) => question.multiSelect && title === `${question.question} (choose options, then Next)`,
              );
              const response = await executionContext.client.request(
                {
                  kind: 'select',
                  purpose: 'feedback',
                  title: multiple
                    ? t('userFeedback.prompt.chooseThenNext', '{question} (choose options, then Next)', {
                        question: multiple.question,
                      })
                    : title,
                  options: options.map((label, index) => ({
                    label:
                      index === options.length - 1 && label === 'Next'
                        ? t('userFeedback.prompt.next', 'Next')
                        : (index === options.length - 1 || index === options.length - 2) && label === 'Type something.'
                          ? t('userFeedback.prompt.typeSomething', 'Type something.')
                          : label,
                    value: label,
                  })),
                },
                interactionSignal,
              );
              return typeof response === 'string' ? response : undefined;
            },
            input: async (title, placeholder, interactionSignal) => {
              requestSignal.throwIfAborted();
              const response = await executionContext.client.request(
                {
                  kind: 'input',
                  purpose: 'feedback',
                  title,
                  message:
                    placeholder === 'Type your answer'
                      ? t('userFeedback.prompt.typeAnswer', 'Type your answer')
                      : placeholder,
                },
                interactionSignal,
              );
              return typeof response === 'string' ? response : undefined;
            },
          };
          const questionnaire = await runQuestionnaire(
            interaction,
            params,
            requestSignal,
            reportProgress,
            activeCoordinator.invocation,
          );
          requestSignal.throwIfAborted();
          return questionnaire;
        }, signal);
        return output(buildQuestionnaireResponse(result, params));
      } finally {
        if (coordinator === undefined) {
          activeCoordinator.shutdown();
          await activeCoordinator.waitForIdle();
        }
      }
    },
  };
  return tool;
}
