import { Check } from 'typebox/value';

import { FeedbackInputError } from '../../dataTypes/feedbackErrors';
import { type QuestionParams, QuestionParamsSchema } from '../../schemas/questionnaire';
import type { QuestionAnswer } from '../../types/questionnaire';
import { readAnswerEnvelope } from '../answerEnvelope';
import { validateQuestionnaire } from '../validationService';

export function assertQuestions(params: QuestionParams): void {
  if (
    !Check(QuestionParamsSchema, params) ||
    (params.expiresInMinutes !== undefined && !Number.isFinite(params.expiresInMinutes))
  )
    throw new FeedbackInputError({ message: 'Invalid feedback question parameters.' });
  const valid = validateQuestionnaire(params);
  if (!valid.ok) throw new FeedbackInputError({ message: valid.message });
}

/** Every question answered with one of its own choices, or refused. */
export function completeAnswers(questions: QuestionParams['questions'], answers: unknown): QuestionAnswer[] {
  const envelope = readAnswerEnvelope({ answers }, { questions });
  if (!envelope.ok) throw new FeedbackInputError({ message: envelope.reason });
  if (
    envelope.answers.length !== questions.length ||
    envelope.answers.some((answer) =>
      answer.kind === 'multi'
        ? !questions[answer.questionIndex]?.multiSelect || !answer.selected?.length
        : answer.kind === 'custom' && !answer.answer?.trim(),
    )
  )
    throw new FeedbackInputError({ message: 'Answer every question before submitting.' });
  return envelope.answers;
}
