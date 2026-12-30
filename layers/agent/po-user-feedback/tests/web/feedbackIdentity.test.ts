import { describe, it, expect } from 'vitest';

import { MULTI } from '../../src/extensions/workspaces/sessions/(frontend)/_components/feedback.fixtures';
import {
  parseFeedbackActivity,
  matchesFeedbackAnchor,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/feedbackActivityModel';
import {
  readFeedbackDraft,
  editFeedbackDraft,
  reconcileFeedback,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/feedbackDrafts';
import {
  chooseOption,
  setNotes,
  setCustom,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/questionnaireDraft';

const { card } = MULTI;
const owner = 'host/session-story';
const entry = {
  sessionId: owner,
  toolName: 'ask_user_question',
  toolCallId: 'call',
  result: { details: { id: card.id } },
};
function parse(metadata: object) {
  const parsed = parseFeedbackActivity({ cards: [{ ...card, ...metadata }] });
  expect(parsed?.cards).toHaveLength(1);
  return parsed!.cards[0]!;
}

describe('direct receipt ownership', () => {
  it.each([{}, { toolCallId: 'call' }, { origin: 'tool-candidate', toolCallId: 'call' }])(
    'requires a direct receipt even for %o',
    (metadata) => {
      const pending = parse(metadata);
      expect(matchesFeedbackAnchor(owner, pending, entry)).toBe(true);
      for (const mismatch of [
        { sessionId: 'other/session-story' },
        { toolName: 'exec' },
        { result: null },
        { result: { details: { id: 'other' } } },
      ]) {
        expect(matchesFeedbackAnchor(owner, pending, { ...entry, ...mismatch })).toBe(false);
      }
      expect(matchesFeedbackAnchor(owner, { ...pending, sessionId: 'other' }, entry)).toBe(false);
    },
  );
  it.each([
    { toolCallId: 3 },
    { toolCallId: ' ' },
    { toolCallId: 'different' },
    { origin: 'tool-candidate' },
    { origin: 'unknown' },
    { origin: 'idle' },
    { origin: 'unanchored', toolCallId: 'call' },
    { toolCallId: 'idle-id' },
    { toolCallId: 'codemode-id' },
  ])('retains %o without joining', (metadata) => {
    expect(matchesFeedbackAnchor(owner, parse(metadata), entry)).toBe(false);
  });
  it('rejects synthetic entries even for legacy cards', () => {
    for (const toolCallId of ['idle-id', 'codemode-id'])
      expect(matchesFeedbackAnchor(owner, parse({}), { ...entry, toolCallId })).toBe(false);
  });
});

it('shares steps, notes, multi-select and custom text without applying stale edits to revised questions', () => {
  const edited = editFeedbackDraft({ cards: [card] }, card, ({ answers }) => ({
    step: 1,
    answers: setCustom(
      setNotes(chooseOption(chooseOption(answers, 0, 'Quiet updates', true), 0, 'Follow along', true), 0, 'notes'),
      1,
      'custom',
    ),
  }));
  const original = readFeedbackDraft(edited, card).draft;
  expect(original).toMatchObject({
    step: 1,
    answers: [{ selected: ['Quiet updates', 'Follow along'], notes: 'notes' }, { custom: 'custom' }],
  });
  for (const revised of [
    { ...card, revision: 2 },
    { ...card, questions: [...card.questions].reverse() },
  ]) {
    const changed = reconcileFeedback(edited, [revised]);
    expect(readFeedbackDraft(changed, revised)).toMatchObject({
      hasOtherVersions: true,
      draft: { step: 0, answers: [{ selected: [] }, { custom: null }] },
    });
    expect(editFeedbackDraft(changed, card, () => original)).toBe(changed);
    expect(readFeedbackDraft(changed, card).draft).toEqual(original);
  }
});
