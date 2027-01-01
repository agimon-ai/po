import { Check } from 'typebox/value';

import { FeedbackInputError } from '../../dataTypes/feedbackErrors';
import { type FeedbackParams, FeedbackParamsSchema } from '../../schemas/questionnaire';
import type { QuestionAnswer } from '../../types/questionnaire';
import { readAnswerEnvelope } from '../answerEnvelope';
import { validateQuestionnaire } from '../validationService';

export function assertQuestions(params: FeedbackParams): void {
  if (
    !Check(FeedbackParamsSchema, params) ||
    (params.escalation !== undefined && params.expiresInMinutes !== undefined) ||
    (params.expiresInMinutes !== undefined && !Number.isFinite(params.expiresInMinutes))
  )
    throw new FeedbackInputError({ message: 'Invalid feedback question parameters.' });
  const valid = validateQuestionnaire(params);
  if (!valid.ok) throw new FeedbackInputError({ message: valid.message });
}

/** Legacy rows (and all plain questions) store only the array. Both dialects use this same envelope. */
export function encodeQuestions({ questions, escalation }: FeedbackParams): string {
  return JSON.stringify(escalation ? { questions, escalation } : questions);
}

export function decodeQuestions(json: string): Pick<FeedbackParams, 'questions' | 'escalation'> {
  const value = JSON.parse(json);
  return Array.isArray(value) ? { questions: value } : { questions: value.questions, escalation: value.escalation };
}

/** Every question answered with one of its own choices, or refused. */
export function completeAnswers(questions: FeedbackParams['questions'], answers: unknown): QuestionAnswer[] {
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
