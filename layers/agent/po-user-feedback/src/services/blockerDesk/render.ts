import { FEEDBACK_TEXT } from '../../constants/feedback';
import type { FeedbackBlocker } from '../../schemas/questionnaire';
import type { BlockerRecord } from '../blockerStore/type';
import { buildQuestionnaireResponse } from '../responseService';

const BY_POSITION = 'position:';

/** Renders the blocker as plain rows ahead of the first question, so every card surface shows it unchanged. */
function blockerText({ action, impact, tried, evidence, decision }: FeedbackBlocker): string {
  return [
    `Blocked: ${action}`,
    ...(impact ? [`Impact: ${impact}`] : []),
    ...(tried?.length ? [`What was tried: ${tried.join('; ')}`] : []),
    ...(evidence ? [`Evidence: ${evidence}`] : []),
    `Decision needed: ${decision}`,
  ].join('\n');
}

export function blockerQuestions({
  blocker,
  questions,
  escalation,
}: Pick<BlockerRecord, 'blocker' | 'questions' | 'escalation'>) {
  return decisionQuestions(questions, escalation).map((entry, index) =>
    index === 0 ? { ...entry, question: `${blockerText(blocker)}\n\n${entry.question}` } : entry,
  );
}

export function decisionQuestions(questions: BlockerRecord['questions'], escalation: BlockerRecord['escalation']) {
  if (!escalation) return questions;
  const context = [
    'Decision only. ' + FEEDBACK_TEXT.blockerNoAuthority,
    'Action: ' + escalation.action,
    'Impact: ' + escalation.impact,
    'Evidence: ' + escalation.evidenceRefs.join('; '),
    'Task: ' + escalation.taskId + ' / ' + escalation.dispatchKey + ' / ' + escalation.dormantSeatWorkspaceId,
  ].join('\n');
  return questions.map((entry, index) =>
    index === 0 ? { ...entry, question: context + '\n\n' + entry.question } : entry,
  );
}

/** What the author reads once its blocker ends. No outcome authorizes the blocked action. */
export function blockerOutcome(record: BlockerRecord, titleOf: (positionId: string) => string | undefined): string {
  const { id, state, outcomeBy, blocker, questions, answers, reason } = record;
  // Replacer functions keep a dollar sign in the action or a title literal.
  const fill = (template: string, by = '') =>
    template
      .replace('{id}', id)
      .replace('{state}', state)
      .replace('{by}', () => by)
      .replace('{action}', () => blocker.action);
  if (state === 'expired') return fill(FEEDBACK_TEXT.expiredIdle) + ' ' + FEEDBACK_TEXT.blockerNoAuthority;
  if (state === 'closed') return `${fill(FEEDBACK_TEXT.blockerClosed)}\n${FEEDBACK_TEXT.blockerNoAuthority}`;
  const positionId = outcomeBy?.startsWith(BY_POSITION) ? outcomeBy.slice(BY_POSITION.length) : undefined;
  const lines = [
    fill(FEEDBACK_TEXT.blockerOutcome, positionId ? (titleOf(positionId) ?? 'your supervisor') : 'the owner'),
  ];
  if (answers)
    lines.push(
      ...buildQuestionnaireResponse({ answers: [...answers], cancelled: false }, { questions }).content.map(
        (part) => part.text,
      ),
    );
  if (reason) lines.push(`Reason: ${reason}`);
  lines.push(FEEDBACK_TEXT.blockerNoAuthority);
  return lines.join('\n');
}
