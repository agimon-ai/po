import { expect, it } from 'vitest';

import type { TimelineEntry, ToolEntry } from '../../src/web/lib/sessionModel';
import { isEntryVisible, transcriptNavigationStep as step, unitHasEntry } from '../../src/web/lib/transcriptNavigation';
const entry = (id: string): TimelineEntry => ({ kind: 'assistant', id, text: id, thinking: '', streaming: false });
const tool = (id: string): ToolEntry => ({
  kind: 'tool',
  id,
  name: 'read',
  toolCallId: id,
  args: {},
  argSummary: '',
  result: null,
  output: '',
  running: false,
  isError: false,
});
const units = [
  { kind: 'single', entry: entry('first'), index: 0 },
  { kind: 'group', entries: [tool('a'), tool('b')], name: 'read', index: 2 },
  {
    kind: 'turn',
    id: 'run',
    settled: true,
    entries: [entry('answer')],
    sequence: [entry('question'), entry('answer')],
  },
] as const;
it('matches grouped calls and interleaved turn rows, not container IDs', () => {
  expect(unitHasEntry(units[0], 'first')).toBe(true);
  expect(unitHasEntry(units[1], 'b')).toBe(true);
  expect(unitHasEntry(units[2], 'question')).toBe(true);
  expect(unitHasEntry(units[2], 'run')).toBe(false);
});
const state = {
  current: true,
  entryId: 'question',
  units: [],
  hasOlder: true,
  loadingOlder: false,
  pagesRemaining: 1,
  measuredEntryId: null,
  expired: false,
};
it('waits for the final page before falling back and never guesses an anchor', () => {
  expect(step(state).kind).toBe('page');
  const last = { ...state, pagesRemaining: 0 };
  expect(step({ ...last, loadingOlder: true }).kind).toBe('wait');
  expect(step(last).kind).toBe('fallback');
  expect(step({ ...state, hasOlder: false }).kind).toBe('fallback');
  expect(step({ ...state, entryId: null }).kind).toBe('fallback');
});
it('scrolls to the containing unit then focuses only the exact measured entry', () => {
  const loaded = { ...state, units, pagesRemaining: 0, measuredEntryId: 'answer' };
  expect(step(loaded)).toEqual({ kind: 'scroll', index: 2 });
  expect(step({ ...loaded, expired: true }).kind).toBe('fallback');
  const ready = { ...loaded, measuredEntryId: 'question' };
  expect(step(ready)).toEqual({ kind: 'focus', entryId: 'question' });
  expect(step({ ...ready, current: false }).kind).toBe('cancel');
});
it('counts partial visibility but excludes pending, overscan, edge contact, unmounted and recycled rows', () => {
  const target = {} as Element;
  const partial = { entryId: 'q', target, isIntersecting: true, intersectionRatio: 0.01 };
  expect(isEntryVisible('q', target, partial)).toBe(true);
  expect(isEntryVisible('q', target, null)).toBe(false);
  expect(isEntryVisible('q', target, { ...partial, isIntersecting: false })).toBe(false);
  expect(isEntryVisible('q', target, { ...partial, intersectionRatio: 0 })).toBe(false);
  expect(isEntryVisible('q', null, partial)).toBe(false);
  expect(isEntryVisible('other', target, partial)).toBe(false);
  expect(isEntryVisible('q', {} as Element, partial)).toBe(false);
});
