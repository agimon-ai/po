import { PO_REGIONS, useT, type TabContribution, type TransientTab } from '@agimon-ai/po-core/web';
import { AppWindowIcon, CloseIcon } from '@agimon-ai/po-web-components';
import {
  HOST_SLOTS,
  closeTransientTab,
  findTransientTab,
  sessionsStore,
  transientTabsStore,
  useActiveSessionMeta,
  usePluginSlotProps,
  useTransientTabs,
  watchDashboardTranscript,
  webTabs,
} from '@agimon-ai/po-web-dashboard';
import {
  PluginSurface,
  Composer,
  ComposerPortrait,
  ConversationStripBar,
  ConversationAside,
  DockConversation,
  DockedSheet,
  QuietTurn,
  ResponseActivitySheet,
  ResponseActivitySurfaceContext,
  releaseResponseActivitySurface,
  SelectionBar,
  SessionSettings,
  SessionTranscriptView,
  Timeline,
  TransferNotice,
  type TranscriptTurnRenderProps,
} from '@agimon-ai/po-web-dashboard/views';
import { Link } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { createContext, useId, memo, useEffect, useState, type ReactNode } from 'react';

import { SessionSettingsTrigger } from './SessionSettingsTrigger';

/** The focused session's turn: no "Reply ready" line, and a working row while words still stream. */
export function DesktopQuietTurn(props: TranscriptTurnRenderProps) {
  return <QuietTurn {...props} showReadyCue={false} trailingWorkingRow />;
}

/** A read-along window's turn: tapping a row records it, and the window's own click focuses the session. */
function WatchingQuietTurn(props: TranscriptTurnRenderProps) {
  return <QuietTurn {...props} interactive={false} showReadyCue={false} trailingWorkingRow />;
}

/** Below this window width, side sheets slide over the conversation instead of narrowing it. */
const MODAL_SHEET_WIDTH = 720;

/** A window's sheet presentation from its own width, since a desktop window can be narrow on a wide screen. */
function useSheetPresentation(): [(node: HTMLDivElement | null) => void, 'docked' | 'modal', HTMLDivElement | null] {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [modal, setModal] = useState(false);
  useEffect(() => {
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const measure = (width: number): void => setModal(width > 0 && width < MODAL_SHEET_WIDTH);
    measure(node.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, modal ? 'modal' : 'docked', node];
}

export const WindowContext = createContext<{
  focused: boolean;
  presentation: 'modal' | 'docked';
  container: HTMLDivElement | null;
} | null>(null);
export function DesktopConversationFrame({
  focused,
  children,
  surfaceId: providedId,
}: {
  focused: boolean;
  children: ReactNode;
  surfaceId?: string;
}) {
  const instance = useId();
  const surfaceId = providedId ?? instance;
  const [windowFrameRef, presentation, container] = useSheetPresentation();
  useEffect(() => () => releaseResponseActivitySurface(surfaceId), [surfaceId]);
  return (
    <ResponseActivitySurfaceContext.Provider value={surfaceId}>
      <WindowContext.Provider value={{ focused, presentation, container }}>
        <div ref={windowFrameRef} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {children}
        </div>
      </WindowContext.Provider>
    </ResponseActivitySurfaceContext.Provider>
  );
}
const TAB =
  'flex h-8 shrink-0 items-center rounded-lg px-3 text-base focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none';
const TAB_ACTIVE = 'bg-po-rail font-semibold text-po-hi';
const TAB_IDLE = 'font-medium text-po-dim hover:bg-po-rail/60';

function noBadge(): number {
  return 0;
}

function alwaysVisible(): boolean {
  return true;
}

/** A declared plugin tab; one component per tab keeps its hooks unconditional. A hidden tab still shows while open. */
function PluginTab({ tab, sessionId, active }: { tab: TabContribution; sessionId: string; active: boolean }) {
  const count = (tab.useBadge ?? noBadge)(sessionId);
  const visible = (tab.useVisible ?? alwaysVisible)(sessionId);
  if (!visible && !active) return null;
  return (
    <Link
      to="/session/$sessionId/$tabId"
      params={{ sessionId, tabId: tab.id }}
      data-testid={`tab-${tab.id}`}
      aria-current={active ? 'page' : undefined}
      className={`${TAB} gap-1.5 ${active ? TAB_ACTIVE : TAB_IDLE}`}
    >
      {tab.label}
      {count > 0 ? <span className="rounded-full bg-po-panel px-1.5 text-sm text-po-dim">{count}</span> : null}
    </Link>
  );
}

/** A tab a plugin opened at runtime: close it, or open it in its own window stacked on this one. */
function TemporaryTab({
  tab,
  sessionId,
  active,
  onOpenInWindow,
}: {
  tab: TransientTab;
  sessionId: string;
  active: boolean;
  onOpenInWindow: () => void;
}) {
  const t = useT();
  const action =
    'grid size-6 place-items-center rounded-full text-po-dim hover:bg-po-panel hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none';
  return (
    <span
      data-testid={`tab-${tab.id}-chip`}
      className={`flex h-8 shrink-0 items-center gap-0.5 rounded-lg pr-1 ${active ? TAB_ACTIVE : TAB_IDLE}`}
    >
      <Link
        to="/session/$sessionId/$tabId"
        params={{ sessionId, tabId: tab.id }}
        data-testid={`tab-${tab.id}`}
        title={tab.label}
        aria-current={active ? 'page' : undefined}
        className="max-w-40 truncate rounded-lg py-1 pr-1 pl-3 focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
      >
        {tab.label}
      </Link>
      {active ? (
        <button
          type="button"
          aria-label={t('templateDesktop.session.openInWindow', 'Open {label} in its own window', { label: tab.label })}
          title={t('templateDesktop.session.openInWindow', 'Open {label} in its own window', { label: tab.label })}
          onClick={onOpenInWindow}
          className={action}
        >
          <AppWindowIcon aria-hidden className="size-3" />
        </button>
      ) : null}
      <button
        type="button"
        aria-label={t('templateDesktop.session.closeTab', 'Close {label}', { label: tab.label })}
        title={t('templateDesktop.session.closeTab', 'Close {label}', { label: tab.label })}
        data-testid={`tab-${tab.id}-close`}
        onClick={() => closeTransientTab(sessionId, tab.id)}
        className={action}
      >
        <CloseIcon aria-hidden className="size-3" />
      </button>
    </span>
  );
}

/** Elegant's reading column: the scroller spans the window so its scrollbar sits at the edge. */
const READING_SCROLLER = 'px-[max(1rem,calc((100%-var(--po-col-width))/2))]';

/**
 * The focused session: the one interactive window, laid out as Elegant's conversation. Tool calls
 * fold into a "View activity" row whose list docks on the window's right, and the quiet composer's
 * gear opens the session's settings beside it. Tabs sit under the title; a tab opened in its own
 * window leaves this row.
 */
export const FocusedSession = memo(function FocusedSession({
  sessionId,
  tabId,
  focused,
  windowedTabs: windowedList,
  onOpenInWindow,
  narrow,
  conversationShown,
  onAskPo,
  surfaceVisible,
  activitySurfaceId,
}: {
  activitySurfaceId?: string;
  sessionId: string;
  tabId: string | undefined;
  focused: boolean;
  /** Temporary tabs that have their own window, newline-joined so the prop compares by value. */
  windowedTabs: string;
  onOpenInWindow: (sessionId: string, tabId: string) => void;
  /** Phone width: a file canvas's cue opens the conversation in a sheet instead of the rail. */
  narrow: boolean;
  /** The rail shows the Conversation face, so a file canvas needs no cue. */
  conversationShown: boolean;
  /** Shows the rail on its Conversation face; stable, so this memo holds. */
  onAskPo: () => void;
  /** True when the containing desktop window is neither minimized nor covered. */
  surfaceVisible?: boolean;
}) {
  const t = useT();
  const windowedTabs = windowedList === '' ? [] : windowedList.split('\n');
  const slotProps = usePluginSlotProps(sessionId);
  const shownTabId = tabId !== undefined && windowedTabs.includes(tabId) ? undefined : tabId;
  const transferLabel = useStore(sessionsStore, (state) => {
    if (state.transferringToId === null) return null;
    return (
      state.byId[state.transferringToId]?.summary.name ??
      t('templateDesktop.session.destination', 'destination session')
    );
  });
  const meta = useActiveSessionMeta();
  const dormant = meta?.summary.dormant === true;
  const transientTabs = useTransientTabs(sessionId).filter((tab) => !windowedTabs.includes(tab.id));
  const pluginTabs = webTabs(sessionId);
  const transientTab = useStore(transientTabsStore, (state) => findTransientTab(state, sessionId, shownTabId));
  const tab =
    (shownTabId === undefined ? undefined : pluginTabs.find((entry) => entry.id === shownTabId)) ?? transientTab;
  const childTab = tab === transientTab && transientTab?.presentation === 'childConversation';
  const composerContext = tab === transientTab ? transientTab?.composerContext : undefined;
  // A file canvas gives its composer to the rail's Conversation face, or to a sheet on a phone.
  const aside =
    tab !== undefined &&
    tab === transientTab &&
    !childTab &&
    transientTab.retainComposer === true &&
    transientTab.composerAside === true;
  const view = tab?.id ?? 'conversation';
  const hasTabs = pluginTabs.length > 0 || transientTabs.length > 0;

  // As in Elegant: session settings open from the composer's gear, so the panel shows only beside one.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const controlsAllowed = !childTab && (!tab || tab.targetSessionId !== undefined) && !dormant;
  const composerShown = !childTab && !aside && (!tab || tab.retainComposer === true);
  const settingsShown = settingsOpen && controlsAllowed && (composerShown || aside);

  const content: ReactNode =
    tab && aside ? (
      <ConversationAside
        key={tab.id}
        narrow={narrow}
        conversationShown={conversationShown}
        onOpenRail={onAskPo}
        conversation={
          <DockConversation
            label={tab.label}
            renderTurn={DesktopQuietTurn}
            composer={
              <Composer
                attentionFocused={focused}
                composerContext={composerContext}
                quiet
                destinationPortrait={() => (
                  <ComposerPortrait
                    profile={meta?.summary.profile?.displayName || meta?.summary.profile?.name}
                    caption={
                      <SessionSettingsTrigger
                        caption
                        open={settingsShown}
                        onToggle={controlsAllowed ? () => setSettingsOpen(!settingsShown) : undefined}
                      />
                    }
                  />
                )}
              />
            }
          />
        }
      >
        <tab.panel {...slotProps} surfaceVisible={surfaceVisible} />
      </ConversationAside>
    ) : tab ? (
      <tab.panel {...slotProps} surfaceVisible={surfaceVisible} />
    ) : (
      <Timeline renderTurn={DesktopQuietTurn} showThinking={false} scrollerClassName={READING_SCROLLER} />
    );
  const composer = composerShown ? (
    <Composer
      attentionFocused={focused}
      composerContext={composerContext}
      quiet
      inset="none"
      toolbar={
        controlsAllowed ? (
          <SessionSettingsTrigger open={settingsShown} onToggle={() => setSettingsOpen(!settingsShown)} />
        ) : undefined
      }
    />
  ) : null;
  // With a composer the controls open from its gear; a panel without one keeps the selection bar.
  const controls = controlsAllowed && !composerShown && !aside ? <SelectionBar /> : null;

  return (
    <>
      {hasTabs ? (
        // A plugin tab may hide itself; with only Chat left the strip has nothing to switch between.
        <nav
          aria-label={t('templateDesktop.session.views', 'Conversation views')}
          className="hidden shrink-0 items-center gap-1 overflow-x-auto px-3 pb-2 has-[>:nth-child(2)]:flex"
        >
          <Link
            to="/session/$sessionId"
            params={{ sessionId }}
            data-testid="tab-conversation"
            aria-current={view === 'conversation' ? 'page' : undefined}
            className={`${TAB} ${view === 'conversation' ? TAB_ACTIVE : TAB_IDLE}`}
          >
            {t('templateDesktop.session.chat', 'Chat')}
          </Link>
          {pluginTabs.map((entry) => (
            <PluginTab key={entry.id} tab={entry} sessionId={sessionId} active={view === entry.id} />
          ))}
          {transientTabs.map((entry) => (
            <TemporaryTab
              key={entry.id}
              tab={entry}
              sessionId={sessionId}
              active={view === entry.id}
              onOpenInWindow={() => onOpenInWindow(sessionId, entry.id)}
            />
          ))}
        </nav>
      ) : null}
      {transferLabel === null ? null : (
        <TransferNotice>
          {t('templateDesktop.session.transferringVoice', 'Transferring voice to {name}...', { name: transferLabel })}
        </TransferNotice>
      )}
      <ConversationStrip sessionId={sessionId} />
      <DesktopConversationFrame focused={focused} surfaceId={activitySurfaceId}>
        <div data-po-region={PO_REGIONS.content} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {content}
          <div className={tab ? 'shrink-0' : 'w-full shrink-0 px-[max(1rem,calc((100%-var(--po-col-width))/2))]'}>
            {composer === null ? null : <div className="mb-2 sm:mb-4">{composer}</div>}
            {controls}
          </div>
        </div>
        {/* A response's "View activity" docks beside the conversation, including canvas-aside DockConversation. */}
        {tab && !aside ? null : (
          <WindowContext.Consumer>
            {(surface) => (
              <ResponseActivitySheet
                sessionId={sessionId}
                presentation={surface?.presentation}
                container={surface?.presentation === 'modal' ? surface.container : undefined}
              />
            )}
          </WindowContext.Consumer>
        )}
        {settingsShown ? (
          <WindowContext.Consumer>
            {(surface) => (
              <DockedSheet
                side="right"
                open
                label={t('templateDesktop.session.sheet', 'Session')}
                defaultWidth={360}
                minWidth={360}
                maxWidth={360}
                fixed
                presentation={surface?.presentation}
                testId="session-settings-sheet"
                region="settings"
              >
                <SessionSettings onClose={() => setSettingsOpen(false)} />
              </DockedSheet>
            )}
          </WindowContext.Consumer>
        ) : null}
      </DesktopConversationFrame>
    </>
  );
});

/** Any other session: a live, read-only transcript. Clicking the window focuses the session. */
export const WatchingSession = memo(function WatchingSession({ sessionId }: { sessionId: string }) {
  const t = useT();
  return (
    <>
      <ConversationStrip sessionId={sessionId} />
      <div className="flex min-h-0 w-full flex-1 flex-col overflow-hidden px-[max(1rem,calc((100%-var(--po-col-width))/2))]">
        <SessionTranscriptView
          sessionId={sessionId}
          watch={watchDashboardTranscript}
          renderTurn={WatchingQuietTurn}
          showThinking={false}
        />
      </div>
      <p className="shrink-0 px-6 pb-4 text-center text-sm text-po-dim">
        {t('templateDesktop.session.clickToFocus', 'Click to focus and reply')}
      </p>
    </>
  );
});

/** A plugin's line about the window's own session, such as the run a workflow step belongs to. */
function ConversationStrip({ sessionId }: { sessionId: string }) {
  return (
    <ConversationStripBar className="w-full px-[max(1rem,calc((100%-var(--po-col-width))/2))] pb-2">
      <PluginSurface slot={HOST_SLOTS.conversationStrip} sessionId={sessionId} />
    </ConversationStripBar>
  );
}

/** A temporary tab in its own window: the panel it was opened with, and the composer when it keeps one. */
export const TabWindowBody = memo(function TabWindowBody({
  sessionId,
  tabId,
  focused,
  surfaceVisible,
}: {
  sessionId: string;
  tabId: string;
  focused: boolean;
  surfaceVisible?: boolean;
}) {
  const slotProps = usePluginSlotProps(sessionId);
  const tab = useStore(transientTabsStore, (state) => findTransientTab(state, sessionId, tabId));
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  if (tab === undefined) return null;
  const Panel = tab.panel;
  // Only the focused session takes input, and only from the window in front of its stack.
  const composer =
    tab.presentation !== 'childConversation' && tab.retainComposer === true && focused && activeId === sessionId;
  return (
    <DesktopConversationFrame focused={focused && activeId === sessionId}>
      <div data-po-region={PO_REGIONS.content} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <Panel {...slotProps} surfaceVisible={surfaceVisible} />
        {composer ? <Composer attentionFocused={focused} composerContext={tab.composerContext} /> : null}
      </div>
    </DesktopConversationFrame>
  );
});
