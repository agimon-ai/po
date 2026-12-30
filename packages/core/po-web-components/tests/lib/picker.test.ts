import { describe, expect, it } from 'vitest';

import {
  appliedValues,
  draftChanged,
  filterPickerItems,
  initialPickerCursor,
  pickerHint,
  pickerKeyAction,
  toggleDraft,
} from '../../src/lib/picker';

const ITEMS = [
  { value: 'blog', title: 'blog', subtitle: 'Drafting posts' },
  { value: 'design', title: 'design' },
  { value: 'testing', title: 'testing', subtitle: 'Focused tests' },
];

describe('picker logic', () => {
  it('filters on title, subtitle and value, ignoring case and padding', () => {
    expect(filterPickerItems(ITEMS, '  FOCUSED ').map((item) => item.value)).toEqual(['testing']);
    expect(filterPickerItems(ITEMS, 'des').map((item) => item.value)).toEqual(['design']);
    expect(filterPickerItems(ITEMS, '')).toBe(ITEMS);
  });

  it('filters every choice under a matching group without adding cursor stops', () => {
    const grouped = ITEMS.map((item) => ({ ...item, group: 'Open AI' }));
    expect(filterPickerItems(grouped, 'open ai')).toEqual(grouped);
  });

  it('opens on the value in effect, or the first row when nothing is', () => {
    expect(initialPickerCursor(ITEMS, ['testing'])).toBe(2);
    expect(initialPickerCursor(ITEMS, [])).toBe(0);
  });

  it('drafts toggles, notices a change, and applies in offered order', () => {
    const value = ['testing'];
    let draft = new Set(value);
    expect(draftChanged(draft, value)).toBe(false);
    draft = toggleDraft(draft, 'blog');
    expect(draftChanged(draft, value)).toBe(true);
    expect(appliedValues(ITEMS, draft)).toEqual(['blog', 'testing']);
    draft = toggleDraft(draft, 'blog');
    expect(draftChanged(draft, value)).toBe(false);
  });

  it('promises the keys each mode answers to', () => {
    expect(pickerHint(false, false)).toBe('1-9 or enter picks');
    expect(pickerHint(false, true)).toBe('type to filter · enter picks');
    expect(pickerHint(true, false)).toBe('1-9, space or enter toggles · tab to Apply');
    expect(pickerHint(true, true)).toBe('enter toggles · tab to Apply');
  });

  it('maps keys to actions, leaving digits and space to a filter', () => {
    const single = { count: 3, cursor: 2, multiple: false, filterable: false };
    expect(pickerKeyAction('ArrowDown', single)).toEqual({ kind: 'move', cursor: 0 });
    expect(pickerKeyAction('ArrowUp', { ...single, cursor: 0 })).toEqual({ kind: 'move', cursor: 2 });
    expect(pickerKeyAction('Enter', single)).toEqual({ kind: 'pick', index: 2 });
    expect(pickerKeyAction('2', single)).toEqual({ kind: 'pick', index: 1 });
    expect(pickerKeyAction('4', single)).toBeNull();
    expect(pickerKeyAction('0', single)).toBeNull();
    expect(pickerKeyAction(' ', single)).toBeNull();

    const multi = { ...single, multiple: true };
    expect(pickerKeyAction('Enter', multi)).toEqual({ kind: 'pick', index: 2 });
    expect(pickerKeyAction(' ', multi)).toEqual({ kind: 'pick', index: 2 });

    const filtered = { ...multi, filterable: true };
    expect(pickerKeyAction('Enter', filtered)).toEqual({ kind: 'pick', index: 2 });
    expect(pickerKeyAction('Enter', { ...filtered, count: 0 })).toBeNull();
    expect(pickerKeyAction('2', filtered)).toBeNull();
    expect(pickerKeyAction(' ', filtered)).toBeNull();
    expect(pickerKeyAction('ArrowDown', { ...filtered, count: 0 })).toBeNull();
    expect(pickerKeyAction('Enter', { ...single, count: 0 })).toBeNull();
  });
});
