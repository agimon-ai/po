import { expect, it } from 'vitest';

import { attentionWidgets } from '../../src/extensions/(frontend)/template/_lib/attentionWidgets';
import { EMPTY_LAYOUT } from '../../src/extensions/(frontend)/template/_lib/windowLayout';

const available = ['approval', 'feedback', 'tasks'];

it('temporarily adds and expands only omitted actionable widgets in group order', () => {
  const layout = { ...EMPTY_LAYOUT, widgets: ['tasks'], collapsed: [] };
  expect(attentionWidgets(layout, available, ['feedback', 'approval', 'feedback', 'gone'])).toEqual({
    shown: ['approval', 'feedback', 'tasks'],
    expanded: ['tasks', 'approval', 'feedback'],
  });
  expect(attentionWidgets(layout, available, ['feedback']).shown).toEqual(['feedback', 'tasks']);
  expect(attentionWidgets(layout, available, [])).toEqual({ shown: ['tasks'], expanded: ['tasks'] });
});

it('distinguishes an empty saved selection from default and already chosen widgets', () => {
  expect(attentionWidgets({ ...EMPTY_LAYOUT, widgets: [] }, available, ['feedback']).shown).toEqual(['feedback']);
  expect(attentionWidgets(EMPTY_LAYOUT, available, ['feedback']).shown).toEqual(['feedback', 'approval', 'tasks']);
  expect(attentionWidgets({ ...EMPTY_LAYOUT, widgets: ['tasks', 'approval'] }, available, ['approval']).shown).toEqual([
    'approval',
    'tasks',
  ]);
});

it('opens new widgets by default and remembers individual collapses', () => {
  expect(attentionWidgets(EMPTY_LAYOUT, available, []).expanded).toEqual(available);
  expect(attentionWidgets({ ...EMPTY_LAYOUT, collapsed: ['tasks'] }, available, []).expanded).toEqual(
    available.filter((name) => name !== 'tasks'),
  );
});
