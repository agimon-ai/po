import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ActivityPanelContext } from '@agimon-ai/po-web-components';
import { Button, SidebarIcon } from '@agimon-ai/po-web-components';
import { Sheet, SheetContent } from '@agimon-ai/po-web-components';
import { composerStore, focusDraft, updateComposerState, useSessionAvatars } from '@agimon-ai/po-web-dashboard';
import { HOST_SLOTS, PLUGINS_PAGE_ID, TEAM_PAGE_ID, useDashboardRoute } from '@agimon-ai/po-web-dashboard';
import { webTabs } from '@agimon-ai/po-web-dashboard';
import { sessionsStore, useActiveSessionMeta, useNoSessions } from '@agimon-ai/po-web-dashboard';
import { firstSessionWelcomeFor, useActiveSession } from '@agimon-ai/po-web-dashboard';
import { findTransientTab, transientTabsStore } from '@agimon-ai/po-web-dashboard';
import { dockTabFor, setDockOpen, setDockTab, uiStore } from '@agimon-ai/po-web-dashboard';
import { useMediaQuery } from '@agimon-ai/po-web-dashboard';
import { usePluginSlotProps } from '@agimon-ai/po-web-dashboard';
import { useWebPluginRegistry } from '@agimon-ai/po-web-dashboard';
import { menuStore, useToolPrompt } from '@agimon-ai/po-web-dashboard';
import { ActivityDock } from '@agimon-ai/po-web-dashboard/views';
import { ConversationAside, DockConversation } from '@agimon-ai/po-web-dashboard/views';
import { SelectionBar, SessionSettings } from '@agimon-ai/po-web-dashboard/views';
import { Composer } from '@agimon-ai/po-web-dashboard/views';
import { Timeline, WelcomePanel } from '@agimon-ai/po-web-dashboard/views';
import {
  HomePage,
  PluginPage,
  PluginsPage,
  TeamPage,
  useHomeAttentionCount,
  WorkspacePage,
} from '@agimon-ai/po-web-dashboard/views';
import { SessionRailDialogs } from '@agimon-ai/po-web-dashboard/views';
import { useSessionRail } from '@agimon-ai/po-web-dashboard/views';
import { ConversationStripBar, PluginSurface, TopBar, TransferNotice } from '@agimon-ai/po-web-dashboard/views';
import {
  ComposerPortrait,
  QuietEmpty,
  QuietPortrait,
  QuietTurn,
  ResponseActivitySheet,
  responseActivityStoreFor,
  releaseResponseActivitySurface,
  ResponseActivitySurfaceContext,
} from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { useEffect, useId, useState } from 'react';

import type { LayoutProps } from '../_types/layout';
import { ElegantLayout } from './ElegantLayout';
import { ModeReveal } from './ModeReveal';
import { SessionSettingsTrigger } from './SessionSettingsTrigger';

/**
 * Only this frame follows the rail, which changes with every session's summary. The conversation
 * slots keep their element identity, so another session's push skips the focused session's views.
 */
type HomeHosts = Parameters<typeof HomePage>[0]['hosts'];

export function ElegantRailedLayout({
  onDismiss,
  homeHosts,
  ...props
}: Omit<LayoutProps, 'rail'> & { onDismiss: () => void; homeHosts?: HomeHosts }) {
  const rail = useSessionRail({ accountBrand: 'full', onDismiss });
  const homeAttentionCount = useHomeAttentionCount(homeHosts);
  return <ElegantLayout {...props} rail={{ ...rail, homeAttentionCount }} />;
}

/** A phone gets the rail as a temporary overlay; a wider screen keeps it docked across navigation. */
function narrowViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches;
}

/** Where the desktop rail's open or collapsed choice is remembered; one key per browser. */
const RAIL_STORAGE_KEY = 'po.web.elegant.rail';

function readRailOpen(): boolean {
  try {
    return window.localStorage.getItem(RAIL_STORAGE_KEY) !== 'closed';
  } catch {
    return true;
  }
}

/** Whether the rail choice was saved; when storage is blocked, the in-memory choice still applies for this page. */
function rememberRailOpen(open: boolean): boolean {
  try {
    window.localStorage.setItem(RAIL_STORAGE_KEY, open ? 'open' : 'closed');
    return true;
  } catch {
    return false;
  }
}

function PageControls({
  navigation,
  actions,
}: Pick<Parameters<NonNullable<WebPluginSlotProps['renderPageHeader']>>[0], 'navigation' | 'actions'>) {
  if (!navigation && !actions) return null;
  return (
    <div data-po-page-controls="" className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2">
      {navigation ? (
        <div className="flex min-w-0 max-w-full items-center gap-2 overflow-x-auto">{navigation}</div>
      ) : null}
      {actions ? (
        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">{actions}</div>
      ) : null}
    </div>
  );
}
export function ElegantConversation({ homeHosts }: { homeHosts?: HomeHosts }) {
  const t = useT();
  useWebPluginRegistry();
  const surfaceId = useId();
  const responseActivityStore = responseActivityStoreFor(surfaceId);
  useEffect(() => () => releaseResponseActivitySurface(surfaceId), [surfaceId]);
  // A first visit starts calm: Activity shows only once the person has opened or closed it here.
  const dockOpen = useStore(uiStore, (state) => state.dockOpen && state.dockChosen);
  // A phone starts closed; a wider screen reopens however the person last left it.
  const [railOpen, setRailOpen] = useState(() => !narrowViewport() && readRailOpen());
  // Only a person's own choice on a wide screen is remembered, never a phone's automatic dismissal.
  const chooseRail = (open: boolean): void => {
    setRailOpen(open);
    if (!narrowViewport()) rememberRailOpen(open);
  };
  const toggleRail = (): void => chooseRail(!railOpen);
  const dismissRail = (): void => {
    if (narrowViewport()) setRailOpen(false);
  };
  const [mobileActivityOpen, setMobileActivityOpen] = useState(false);
  useEffect(() => {
    if ((!railOpen && !mobileActivityOpen) || !narrowViewport()) return;
    const opener = document.activeElement;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !narrowViewport()) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      if (mobileActivityOpen) setMobileActivityOpen(false);
      else setRailOpen(false);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [railOpen, mobileActivityOpen]);
  // Session settings open as a bottom sheet over the conversation, so nothing docked moves for them.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Right-hand sheets dock like the rail does on the left, so only a phone, where they cover the column, closes them.
  const dismissActivity = (): void => {
    if (!narrowViewport()) return;
    setMobileActivityOpen(false);
    responseActivityStore.setState(() => null);
  };
  const { kind, sessionId, tabId, pageId, pluginId, workspaceId: routeWorkspaceId } = useDashboardRoute();
  const slotProps = usePluginSlotProps(sessionId ?? null);
  const focusedId = useStore(sessionsStore, (state) => state.activeId);
  const transferLabel = useStore(sessionsStore, (state) => {
    if (state.transferringToId === null) return null;
    return state.byId[state.transferringToId]?.summary.name ?? 'destination session';
  });
  const noSessions = useNoSessions();
  const activeMeta = useActiveSessionMeta();
  const dormantMeta = activeMeta?.summary.dormant === true ? activeMeta : null;
  const dialog = useActiveSession((state) => state.dialog);
  const dialogId = dialog?.id ?? null;
  // The same test DialogOverlay uses: a select the settings' own menu claimed, or a tool's composer prompt,
  // is answered in place, so only a dialog nobody claimed takes the screen from the settings sheet.
  const claimedId = useStore(menuStore, (state) => state.claimed?.dialogId ?? null);
  const toolPromptId = useToolPrompt()?.dialog.id ?? null;
  const modalDialogId =
    dialog !== null &&
    activeMeta?.canInteract === true &&
    !(dialog.method === 'select' && claimedId === dialog.id) &&
    toolPromptId !== dialog.id
      ? dialog.id
      : null;
  // The same test the transcript uses to show its empty state, so the starters show exactly when it would.
  const emptyTranscript = useActiveSession((state) => state.entries.every((entry) => entry.kind === 'queued'));
  // A declared tab first, then one a plugin opened at runtime for this session.
  const transientTab = useStore(transientTabsStore, (state) => findTransientTab(state, sessionId, tabId));
  const tab =
    (tabId === undefined ? undefined : webTabs(sessionId ?? null).find((entry) => entry.id === tabId)) ?? transientTab;
  // Only a runtime tab carries composer context; a declared tab with the same id wins and carries none.
  const childTab = tab === transientTab && transientTab?.presentation === 'childConversation';
  const composerContext = tab === transientTab ? transientTab?.composerContext : undefined;
  // A file canvas keeps its conversation beside it: in the rail's Conversation tab when wide, a sheet when narrow.
  const aside =
    tab !== undefined &&
    tab === transientTab &&
    !childTab &&
    transientTab.retainComposer === true &&
    transientTab.composerAside === true;
  const narrow = useMediaQuery('(max-width: 767px)');
  const dockTab = useStore(uiStore, (state) => dockTabFor(state, focusedId));
  const responseSheetOpen = useStore(responseActivityStore, (state) => state !== null && state.sessionId === focusedId);
  // On narrow viewports, the per-run ResponseActivitySheet and the ActivityDock drawer are mutually exclusive.
  const [lastResponseSheetOpen, setLastResponseSheetOpen] = useState(responseSheetOpen);
  if (lastResponseSheetOpen !== responseSheetOpen) {
    setLastResponseSheetOpen(responseSheetOpen);
    if (narrow && responseSheetOpen) {
      setMobileActivityOpen(false);
      dismissRail();
    }
  }

  // Side panels are temporary drawers on mobile. Route changes can also come
  // from plugin navigation, so they dismiss the drawers even when no drawer
  // item produced the navigation event directly; a docked desktop rail stays.
  // A modal must not compete with a mobile drawer for the viewport either, so
  // an opening dialog closes it. Both are adjustments made while rendering the
  // change rather than in an effect, so no extra pass paints the open drawer.
  const routeKey = `${kind}\u0000${sessionId ?? ''}\u0000${tabId ?? ''}\u0000${pageId ?? ''}\u0000${routeWorkspaceId ?? ''}`;
  const [lastRouteKey, setLastRouteKey] = useState(routeKey);
  if (lastRouteKey !== routeKey) {
    setLastRouteKey(routeKey);
    dismissRail();
    dismissActivity();
    setSettingsOpen(false);
  }

  const [lastDialogId, setLastDialogId] = useState(dialogId);
  if (lastDialogId !== dialogId) {
    setLastDialogId(dialogId);
    if (dialogId !== null) {
      setMobileActivityOpen(false);
      dismissRail();
    }
  }

  const [lastModalDialogId, setLastModalDialogId] = useState(modalDialogId);
  if (lastModalDialogId !== modalDialogId) {
    setLastModalDialogId(modalDialogId);
    if (modalDialogId !== null) setSettingsOpen(false);
  }

  const closeActivity = (): void => {
    if (mobileActivityOpen) setMobileActivityOpen(false);
    else setDockOpen(false);
  };
  // A mode that just turned on takes the right edge for its tab, as the Activity button would. Open settings
  // stay open so the person can keep choosing; a phone, where Activity would cover them, skips the reveal.
  const revealMode = (tab: string): void => {
    dismissRail();
    if (!narrowViewport()) setDockOpen(true);
    else if (!settingsOpen) {
      responseActivityStore.setState(() => null);
      setMobileActivityOpen(true);
    }
    setDockTab(focusedId, tab);
  };
  const renderPageHeader: NonNullable<WebPluginSlotProps['renderPageHeader']> = ({ title, navigation, actions }) => (
    <>
      <header
        data-po-page-header=""
        data-po-window-drag
        className="sticky top-0 z-10 flex min-h-12 shrink-0 items-center gap-2 border-b border-po-border-soft bg-po-bg/95 py-1 pr-4 pl-[max(0.5rem,var(--po-window-inset-left,0px))]"
      >
        <Button
          variant="ghost"
          size="icon-md"
          aria-expanded={railOpen}
          aria-label={t('templateElegant.page.toggleSessions', 'Toggle sessions')}
          onClick={toggleRail}
        >
          <SidebarIcon aria-hidden className="size-4" />
        </Button>
        <h1 className="text-lg font-semibold text-po-hi">{title}</h1>
      </header>
      <PageControls navigation={navigation} actions={actions} />
    </>
  );
  const page =
    pageId !== undefined ? (
      <PluginPage
        renderPageHeader={renderPageHeader}
        pageId={pageId}
        sessionId={null}
        workspaceId={routeWorkspaceId}
        navigationToggle="always"
        onShowSessions={toggleRail}
      >
        {pageId === PLUGINS_PAGE_ID ? (
          <PluginsPage renderPageHeader={renderPageHeader} workspaceId={routeWorkspaceId} pluginId={pluginId} />
        ) : null}
        {pageId === TEAM_PAGE_ID ? <TeamPage /> : null}
      </PluginPage>
    ) : kind === 'workspace' && routeWorkspaceId !== undefined ? (
      <WorkspacePage workspaceId={routeWorkspaceId} navigationToggle="always" onShowSessions={toggleRail} />
    ) : kind === 'home' && !noSessions ? (
      <HomePage hosts={homeHosts} renderPageHeader={renderPageHeader} />
    ) : null;
  const controlsAllowed =
    !childTab &&
    activeMeta?.canInteract === true &&
    !page &&
    (!tab || tab.targetSessionId !== undefined) &&
    !noSessions &&
    dormantMeta === null;
  const composerShown = !childTab && !page && !noSessions && (!tab || tab.retainComposer === true);
  // A new session opens on the ask and its starters; the composer keeps its slot at the bottom so a custom
  // template or customisation that owns that slot still has it. The first-session welcome keeps its own layout.
  const askEmpty = controlsAllowed && !tab && emptyTranscript && firstSessionWelcomeFor(focusedId) === undefined;
  // The trigger lives in the composer, so the sheet shows only beside one.
  const settingsShown = settingsOpen && controlsAllowed && composerShown;
  const avatarUrls = useSessionAvatars(
    focusedId && activeMeta ? [focusedId] : [],
    focusedId && activeMeta ? { [focusedId]: activeMeta } : {},
  );
  const [pending, setPending] = useState<{ id: string; draft: string; example: string } | null>(null);
  if (pending && (pending.id !== focusedId || !controlsAllowed || tab || dialogId || !emptyTranscript))
    setPending(null);
  function insertStarter(example: string, expected = '') {
    if (!focusedId || !controlsAllowed || tab || dialogId || !example.trim()) return;
    const { activeId, byId } = sessionsStore.state;
    if (focusedId !== activeId || !byId[focusedId]?.canInteract || byId[focusedId]?.summary.dormant) return;
    const draft = composerStore.state[focusedId]?.draft ?? '';
    if (draft && draft !== expected) {
      setPending({ id: focusedId, draft, example });
      return;
    }
    setPending(null);
    updateComposerState(focusedId, (state) => ({
      ...state,
      draft: example,
      caret: example.length,
      dismissedToken: null,
    }));
    requestAnimationFrame(() => {
      if (sessionsStore.state.activeId === focusedId) focusDraft(focusedId);
    });
  }
  const quietComposer = (context?: typeof composerContext) => (
    <>
      {pending && pending.id === focusedId && !tab && controlsAllowed && !dialogId ? (
        <div
          role="group"
          aria-labelledby="replace-example"
          className="flex flex-wrap justify-center gap-2 px-4 py-2 text-center text-po-text"
        >
          <p id="replace-example" className="w-full" aria-live="polite">
            {t('templateElegant.empty.replaceDraft', 'Replace your draft with this example?')} {pending.example}
          </p>
          <Button
            className="min-h-11"
            onClick={() => {
              setPending(null);
              focusDraft(pending.id);
            }}
          >
            {t('templateElegant.empty.keepWriting', 'Keep writing')}
          </Button>
          <Button className="min-h-11" onClick={() => insertStarter(pending.example, pending.draft)}>
            {t('templateElegant.empty.useExample', 'Use example')}
          </Button>
        </div>
      ) : null}
      <Composer
        composerContext={context}
        quiet
        inset="none"
        destinationPortrait={(embedded) => (
          <ComposerPortrait
            embedded={embedded}
            caption={
              aside ? (
                <SessionSettingsTrigger
                  caption
                  open={settingsShown}
                  onToggle={controlsAllowed ? () => setSettingsOpen(!settingsShown) : undefined}
                />
              ) : undefined
            }
            profile={activeMeta?.summary.profile?.displayName || activeMeta?.summary.profile?.name}
            icon={focusedId ? avatarUrls[focusedId] : undefined}
          />
        )}
        toolbar={
          controlsAllowed && !aside ? (
            <SessionSettingsTrigger
              open={settingsShown}
              onToggle={() => {
                if (!settingsShown) {
                  setMobileActivityOpen(false);
                  dismissRail();
                }
                setSettingsOpen(!settingsShown);
              }}
            />
          ) : null
        }
      />
    </>
  );
  // Mounted in one place at a time (rail tab or narrow sheet), so focusPrompt finds the only prompt.
  const body = aside ? (
    <DockConversation label={tab.label} renderTurn={QuietTurn} composer={quietComposer(composerContext)} />
  ) : null;
  return (
    <ActivityPanelContext.Provider
      value={{
        sessionId: focusedId,
        open: (narrow ? mobileActivityOpen : dockOpen) && dockTab === 'activity',
        setOpen: (open) => (open ? revealMode('activity') : closeActivity()),
      }}
    >
      <ResponseActivitySurfaceContext.Provider value={surfaceId}>
        <div data-testid="cockpit" className="h-full min-w-0 overflow-hidden">
          <ElegantRailedLayout
            homeHosts={homeHosts}
            view={page || tab ? 'panel' : noSessions ? 'welcome' : 'conversation'}
            navigationOpen={railOpen}
            // The remembered dock choice applies on a wide screen; the settings sheet floats over it.
            desktopActivityOpen={dockOpen && !narrowViewport()}
            mobileActivityOpen={mobileActivityOpen}
            onNavigationOpenChange={chooseRail}
            onDesktopActivityOpenChange={setDockOpen}
            onMobileActivityOpenChange={setMobileActivityOpen}
            onDismiss={dismissRail}
            slots={{
              header: (options) =>
                page ? null : (
                  <>
                    <TopBar
                      {...options}
                      view={tab?.id ?? 'conversation'}
                      onShowSessions={() => {
                        dismissActivity();
                        toggleRail();
                      }}
                      onShowActivity={() => {
                        dismissRail();
                        setSettingsOpen(false);
                        if (narrowViewport()) {
                          setMobileActivityOpen((open) => {
                            if (!open) responseActivityStore.setState(() => null);
                            return !open;
                          });
                        } else setDockOpen(!dockOpen);
                      }}
                    />
                    {/* A plugin's line about this session, such as the run a workflow step belongs to. */}
                    <ConversationStripBar className="w-full px-[max(1rem,calc((100%-var(--po-col-width))/2))] pt-2">
                      <PluginSurface slot={HOST_SLOTS.conversationStrip} sessionId={sessionId ?? null} />
                    </ConversationStripBar>
                  </>
                ),
              notices:
                transferLabel === null ? null : (
                  <TransferNotice>
                    {t('templateElegant.conversation.transferringVoice', 'Transferring voice to {name}...', {
                      name: transferLabel,
                    })}
                  </TransferNotice>
                ),
              content: page ? (
                page
              ) : tab ? (
                aside ? (
                  <ConversationAside
                    key={tab.id}
                    narrow={narrow}
                    conversationShown={!narrow && dockOpen && dockTab === 'conversation'}
                    onOpenRail={() => revealMode('conversation')}
                    conversation={body}
                  >
                    <tab.panel {...slotProps} />
                  </ConversationAside>
                ) : (
                  <tab.panel {...slotProps} />
                )
              ) : noSessions ? (
                <WelcomePanel />
              ) : (
                <Timeline
                  showHistoryLoading
                  replyPortrait={QuietPortrait}
                  insertStarter={(example) => insertStarter(example)}
                  renderTurn={QuietTurn}
                  showThinking={false}
                  // Full-width scroller, reading column of 75% (896px to 1152px): the scrollbar sits at the window edge.
                  scrollerClassName="px-[max(1rem,calc((100%-var(--po-col-width))/2))]"
                  empty={
                    askEmpty
                      ? () => (
                          <QuietEmpty
                            insertStarter={insertStarter}
                            profile={activeMeta?.summary.profile}
                            avatarUrl={focusedId ? avatarUrls[focusedId] : undefined}
                          />
                        )
                      : undefined
                  }
                />
              ),
              composer: page
                ? null
                : tab
                  ? !childTab && tab.retainComposer === true && !aside
                    ? quietComposer(composerContext)
                    : null
                  : noSessions
                    ? null
                    : quietComposer(),
              // With a composer the controls open from its gear; a panel without one keeps the disclosure.
              controls: controlsAllowed && !composerShown ? <SelectionBar /> : null,
              // A response's "View activity" docks beside the conversation, including canvas-aside DockConversation.
              sheet: page || noSessions || (tab && !aside) ? null : <ResponseActivitySheet />,
              activity: page ? null : (
                <ActivityDock
                  scope={
                    tab === transientTab && transientTab?.targetSessionId !== undefined
                      ? transientTab.activityScope
                      : undefined
                  }
                  conversation={aside && !narrow && dockOpen ? body : undefined}
                  conversationBeside={aside ? transientTab?.asideFace : undefined}
                  conversationLabel={aside ? tab?.label : undefined}
                  onClose={closeActivity}
                  onOpenContent={dismissActivity}
                />
              ),
            }}
          />
          <SessionRailDialogs />
          <Sheet open={settingsShown} onOpenChange={setSettingsOpen}>
            <SheetContent
              side="bottom"
              data-po-region="settings"
              className="[--po-backdrop-wash:100%]"
              data-testid="session-settings-sheet"
            >
              {/* Mounted only while shown: closing it withdraws any question it still has open. */}
              {settingsShown ? <SessionSettings inSheet onClose={() => setSettingsOpen(false)} /> : null}
            </SheetContent>
          </Sheet>
          {page ? null : <ModeReveal sessionId={focusedId} onReveal={revealMode} />}
        </div>
      </ResponseActivitySurfaceContext.Provider>
    </ActivityPanelContext.Provider>
  );
}
