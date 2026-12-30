import { useT } from '@agimon-ai/po-core/web';
import { cva, type VariantProps } from 'class-variance-authority';
import { type ComponentProps, createContext, type ReactNode, useContext, useState } from 'react';

import { AlertIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, LoaderIcon, WrenchIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import { Button } from './Button';
import { STATUS_EDGE, StatusBadge, type StatusTone } from './StatusBadge';

/**
 * The message item: the timeline card a tool call, a run, or a notice sits
 * in. The item owns its outcome tone and its expand state; the header, body,
 * and status parts read both from it, so a card composes the parts and never
 * threads `expanded` by hand. A tool message in a web plugin is built from
 * this, and so is the cockpit's own fallback item, which is what keeps them
 * looking alike.
 */

/** The next item captures this accessory for its header, without passing it to nested items. */
export const MessageItemHeaderAccessoryContext = createContext<ReactNode>(null);

export interface MessageItemState {
  tone: StatusTone;
  headerAccessory?: ReactNode;
  /** Whether the header offers the toggle; an item that hides nothing offers none. */
  expandable: boolean;
  expanded: boolean;
  toggle: () => void;
  /** Whether this item sits inside another item's body, such as a call an exec script made. */
  nested?: boolean;
}

const MessageItemContext = createContext<MessageItemState>({
  tone: 'neutral',
  expandable: false,
  expanded: false,
  toggle: () => undefined,
});

/** True under any item, so an item drawn inside another one drops its own frame. */
const InsideMessageItemContext = createContext(false);

/** The enclosing item's state, for a part that lives deeper than the item's render prop. */
export function useMessageItem(): MessageItemState {
  return useContext(MessageItemContext);
}

/**
 * The group an item is a row of, or null for an item that is a card of its
 * own. A row drops the frame the group already draws and keeps its tone as an
 * edge down its left side, and it stops repeating what the group's header has
 * said once: the tool's name, and an outcome the whole run shares.
 */
const MessageItemGroupContext = createContext<{ tone: StatusTone } | null>(null);

/**
 * The frame, wearing the edge STATUS_EDGE names for the tone, so the two never drift apart.
 * A settled OK is the calm default and keeps the soft border; only work in flight or a failure colours the edge.
 */
export const messageItemVariants = cva('overflow-hidden rounded-lg border transition-colors', {
  variants: { tone: { ...STATUS_EDGE, ok: 'border-po-border-soft' } },
  defaultVariants: { tone: 'neutral' },
});

/** The same tone as a row: no card, one coloured edge, and the group's separators between rows. A settled row keeps a quiet edge. */
export const messageItemRowVariants = cva('overflow-hidden border-l-2 transition-colors', {
  variants: { tone: { ...STATUS_EDGE, ok: 'border-transparent', neutral: 'border-transparent' } },
  defaultVariants: { tone: 'neutral' },
});

/** The card's lead: the tool chip, the "Tool call" caption, then the name and its summary on one line. */
function ToolCallLead({ title, children }: { title: ReactNode; children?: ReactNode }) {
  const t = useT();
  return (
    <>
      <span
        aria-hidden
        className="grid size-9 shrink-0 place-items-center rounded-full bg-po-rail text-po-dim max-sm:hidden"
      >
        <WrenchIcon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-sm text-po-dim">{t('webComponents.messageItem.toolCall', 'Tool call')}</span>
        <div className="flex min-w-0 items-center gap-2 text-base">
          <span className="min-w-0 truncate font-semibold text-po-hi">{title}</span>
          <div data-slot="message-item-summary" className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            {children}
          </div>
        </div>
      </div>
    </>
  );
}

export interface MessageItemProps
  extends Omit<ComponentProps<'div'>, 'children'>, VariantProps<typeof messageItemVariants> {
  /** Whether the header offers the expand toggle. A toggle that reveals nothing reads as broken, so the card decides. */
  expandable?: boolean;
  defaultExpanded?: boolean;
  /** Controlled mode; pair with onExpandedChange. Omit it and the item keeps its own state. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /** Plain content, or a function of the item's state for a card that picks its lines by `expanded`. */
  children?: ReactNode | ((state: MessageItemState) => ReactNode);
}

export function MessageItem({
  className,
  tone,
  expandable = false,
  defaultExpanded = false,
  expanded,
  onExpandedChange,
  children,
  ...props
}: MessageItemProps) {
  const [own, setOwn] = useState(defaultExpanded);
  const group = useContext(MessageItemGroupContext);
  const headerAccessory = useContext(MessageItemHeaderAccessoryContext);
  const grouped = group !== null;
  // A grouped row is also inside an item; the row style already handles it.
  const nested = useContext(InsideMessageItemContext) && !grouped;
  const current = expanded ?? own;
  const state: MessageItemState = {
    tone: tone ?? 'neutral',
    headerAccessory,
    expandable,
    expanded: current,
    nested,
    toggle: () => {
      const next = !current;
      if (expanded === undefined) setOwn(next);
      onExpandedChange?.(next);
    },
  };
  return (
    <MessageItemContext.Provider value={state}>
      <MessageItemHeaderAccessoryContext value={null}>
        <InsideMessageItemContext value>
          <div
            data-slot="message-item"
            data-expanded={current}
            data-grouped={grouped}
            data-nested={nested}
            className={cn(
              grouped ? messageItemRowVariants({ tone }) : nested ? 'min-w-0' : messageItemVariants({ tone }),
              className,
            )}
            {...props}
          >
            {typeof children === 'function' ? children(state) : children}
          </div>
        </InsideMessageItemContext>
      </MessageItemHeaderAccessoryContext>
    </MessageItemContext.Provider>
  );
}

export interface MessageItemGroupProps
  extends Omit<ComponentProps<'div'>, 'title'>, VariantProps<typeof messageItemVariants> {
  /** The bold label at the left of the group header: the tool the run belongs to. */
  title: ReactNode;
  /** The line beside it, such as how many calls the group holds. */
  summary?: ReactNode;
  /** The badge text; defaults to the tone's label, null hides the badge. */
  badge?: ReactNode | null;
  defaultExpanded?: boolean;
  children?: ReactNode;
}

/**
 * One frame around a run of items that belong together.
 *
 * A transcript that calls the same tool five times in a row is five identical
 * frames, five gutter labels and five gaps, and the repetition reads louder
 * than the commands do. The group draws the frame once and each item inside it
 * becomes a row: same header, same expand, no card of its own. The tone still
 * belongs to the row, as an edge, so a failure in the middle of a run is not
 * flattened into the group's own outcome.
 */
export function MessageItemGroup({
  className,
  tone,
  title,
  summary,
  badge,
  children,
  defaultExpanded = false,
  ...props
}: MessageItemGroupProps) {
  return (
    <MessageItem
      tone={tone}
      expandable
      defaultExpanded={defaultExpanded}
      className={className}
      data-slot="message-item-group"
      {...props}
    >
      {({ expanded }) => (
        <>
          <MessageItemHeader title={title} badge={badge}>
            <span className="min-w-0 flex-1 truncate text-po-faint">{summary}</span>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemGroupContext.Provider value={{ tone: tone ?? 'neutral' }}>
              <div className="flex flex-col divide-y divide-po-border-soft border-t border-po-border-soft">
                {children}
              </div>
            </MessageItemGroupContext.Provider>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

/** The tone a tool call's item wears: running while the tool runs, then its outcome. */
export function toolTone(state: { running: boolean; isError: boolean }): StatusTone {
  return state.running ? 'running' : state.isError ? 'error' : 'ok';
}

/** The badge text a tone reads as when the header is not told otherwise; empty hides the badge. */
export const STATUS_LABEL: Readonly<Record<StatusTone, string>> = {
  neutral: '',
  running: 'Running',
  ok: 'Completed',
  error: 'Failed',
  info: 'Info',
  accent: 'Note',
};

/** STATUS_LABEL, translated where it is rendered. */
function statusLabel(t: ReturnType<typeof useT>, tone: StatusTone): string {
  switch (tone) {
    case 'running':
      return t('webComponents.messageItem.running', 'Running');
    case 'ok':
      return t('webComponents.messageItem.completed', 'Completed');
    case 'error':
      return t('webComponents.messageItem.failed', 'Failed');
    case 'info':
      return t('webComponents.messageItem.info', 'Info');
    case 'accent':
      return t('webComponents.messageItem.note', 'Note');
    default:
      return STATUS_LABEL[tone];
  }
}

const OUTCOME_ICON: Partial<Record<StatusTone, ReactNode>> = {
  running: <LoaderIcon aria-hidden className="size-3 animate-spin" />,
  ok: <CheckIcon aria-hidden className="size-3" />,
  error: <AlertIcon aria-hidden className="size-3" />,
};

/** The sentence-case outcome pill, led by the tone's icon. A narrow card (a phone, a side drawer) keeps the icon and leaves the words to screen readers. */
function OutcomeBadge({ tone, children, ...props }: ComponentProps<typeof StatusBadge> & { tone: StatusTone }) {
  return (
    <StatusBadge tone={tone} size="md" className="gap-1 font-semibold" {...props}>
      {OUTCOME_ICON[tone]}
      <span className={OUTCOME_ICON[tone] ? '@max-md:sr-only' : undefined}>{children}</span>
    </StatusBadge>
  );
}

export interface MessageItemHeaderProps extends Omit<ComponentProps<'div'>, 'title'> {
  /** The bold label at the left: the tool name. */
  title: ReactNode;
  /** The badge text; defaults to the tone's label, null hides the badge. */
  badge?: ReactNode | null;
  /** The summary beside the title; it gets the remaining width. */
  children?: ReactNode;
}

/** Inside a group these two are the quiet outcome: the group's header has already said it. */
const SILENT_IN_GROUP: ReadonlySet<StatusTone> = new Set<StatusTone>(['ok', 'neutral']);

/**
 * The title row: label, summary, the tone's badge, and the expand toggle when
 * the item is expandable.
 *
 * A row inside a group says less. The group's header has already named the
 * tool and stated the run's outcome, so the row drops its title and speaks up
 * only when something went wrong or is still going: five OK badges down a run
 * of five are noise, and the one ERROR among them is the point.
 *
 * A nested item keeps its title but drops the chip and the caption: the outer
 * item already said this is a tool call. Its outcome is a bare glyph, as the
 * outer item's own call rows show it; the word stays for screen readers.
 */
export function MessageItemHeader({ className, title, badge, children, ...props }: MessageItemHeaderProps) {
  const { headerAccessory, tone, expandable, expanded, toggle, nested } = useMessageItem();
  const group = useContext(MessageItemGroupContext);
  const t = useT();
  const defaultLabel = group !== null && SILENT_IN_GROUP.has(tone) ? null : statusLabel(t, tone);
  const label = badge === undefined ? defaultLabel : badge;
  return (
    <div
      data-slot="message-item-header"
      className={cn(
        '@container flex min-h-11 items-center gap-3 px-4 py-3 text-sm text-po-dim',
        nested && 'min-h-9 px-0 py-0',
        className,
      )}
      {...props}
    >
      {group !== null ? (
        <div data-slot="message-item-summary" className="flex min-w-0 flex-1 items-center gap-2">
          {children}
        </div>
      ) : nested ? (
        <div className="flex min-w-0 flex-1 items-center gap-2 text-base">
          <span className="min-w-0 truncate font-semibold text-po-hi">{title}</span>
          <div data-slot="message-item-summary" className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            {children}
          </div>
        </div>
      ) : (
        <ToolCallLead title={title}>{children}</ToolCallLead>
      )}
      {headerAccessory}
      {label === null || label === '' ? null : nested && OUTCOME_ICON[tone] ? (
        <span data-testid="tool-status" className={cn(messageItemStatusVariants({ tone }), 'flex w-3 justify-center')}>
          {OUTCOME_ICON[tone]}
          <span className="sr-only">{label}</span>
        </span>
      ) : (
        <OutcomeBadge tone={tone} data-testid="tool-status">
          {label}
        </OutcomeBadge>
      )}
      {expandable ? (
        <Button
          variant="ghost"
          size="icon"
          data-testid="tool-expand"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? t('webComponents.messageItem.collapse', 'collapse')
              : t('webComponents.messageItem.expand', 'expand')
          }
          onClick={toggle}
          className="text-po-dim hover:text-po-blue"
        >
          {expanded ? <ChevronUpIcon className="size-4" /> : <ChevronDownIcon className="size-4" />}
        </Button>
      ) : null}
    </div>
  );
}

/** The body under the header, on the card's own surface; a nested item's body needs no rule or inset. */
export function MessageItemBody({ className, ...props }: ComponentProps<'div'>) {
  const { nested } = useMessageItem();
  return (
    <div
      data-slot="message-item-body"
      className={cn(
        'border-t border-po-border-soft px-4 py-3 text-base text-po-dim',
        nested && 'border-t-0 px-0 py-1',
        className,
      )}
      {...props}
    />
  );
}

/** The glyph a tone reads as in a status line. */
export const STATUS_GLYPH: Readonly<Record<StatusTone, string>> = {
  neutral: '…',
  running: '◐',
  ok: '✓',
  error: '✗',
  info: '●',
  accent: '●',
};

export const messageItemStatusVariants = cva('shrink-0', {
  variants: {
    tone: {
      neutral: 'text-po-faint',
      running: 'text-po-yellow',
      ok: 'text-po-green',
      error: 'text-po-red',
      info: 'text-po-blue',
      accent: 'text-po-magenta',
    } satisfies Record<StatusTone, string>,
  },
  defaultVariants: { tone: 'neutral' },
});

export interface MessageItemStatusProps extends ComponentProps<'span'>, VariantProps<typeof messageItemStatusVariants> {
  /** Replaces the tone's glyph. */
  glyph?: string;
  /** Renders as a button that expands the item: the "N more line(s)" hint. Only className carries over. */
  expands?: boolean;
}

/** The one-line status under a body: `◐ running`, `✗ failed`, `✓ done`, or the hint that more is hidden. */
export function MessageItemStatus({
  className,
  tone,
  glyph,
  expands = false,
  children,
  ...props
}: MessageItemStatusProps) {
  const { expanded, toggle } = useMessageItem();
  const content = (
    <>
      <span className={messageItemStatusVariants({ tone })}>{glyph ?? STATUS_GLYPH[tone ?? 'neutral']}</span>
      <span>{children}</span>
    </>
  );
  if (expands) {
    return (
      <button
        type="button"
        data-slot="message-item-status"
        data-testid="tool-more"
        aria-expanded={expanded}
        onClick={toggle}
        className={cn(
          'flex min-h-6 min-w-6 cursor-pointer items-center gap-1.5 rounded text-po-faint hover:text-po-blue focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none',
          className,
        )}
      >
        {content}
      </button>
    );
  }
  return (
    <span
      data-slot="message-item-status"
      className={cn('flex items-center gap-1.5 text-po-faint', className)}
      {...props}
    >
      {content}
    </span>
  );
}
