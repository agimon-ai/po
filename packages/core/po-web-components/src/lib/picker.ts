import { t } from '@agimon-ai/po-core/web';

import { MAX_DIGIT_SHORTCUT } from './optionList';

/** What a picker row needs for matching and ordering; the view adds its own presentation. */
export interface PickerChoice {
  value: string;
  title: string;
  subtitle?: string;
  /** Consecutive choices with the same group share a searchable heading. */
  group?: string;
  disabledReason?: string;
}

/** What a key does to a picker, decided apart from the DOM so it can be tested. */
export type PickerKeyAction = { kind: 'move'; cursor: number } | { kind: 'pick'; index: number };

/** Rows whose title, subtitle or value contain the filter, case-insensitively. */
export function filterPickerItems<T extends PickerChoice>(items: readonly T[], filter: string): readonly T[] {
  const needle = filter.trim().toLowerCase();
  if (needle === '') return items;
  return items.filter((item) =>
    `${item.title} ${item.subtitle ?? ''} ${item.value} ${item.group ?? ''}`.toLowerCase().includes(needle),
  );
}

/** Open on what is in effect, so Enter on a single choice keeps it. */
export function initialPickerCursor(items: readonly PickerChoice[], value: readonly string[]): number {
  return Math.max(
    0,
    items.findIndex((item) => value.includes(item.value)),
  );
}

/** The draft with one value flipped. */
export function toggleDraft(draft: ReadonlySet<string>, value: string): Set<string> {
  const next = new Set(draft);
  if (!next.delete(value)) next.add(value);
  return next;
}

/** Whether the draft differs from what is in effect, which is what makes Apply worth pressing. */
export function draftChanged(draft: ReadonlySet<string>, value: readonly string[]): boolean {
  return draft.size !== value.length || value.some((item) => !draft.has(item));
}

/** The drafted values in the order they were offered, not the order they were clicked. */
export function appliedValues(items: readonly PickerChoice[], draft: ReadonlySet<string>): string[] {
  return items.filter((item) => draft.has(item.value)).map((item) => item.value);
}

/** The keys the footer promises, given the mode and whether a filter takes typing. */
export function pickerHint(multiple: boolean, filterable: boolean): string {
  if (multiple)
    return filterable
      ? t('webComponents.picker.hintToggleFiltered', 'enter toggles · tab to Apply')
      : t('webComponents.picker.hintToggle', '1-9, space or enter toggles · tab to Apply');
  return filterable
    ? t('webComponents.picker.hintPickFiltered', 'type to filter · enter picks')
    : t('webComponents.picker.hintPick', '1-9 or enter picks');
}

/**
 * The action a key asks for, or null to leave it alone. Digits jump to a row
 * only without a filter, which would otherwise take them as typing; space
 * toggles a multiple choice for the same reason.
 */
export function pickerKeyAction(
  key: string,
  state: { count: number; cursor: number; multiple: boolean; filterable: boolean },
): PickerKeyAction | null {
  const { count, cursor, multiple, filterable } = state;
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    if (count === 0) return null;
    return { kind: 'move', cursor: (cursor + (key === 'ArrowDown' ? 1 : -1) + count) % count };
  }
  if (key === 'Enter') return count === 0 ? null : { kind: 'pick', index: cursor };
  if (filterable) return null;
  if (key === ' ' && multiple) return count === 0 ? null : { kind: 'pick', index: cursor };
  const index = Number.parseInt(key, 10) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= Math.min(count, MAX_DIGIT_SHORTCUT)) return null;
  return { kind: 'pick', index };
}
