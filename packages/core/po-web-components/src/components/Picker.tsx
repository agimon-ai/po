import { useT } from '@agimon-ai/po-core/web';
import { Fragment, type ComponentProps, type KeyboardEvent, type ReactNode, useEffect, useId, useState } from 'react';

import { CheckIcon, SearchIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import { MAX_DIGIT_SHORTCUT } from '../lib/optionList';
import {
  appliedValues,
  draftChanged,
  filterPickerItems,
  initialPickerCursor,
  type PickerChoice,
  pickerHint,
  pickerKeyAction,
  toggleDraft,
} from '../lib/picker';
import { Button } from './Button';
import { Input } from './Input';
import { Kbd } from './Kbd';
import { PopoverContent, PopoverFooter, PopoverHeader } from './Popover';

/** One choice: a title, an optional line under it, and room either side for keys or a note. */
export interface PickerItem extends PickerChoice {
  /** Before the title: shortcut keys, a provider. */
  lead?: ReactNode;
  /** After the title, before the mark: a status such as "thinks". */
  trail?: ReactNode;
  /** Adapter attributes such as test IDs and availability. */
  props?: ComponentProps<'button'> & Record<`data-${string}`, string | boolean | undefined>;
}

/** What a picker decides, wherever it is drawn: in a popover or inline in a panel. */
interface PickerChoices {
  items: readonly PickerItem[];
  /** The values in effect now. Single choice has at most one. */
  value: readonly string[];
  /** Several can be on at once: picks are drafted and land together on Apply. */
  multiple?: boolean;
  /** Commands rather than set-valued choices: show availability, not radio marks. */
  actions?: boolean;
  /** Single choice: the pick. The caller closes the popover. */
  onSelect?: (value: string) => void;
  /** Multiple choice: the whole drafted set. */
  onApply?: (values: string[]) => void;
  /** Multiple choice: Cancel. Escape and an outside click close through the popover itself. */
  onCancel?: () => void;
  /** A typeahead filter over title, subtitle and value. Defaults on past nine items. */
  filterable?: boolean;
  filterPlaceholder?: string;
  filterProps?: ComponentProps<typeof Input> & Record<`data-${string}`, string | boolean | undefined>;
  /** While the choices are still on their way. */
  loading?: ReactNode;
  /** Extra controls below the list, such as the model's thinking level. */
  footer?: ReactNode;
}

export interface PickerContentProps
  extends PickerChoices, Omit<ComponentProps<typeof PopoverContent>, 'title' | 'onSelect'> {
  title: ReactNode;
  /** Header right: the current value, a count. */
  meta?: ReactNode;
}

export interface PickerListProps extends PickerChoices, Omit<ComponentProps<'div'>, 'onSelect'> {
  /** Names the list for assistive technology, since an inline list has no header of its own. */
  label: string;
}

/** The list's padding, kept clear above and below a row scrolled into view. */
const ROW_GUTTER = 6;

/** Cursor, filter, draft and keys, shared by the popover and the inline list. */
function usePicker({
  items,
  value,
  multiple = false,
  actions = false,
  onSelect,
  onApply,
  filterable = items.length > MAX_DIGIT_SHORTCUT,
  onKeyDown,
}: PickerChoices & { onKeyDown?: ((event: KeyboardEvent<HTMLDivElement>) => void) | undefined }) {
  const [filter, setFilter] = useState('');
  const [draft, setDraft] = useState(() => new Set(value));
  const shown = filterPickerItems(items, filter);
  const [cursor, setCursor] = useState(() => initialPickerCursor(items, value));
  const at = Math.min(cursor, Math.max(0, shown.length - 1));
  // State rather than a ref: Radix mounts the content after this first renders,
  // and the scroll below has to run again once the list is really there.
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const listId = useId();
  const activeId = shown.length > 0 ? `${listId}-${String(at)}` : undefined;
  // Scrolled by hand rather than scrollIntoView, which misplaces the row while
  // the popover is still sliding in and can move the page under it.
  useEffect(() => {
    const row = box?.querySelectorAll<HTMLButtonElement>('[data-slot="picker-item"]')[at];
    if (box === null || row === undefined) return;
    if (row.offsetTop < box.scrollTop) box.scrollTo({ top: row.offsetTop - ROW_GUTTER });
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTo({ top: row.offsetTop + row.offsetHeight - box.clientHeight + ROW_GUTTER });
  }, [at, box, filter]);

  const checked = (item: PickerItem): boolean => (multiple ? draft.has(item.value) : value.includes(item.value));
  const pick = (item: PickerItem | undefined): void => {
    if (item === undefined || item.disabledReason !== undefined) return;
    if (!multiple) {
      onSelect?.(item.value);
      return;
    }
    setDraft((current) => toggleDraft(current, item.value));
  };

  const handleKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing)
      return;
    const target = event.target as HTMLElement;
    // Footer controls and directly focused rows keep their native activation.
    if (target.closest('[data-slot="picker-slot"], [data-slot="popover-footer"], [data-slot="picker-actions"]')) return;
    if (target.closest('[data-slot="picker-item"]') && (event.key === 'Enter' || event.key === ' ')) return;
    const action = pickerKeyAction(event.key, { count: shown.length, cursor: at, multiple, filterable });
    if (action === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.kind === 'move') {
      setCursor(action.cursor);
      if (target.closest('[data-slot="picker-item"]')) {
        const row = box?.querySelectorAll<HTMLButtonElement>('[data-slot="picker-item"]')[action.cursor];
        row?.focus();
      }
    } else {
      setCursor(action.index);
      pick(shown[action.index]);
    }
  };

  return {
    filter,
    setFilter,
    setCursor,
    shown,
    at,
    setBox,
    listId,
    activeId,
    checked,
    pick,
    handleKey,
    draft,
    changed: multiple && draftChanged(draft, value),
    apply: (): void => onApply?.(appliedValues(items, draft)),
    filterable,
    multiple,
    actions,
  };
}

type PickerState = ReturnType<typeof usePicker>;

function PickerFilter({
  state,
  placeholder,
  filterProps,
}: {
  state: PickerState;
  placeholder: string | undefined;
  filterProps: PickerChoices['filterProps'];
}) {
  const t = useT();
  const label = placeholder ?? t('webComponents.picker.filter', 'Filter');
  return (
    <div className="flex items-center gap-2 border-b border-po-border-soft px-3">
      <SearchIcon aria-hidden className="size-3.5 shrink-0 text-po-faint" />
      <Input
        variant="bare"
        data-slot="picker-filter"
        role={state.actions ? 'searchbox' : 'combobox'}
        aria-expanded={state.actions ? undefined : true}
        aria-controls={state.listId}
        aria-haspopup={state.actions ? undefined : 'listbox'}
        aria-autocomplete={state.actions ? undefined : 'list'}
        aria-activedescendant={state.activeId}
        aria-label={label}
        autoFocus
        value={state.filter}
        placeholder={label}
        onChange={(event) => {
          state.setFilter(event.target.value);
          state.setCursor(0);
        }}
        className="h-9 w-full"
        {...filterProps}
      />
    </div>
  );
}

function PickerRows({
  state,
  onBox,
  loading,
  items,
  labelledBy,
  label,
  className,
}: {
  state: PickerState;
  /** The list element, for scrolling the cursor row into view; kept apart from state so reads of state stay plain. */
  onBox: (box: HTMLDivElement | null) => void;
  loading: ReactNode;
  items: readonly PickerItem[];
  labelledBy?: string;
  label?: string;
  className: string;
}) {
  const t = useT();
  const { shown, at, actions, multiple, filterable } = state;
  return (
    <div
      ref={onBox}
      id={state.listId}
      role={actions ? 'menu' : 'listbox'}
      aria-labelledby={labelledBy}
      aria-label={label}
      aria-multiselectable={actions ? undefined : multiple}
      aria-activedescendant={filterable ? undefined : state.activeId}
      tabIndex={filterable ? undefined : 0}
      data-slot="picker-list"
      className={cn('relative flex min-h-0 flex-col gap-0.5 overflow-y-auto', className)}
    >
      {loading !== undefined && items.length === 0 ? (
        <div className="flex items-center gap-2 px-2.5 py-2 text-base text-po-dim">{loading}</div>
      ) : shown.length === 0 ? (
        <div className="px-2.5 py-2 text-base text-po-dim">{t('webComponents.picker.noMatch', 'Nothing matches')}</div>
      ) : null}
      {shown.map((item, index) => {
        const on = state.checked(item);
        const disabled = item.disabledReason !== undefined;
        return (
          <Fragment key={item.value}>
            {item.group && item.group !== shown[index - 1]?.group ? (
              <div aria-hidden className="px-2.5 pt-2 text-sm font-semibold text-po-dim">
                {item.group}
              </div>
            ) : null}
            <button
              type="button"
              id={`${state.listId}-${String(index)}`}
              role={actions ? 'menuitem' : 'option'}
              tabIndex={-1}
              data-slot="picker-item"
              data-value={item.value}
              data-cursor={index === at}
              aria-selected={actions ? undefined : on}
              aria-disabled={disabled}
              disabled={disabled}
              {...item.props}
              title={item.disabledReason ?? item.subtitle}
              onMouseMove={() => {
                if (index !== at) state.setCursor(index);
              }}
              onClick={() => {
                state.setCursor(index);
                state.pick(item);
              }}
              className={cn(
                'flex w-full shrink-0 cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-left outline-none transition-colors',
                index === at && 'bg-po-deep',
                on && 'bg-po-tint-green',
                on && index === at && 'brightness-110',
                disabled && 'cursor-not-allowed opacity-60',
              )}
            >
              {item.group ? <span className="sr-only">{item.group} </span> : null}
              {item.lead === undefined ? null : <span className="flex shrink-0 items-center">{item.lead}</span>}
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  className={cn('truncate text-base', on ? 'font-semibold text-po-hi' : 'font-medium text-po-text')}
                >
                  {item.title}
                </span>
                {item.disabledReason !== undefined || item.subtitle !== undefined ? (
                  <span className="truncate text-sm text-po-dim">{item.disabledReason ?? item.subtitle}</span>
                ) : null}
              </span>
              {item.trail === undefined ? null : (
                <span className="flex shrink-0 items-center text-sm text-po-dim">{item.trail}</span>
              )}
              <span
                aria-hidden
                className={cn(
                  'flex size-4 shrink-0 items-center justify-center text-po-green',
                  !actions && (multiple ? 'rounded-sm border' : 'rounded-full border'),
                  !actions && (on ? 'border-po-green' : 'border-po-border'),
                  multiple && on && 'bg-po-green text-po-on-selected',
                )}
              >
                {actions ? (
                  <span className={cn('size-1.5 rounded-full', on ? 'bg-po-green' : 'bg-po-faint')} />
                ) : multiple ? (
                  on ? (
                    <CheckIcon className="size-3" />
                  ) : null
                ) : on && item.group ? (
                  <CheckIcon className="size-3" />
                ) : on ? (
                  <span className="size-2 rounded-full bg-po-green" />
                ) : null}
              </span>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * The selection-bar picker: preset, profile, domains, modes, model.
 *
 * One choice closes on the pick, because there is nothing left to decide. Many
 * choices stay open and land together on Apply, so turning on three domains is
 * one change rather than three. The keyboard cursor and the selection are
 * separate: the cursor is a neutral highlight that moves, the selection is the
 * jade mark that says what is in effect.
 */
export function PickerContent({
  title,
  meta,
  items,
  value,
  multiple = false,
  actions = false,
  onSelect,
  onApply,
  onCancel,
  filterable,
  filterPlaceholder,
  filterProps,
  loading,
  footer,
  className,
  onKeyDown,
  ...props
}: PickerContentProps) {
  const state = usePicker({
    items,
    value,
    multiple,
    actions,
    onSelect,
    onApply,
    ...(filterable === undefined ? {} : { filterable }),
    onKeyDown,
  });
  const t = useT();
  const titleId = useId();
  const hint = actions ? t('webComponents.picker.hintOpen', 'enter opens') : pickerHint(multiple, state.filterable);

  return (
    <PopoverContent
      side="top"
      data-slot="picker"
      onKeyDown={state.handleKey}
      className={cn('w-[400px]', className)}
      {...props}
    >
      <PopoverHeader className="h-10 bg-po-panel">
        <span id={titleId} data-slot="picker-title" className="truncate text-base font-semibold text-po-hi">
          {title}
        </span>
        {meta === undefined ? null : (
          <span data-slot="picker-meta" className="min-w-0 truncate text-sm text-po-dim">
            {meta}
          </span>
        )}
      </PopoverHeader>

      {state.filterable ? (
        <PickerFilter state={state} placeholder={filterPlaceholder} filterProps={filterProps} />
      ) : null}

      <PickerRows
        state={state}
        onBox={state.setBox}
        loading={loading}
        items={items}
        labelledBy={titleId}
        className="max-h-80 p-1.5"
      />

      {footer === undefined ? null : (
        <div data-slot="picker-slot" className="flex flex-col border-t border-po-border-soft">
          {footer}
        </div>
      )}

      <PopoverFooter className="min-h-10">
        <span data-slot="picker-hint" className="flex min-w-0 items-center gap-1.5 truncate">
          {hint}
          {multiple ? null : (
            <>
              {' · '}
              {/* no-untranslated-jsx: ignore - Keyboard shortcut label */}
              <Kbd>esc</Kbd> {t('webComponents.picker.escCloses', 'closes')}
            </>
          )}
        </span>
        {multiple ? (
          <span className="flex shrink-0 items-center gap-1.5">
            <Button variant="ghost" size="sm" data-slot="picker-cancel" onClick={onCancel}>
              {t('webComponents.picker.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-slot="picker-apply"
              disabled={!state.changed}
              onClick={state.apply}
            >
              {state.draft.size > 0
                ? t('webComponents.picker.applyCount', 'Apply ({count})', { count: state.draft.size })
                : t('webComponents.picker.apply', 'Apply')}
            </Button>
          </span>
        ) : null}
      </PopoverFooter>
    </PopoverContent>
  );
}

/**
 * The same choices drawn inline, for a panel row that expands rather than a popover that floats.
 * It grows with its rows; the panel around it scrolls.
 */
export function PickerList({
  label,
  items,
  value,
  multiple = false,
  actions = false,
  onSelect,
  onApply,
  onCancel,
  filterable,
  filterPlaceholder,
  filterProps,
  loading,
  footer,
  className,
  onKeyDown,
  ...props
}: PickerListProps) {
  const t = useT();
  const state = usePicker({
    items,
    value,
    multiple,
    actions,
    onSelect,
    onApply,
    ...(filterable === undefined ? {} : { filterable }),
    onKeyDown,
  });
  return (
    <div data-slot="picker" onKeyDown={state.handleKey} className={cn('flex flex-col', className)} {...props}>
      {state.filterable ? (
        <PickerFilter state={state} placeholder={filterPlaceholder} filterProps={filterProps} />
      ) : null}
      <PickerRows state={state} onBox={state.setBox} loading={loading} items={items} label={label} className="py-1" />
      {footer === undefined ? null : (
        <div data-slot="picker-slot" className="flex flex-col pt-2">
          {footer}
        </div>
      )}
      {multiple ? (
        <div data-slot="picker-actions" className="flex items-center justify-end gap-1.5 pt-2">
          <Button variant="ghost" size="sm" data-slot="picker-cancel" onClick={onCancel}>
            {t('webComponents.picker.cancel', 'Cancel')}
          </Button>
          <Button variant="primary" size="sm" data-slot="picker-apply" disabled={!state.changed} onClick={state.apply}>
            {state.draft.size > 0
              ? t('webComponents.picker.applyCount', 'Apply ({count})', { count: state.draft.size })
              : t('webComponents.picker.apply', 'Apply')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
