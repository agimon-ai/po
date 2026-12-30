import { Effect } from 'effect';

import { FeedbackOperationFailed } from '../../dataTypes/feedbackErrors';
import type { QuestionData, QuestionParams } from '../../schemas/questionnaire';
import { decodeAnswerEnvelope } from '../../types/askUserWire';
import type { QuestionAnswer, QuestionnaireResult } from '../../types/questionnaire';
import { readAnswerEnvelope } from '../answerEnvelope';
import { runFeedbackEffect, standaloneFeedback } from '../feedbackSession';

const CUSTOM_LABEL = 'Type something.';
const DONE_LABEL = 'Next';

export interface QuestionnaireInteraction {
  select(title: string, options: readonly string[], signal?: AbortSignal): Promise<string | undefined>;
  input(title: string, placeholder: string, signal?: AbortSignal): Promise<string | undefined>;
}

function cancelled(answers: QuestionAnswer[]): QuestionnaireResult {
  return { answers, cancelled: true };
}

/**
 * What a rich client replied, when it replied with the whole questionnaire.
 *
 * A client that can see the whole call answers every question at once rather
 * than walking this loop, so any select response may be an envelope instead of
 * a label. A response that is not one leaves the loop exactly as it was, which
 * is what keeps a plain RPC client working unchanged.
 */
interface EnvelopeSink {
  params: QuestionParams;
  /** Set once a select response carried the whole questionnaire; the loop stops and returns it. */
  result?: QuestionnaireResult;
}

/** True when this response was the whole set, in which case the sink now holds the answer. */
function takeEnvelope(sink: EnvelopeSink, selected: string | undefined): boolean {
  const read = decodeAnswerEnvelope(selected);
  if (read.kind === 'absent') return false;
  if (read.kind === 'malformed') {
    sink.result = { answers: [], cancelled: true, error: 'malformed_answers' };
    return true;
  }
  const envelope = readAnswerEnvelope(read.payload, sink.params);
  sink.result = envelope.ok
    ? { answers: envelope.answers, cancelled: false }
    : { answers: [], cancelled: true, error: 'malformed_answers' };
  return true;
}

const request = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (cause) => new FeedbackOperationFailed({ cause }) });

const askForCustomAnswer = Effect.fnUntraced(function* (
  interaction: QuestionnaireInteraction,
  question: QuestionData,
  questionIndex: number,
  signal?: AbortSignal,
) {
  const answer = yield* request(() => interaction.input(question.question, 'Type your answer', signal));
  if (answer === undefined) return undefined;
  return {
    questionIndex,
    question: question.question,
    kind: 'custom' as const,
    answer,
  };
});

const askSingleChoice = Effect.fnUntraced(function* (
  interaction: QuestionnaireInteraction,
  question: QuestionData,
  questionIndex: number,
  sink: EnvelopeSink,
  signal?: AbortSignal,
) {
  const labels = [...question.options.map((option) => option.label), CUSTOM_LABEL];
  const selected = yield* request(() => interaction.select(question.question, labels, signal));
  if (selected === undefined) return undefined;
  if (takeEnvelope(sink, selected)) return undefined;
  if (selected === CUSTOM_LABEL) {
    return yield* askForCustomAnswer(interaction, question, questionIndex, signal);
  }
  const option = question.options.find((candidate) => candidate.label === selected);
  if (!option) return undefined;
  return {
    questionIndex,
    question: question.question,
    kind: 'option' as const,
    answer: option.label,
    ...(option.preview ? { preview: option.preview } : {}),
  };
});

function multiChoiceLabels(question: QuestionData, selected: ReadonlySet<string>): string[] {
  const options = question.options.map((option) => {
    const marker = selected.has(option.label) ? '[x]' : '[ ]';
    return `${marker} ${option.label}`;
  });
  return [...options, CUSTOM_LABEL, DONE_LABEL];
}

function stripSelectionMarker(value: string): string {
  return value.replace(/^\[[ x]\]\s/u, '');
}

const askMultipleChoice = Effect.fnUntraced(function* (
  interaction: QuestionnaireInteraction,
  question: QuestionData,
  questionIndex: number,
  sink: EnvelopeSink,
  signal?: AbortSignal,
) {
  const selected = new Set<string>();
  while (!signal?.aborted) {
    const choice = yield* request(() =>
      interaction.select(
        `${question.question} (choose options, then Next)`,
        multiChoiceLabels(question, selected),
        signal,
      ),
    );
    if (choice === undefined) return undefined;
    if (takeEnvelope(sink, choice)) return undefined;
    if (choice === CUSTOM_LABEL) {
      return yield* askForCustomAnswer(interaction, question, questionIndex, signal);
    }
    if (choice === DONE_LABEL) {
      return {
        questionIndex,
        question: question.question,
        kind: 'multi' as const,
        answer: null,
        selected: [...selected],
      };
    }
    const label = stripSelectionMarker(choice);
    if (!question.options.some((option) => option.label === label)) continue;
    if (selected.has(label)) selected.delete(label);
    else selected.add(label);
  }
  return undefined;
});

export function runQuestionnaire(
  interaction: QuestionnaireInteraction,
  params: QuestionParams,
  signal?: AbortSignal,
  reportProgress?: (result: QuestionnaireResult) => void,
  invocation = standaloneFeedback,
): Promise<QuestionnaireResult> {
  return runFeedbackEffect(
    Effect.gen(function* () {
      const answers: QuestionAnswer[] = [];
      const sink: EnvelopeSink = { params };
      for (let questionIndex = 0; questionIndex < params.questions.length; questionIndex += 1) {
        if (signal?.aborted) return cancelled(answers);
        const question = params.questions[questionIndex];
        if (!question) continue;
        const answer = question.multiSelect
          ? yield* askMultipleChoice(interaction, question, questionIndex, sink, signal)
          : yield* askSingleChoice(interaction, question, questionIndex, sink, signal);
        // A client that answered everything at once ends the walk here; the loop
        // is only how a client that can see one question at a time gets through.
        if (sink.result !== undefined) {
          const whole = sink.result;
          if (!whole.cancelled) {
            reportProgress?.({ ...whole, answers: whole.answers.map((item) => ({ ...item })) });
          }
          return whole;
        }
        if (!answer) return cancelled(answers);
        answers.push(answer);
        reportProgress?.({ answers: answers.map((item) => ({ ...item })), cancelled: false });
      }
      return { answers, cancelled: false };
    }),
    invocation,
  );
}
