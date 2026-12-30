import { useState } from 'react';

import type { FeedbackDraft } from '../_lib/feedbackDrafts';
import { chooseOption, emptyDraft, setCustom, setNotes } from '../tool/_lib/questionnaireDraft';
import type { FeedbackQueueItem } from './FeedbackQueue.types';
export const FIXED_NOW = 1800000000000;
export const SINGLE: FeedbackQueueItem = {
  key: 'session-story:feedback-one',
  sessionId: 'session-story',
  origin: 'Personal · Website',
  onOpenSession: () => undefined,
  card: {
    id: 'feedback-one',
    revision: 1,
    createdAt: FIXED_NOW,
    expiresAt: FIXED_NOW + 600000,
    sessionId: 'session-story',
    questions: [
      {
        header: 'Updates',
        question: 'How would you like to hear about progress?',
        options: [
          {
            label: 'Quiet updates',
            description: 'Tell me when the work is ready.',
            preview: '**Quiet updates**\n\nPo keeps working while you carry on.',
          },
          { label: 'Follow along', description: 'Show the work as it happens.' },
        ],
      },
    ],
  },
};
export const MULTI: FeedbackQueueItem = {
  ...SINGLE,
  key: 'session-story:feedback-many',
  card: {
    ...SINGLE.card,
    id: 'feedback-many',
    questions: [
      { ...SINGLE.card.questions[0]!, multiSelect: true },
      {
        header: 'Details',
        question: 'Anything else you would like?',
        options: [{ label: 'Keep it short', description: 'Only the essentials.' }],
      },
    ],
  },
};
export const CUSTOM_DRAFT = setCustom(
  chooseOption(emptyDraft(2), 0, 'Quiet updates', true),
  1,
  'A short summary each morning, please.',
);

export function useTripQuestion(away: boolean, revised: boolean, native = false): FeedbackQueueItem {
  const [draft, setDraft] = useState<FeedbackDraft>(() => ({
    answers: native
      ? setNotes(chooseOption(emptyDraft(1), 0, 'Kiama', false), 0, 'Somewhere near the water')
      : away
        ? chooseOption(emptyDraft(1), 0, 'Kiama', false)
        : emptyDraft(1),
    step: 0,
  }));
  const [returned, setReturned] = useState(false);
  return {
    inline: true,
    key: SINGLE.key,
    sessionId: SINGLE.sessionId,
    card: {
      ...SINGLE.card,
      questions: [
        {
          header: 'Day trip',
          question: 'Which trip sounds better?',
          options: [
            { label: 'Kiama', description: '' },
            { label: 'Newcastle', description: '' },
          ],
        },
      ],
    },
    control: { draft, status: 'ready', hasOtherVersions: revised, error: undefined, edit: setDraft },
    ...(away && !returned
      ? {
          onReturn: async () => {
            setReturned(true);
            return true;
          },
        }
      : {}),
  };
}

/** Activity snapshot for an authorized Voice recipient with the app attached. */
export function usePhoneFeedback(): FeedbackQueueItem {
  const [draft, setDraft] = useState<FeedbackDraft>(() => ({
    answers: chooseOption(emptyDraft(1), 0, 'Follow along', false),
    step: 0,
  }));
  return {
    ...SINGLE,
    card: {
      ...SINGLE.card,
      questions: SINGLE.card.questions.map((question) => ({
        ...question,
        options: question.options.map(({ label, description }) => ({ label, description })),
      })),
    },
    origin: 'Personal · Voice',
    control: { draft, status: 'ready', hasOtherVersions: false, error: undefined, edit: setDraft },
  };
}
