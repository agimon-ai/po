import { type DockFaceContribution, useT } from '@agimon-ai/po-core/web';
import { ActivityIcon, Button, MessageIcon, NavTabBadge, PuzzleIcon } from '@agimon-ai/po-web-components';
import { useEffect, useRef } from 'react';

import type { DockTab } from '../../stores/uiStore';

const ACTIVITY_TAB = { id: 'activity', icon: ActivityIcon } as const;
const CONVERSATION_TAB = { id: 'conversation', icon: MessageIcon } as const;
const CONTEXT_TAB = { id: 'context', icon: PuzzleIcon } as const;

type Tab = Pick<DockFaceContribution, 'label' | 'icon'> & { id: DockTab };

/**
 * Activity first, then the session's plugin-contributed faces, with Context always last.
 * Conversation, when offered, sits right after the face it is beside, the pair grouped as one piece
 * of work; without that face it keeps its place after Activity.
 */
export function DockTabs({
  contributed = [],
  conversation = false,
  conversationBeside,
  conversationLabel,
  active,
  onSelect,
  badges = {},
  waiting = 0,
  blocked = false,
  attention = [],
}: {
  contributed?: readonly DockFaceContribution[];
  /** The host is showing the conversation in the dock, beside a panel that gave up its own prompt. */
  conversation?: boolean;
  /** The face the conversation sits beside, grouped with it, such as the one whose canvas gave up the prompt. */
  conversationBeside?: string;
  /** What the conversation is about, such as the open file; names the Conversation tab and the group. */
  conversationLabel?: string;
  /** The face on screen, which may be a fallback for the saved pick. */
  active: DockTab;
  /** The person picked a face. */
  onSelect: (tab: DockTab) => void;
  /** Items on a face that want the person's eye, such as unviewed files. Zero shows nothing. */
  badges?: Readonly<Record<string, number>>;
  /** Things in Activity waiting on the person, such as pending approvals; shown in rose on the Activity tab. */
  waiting?: number;
  blocked?: boolean;
  /** Faces that just appeared; they announce themselves with a short tint instead of taking over. */
  attention?: readonly string[];
}) {
  const t = useT();
  const activityTab: Tab = { ...ACTIVITY_TAB, label: t('webDashboard.activity.tabActivity', 'Activity') };
  const contextTab: Tab = { ...CONTEXT_TAB, label: t('webDashboard.activity.tabContext', 'Context') };
  const rest: Tab[] = [
    ...contributed.map(({ id, label, icon, translateLabel }) => ({ id, label: translateLabel?.(t) ?? label, icon })),
    contextTab,
  ];
  const conversationTab: Tab = {
    ...CONVERSATION_TAB,
    label:
      conversationLabel === undefined
        ? t('webDashboard.activity.tabConversation', 'Conversation')
        : t('webDashboard.activity.tabConversationAbout', 'Conversation about {label}', { label: conversationLabel }),
  };
  const beside = conversation ? rest.find((tab) => tab.id === conversationBeside) : undefined;
  // Each entry is one tab, or a face and the conversation beside it drawn as one group.
  const items: (Tab | readonly [Tab, Tab])[] = beside
    ? [activityTab, ...rest.map((tab) => (tab === beside ? ([tab, conversationTab] as const) : tab))]
    : [activityTab, ...(conversation ? [conversationTab] : []), ...rest];
  const listRef = useRef<HTMLDivElement>(null);
  const shown = attention.at(-1) ?? active;
  // A face that just appeared, or the one picked, is scrolled into the strip so
  // its tint and underline are seen rather than clipped at the rail's edge.
  useEffect(() => {
    const list = listRef.current;
    const tab = Array.from(list?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []).find(
      (element) => element.dataset.testid === `dock-tab-${shown}`,
    );
    if (!list || !tab) return;
    // The list is the tabs' offset parent, so these are positions inside the strip.
    const left = tab.offsetLeft;
    const right = left + tab.offsetWidth;
    const target =
      left < list.scrollLeft
        ? left
        : right > list.scrollLeft + list.clientWidth
          ? right - list.clientWidth
          : list.scrollLeft;
    if (target === list.scrollLeft) return;
    const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    list.scrollTo({ left: target, behavior: reduced ? 'auto' : 'smooth' });
  }, [shown]);

  const renderTab = (tab: Tab) => {
    const ask = tab.id === ACTIVITY_TAB.id;
    const count = ask ? waiting : (badges[tab.id] ?? 0);
    const countText =
      count > 0
        ? ask
          ? t('webDashboard.activity.badgeWaiting', ', {count} waiting for you', { count })
          : t('webDashboard.activity.badgeNew', ', {count} new', { count })
        : '';
    return (
      <Button
        key={tab.id}
        variant="ghost"
        size="xs"
        role="tab"
        aria-selected={tab.id === active}
        // An icon tab names itself on hover and to assistive tech, including any waiting/new count.
        aria-label={tab.icon ? `${tab.label}${countText}` : undefined}
        title={tab.icon ? `${tab.label}${countText}` : undefined}
        data-testid={`dock-tab-${tab.id}`}
        data-active={tab.id === active}
        data-attention={attention.includes(tab.id) || undefined}
        onClick={() => onSelect(tab.id)}
        // pt-2 leaves room for the count that overlaps the icon's top-right; the strip clips vertically.
        className={`h-auto shrink-0 gap-1.5 rounded-none border-b-2 px-0 pt-2 pb-3 text-base hover:bg-transparent ${
          tab.id === active
            ? 'border-po-green font-semibold text-po-hi'
            : 'border-transparent font-medium text-po-text hover:text-po-text'
        }`}
      >
        {/* The tint fades out through the transition when attention ends; reduced motion just removes it. */}
        <span
          className={`relative -mx-1.5 flex items-center rounded px-1.5 py-0.5 transition-colors duration-700 ${
            attention.includes(tab.id) ? 'bg-po-tint-green text-po-green' : ''
          }`}
        >
          {tab.icon ? <tab.icon className="size-5" /> : tab.label}
          {ask && blocked && count === 1 ? (
            <span aria-hidden className="absolute top-0 right-0 size-2 rounded-full bg-po-yellow" />
          ) : count > 0 ? (
            <>
              {/* On an icon the count sits on its top-right corner; beside a word it stays inline. */}
              <NavTabBadge active ask={ask} aria-hidden className={tab.icon ? 'absolute -top-2 -right-2' : 'ml-1.5'}>
                {count}
              </NavTabBadge>
              {tab.icon ? null : <span className="sr-only">{countText}</span>}
            </>
          ) : null}
        </span>
      </Button>
    );
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={t('webDashboard.activity.dockView', 'Dock view')}
      // The track is always there, so a face appearing never shifts the row; a
      // vertical wheel scrolls the strip sideways.
      onWheel={(event) => {
        if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY;
      }}
      className="relative flex min-w-0 items-end gap-6 overflow-x-scroll overflow-y-hidden pr-2 [scrollbar-width:thin]"
    >
      {items.map((item) =>
        'id' in item ? (
          renderTab(item)
        ) : (
          <div
            key={`group-${item[0].id}`}
            role="group"
            aria-label={t('webDashboard.activity.workingOn', 'Working on {label}', {
              label: conversationLabel ?? item[0].label,
            })}
            className="flex items-end gap-4 rounded-t-lg bg-po-panel px-2.5"
          >
            {item.map(renderTab)}
          </div>
        ),
      )}
    </div>
  );
}
