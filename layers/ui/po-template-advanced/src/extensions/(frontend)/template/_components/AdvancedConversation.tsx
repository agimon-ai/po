import { useT } from '@agimon-ai/po-core/web';
import { HOST_SLOTS, PLUGINS_PAGE_ID, TEAM_PAGE_ID, useDashboardRoute } from '@agimon-ai/po-web-dashboard';
import { webTabs } from '@agimon-ai/po-web-dashboard';
import { sessionsStore, useActiveSessionMeta, useNoSessions } from '@agimon-ai/po-web-dashboard';
import { useActiveSession } from '@agimon-ai/po-web-dashboard';
import { findTransientTab, transientTabsStore } from '@agimon-ai/po-web-dashboard';
import { dockTabFor, setDockOpen, setDockTab, uiStore } from '@agimon-ai/po-web-dashboard';
import { useMediaQuery } from '@agimon-ai/po-web-dashboard';
import { usePluginSlotProps } from '@agimon-ai/po-web-dashboard';
import { useWebPluginRegistry } from '@agimon-ai/po-web-dashboard';
import { ActivityDock } from '@agimon-ai/po-web-dashboard/views';
import { SelectionBar } from '@agimon-ai/po-web-dashboard/views';
import { Composer } from '@agimon-ai/po-web-dashboard/views';
import { ConversationAside, DockConversation } from '@agimon-ai/po-web-dashboard/views';
import { Timeline } from '@agimon-ai/po-web-dashboard/views';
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
import { WelcomePanel } from '@agimon-ai/po-web-dashboard/views';
import { ConversationStripBar, PluginSurface, TopBar, TransferNotice } from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import type { LayoutProps } from '../_types/layout';
import { AdvancedLayout } from './AdvancedLayout';

/**
 * Only this frame follows the rail, which changes with every session's summary. The conversation
 * slots keep their element identity, so another session's push skips the focused session's views.
 */
type HomeHosts = Parameters<typeof HomePage>[0]['hosts'];

export function AdvancedRailedLayout({
  onDismiss,
  homeHosts,
  ...props
}: Omit<LayoutProps, 'rail'> & { onDismiss: () => void; homeHosts?: HomeHosts }) {
  const rail = useSessionRail({ accountBrand: 'compact', onDismiss });
  const homeAttentionCount = useHomeAttentionCount(homeHosts);
  return <AdvancedLayout {...props} rail={{ ...rail, homeAttentionCount }} />;
}

export function AdvancedConversation({ homeHosts }: { homeHosts?: HomeHosts }) {
  const t = useT();
  useWebPluginRegistry();
  const dockOpen = useStore(uiStore, (state) => state.dockOpen);
  const [railOpen, setRailOpen] = useState(false);
  const [mobileActivityOpen, setMobileActivityOpen] = useState(false);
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
  const dialogId = useActiveSession((state) => state.dialog?.id ?? null);
  // A declared tab first, then one a plugin opened at runtime for this session.
  const transientTab = useStore(transientTabsStore, (state) => findTransientTab(state, sessionId, tabId));
  const tab =
    (tabId === undefined ? undefined : webTabs(sessionId ?? null).find((entry) => entry.id === tabId)) ?? transientTab;
  // Only a runtime tab carries composer context; a declared tab with the same id wins and carries none.
  const childTab = tab === transientTab && transientTab?.presentation === 'childConversation';
  const composerContext = tab === transientTab ? transientTab?.composerContext : undefined;
  // A file canvas whose conversation sits beside it: the dock's Conversation tab when wide, a sheet otherwise.
  const aside =
    tab !== undefined &&
    tab === transientTab &&
    !childTab &&
    transientTab.retainComposer === true &&
    transientTab.composerAside === true;
  const wide = useMediaQuery('(min-width: 1024px)');
  const dockTab = useStore(uiStore, (state) => dockTabFor(state, focusedId));
  // Only one prompt is mounted at a time, so the sheet and the rail tab share this body by turns.
  const asideConversation =
    aside && tab !== undefined ? (
      <DockConversation label={tab.label} composer={<Composer quiet composerContext={composerContext} />} />
    ) : null;

  // Both side panels are temporary drawers on mobile. Route changes can also
  // come from plugin navigation, so they dismiss the drawers even when no
  // drawer item produced the navigation event directly. A modal must not
  // compete with the mobile activity drawer for the viewport either, so an
  // opening dialog closes it. Both are adjustments made while rendering the
  // change rather than in an effect, so no extra pass paints the open drawer.
  const routeKey = `${kind}\u0000${sessionId ?? ''}\u0000${tabId ?? ''}\u0000${pageId ?? ''}\u0000${routeWorkspaceId ?? ''}`;
  const [lastRouteKey, setLastRouteKey] = useState(routeKey);
  if (lastRouteKey !== routeKey) {
    setLastRouteKey(routeKey);
    setRailOpen(false);
    setMobileActivityOpen(false);
  }

  const [lastDialogId, setLastDialogId] = useState(dialogId);
  if (lastDialogId !== dialogId) {
    setLastDialogId(dialogId);
    if (dialogId !== null) {
      setMobileActivityOpen(false);
      setRailOpen(false);
    }
  }

  const closeActivity = (): void => {
    if (mobileActivityOpen) setMobileActivityOpen(false);
    else setDockOpen(false);
  };
  // A plugin page or Home keeps the rail and fills the main area; it draws its own header.
  const page =
    pageId !== undefined ? (
      <PluginPage
        pageId={pageId}
        sessionId={null}
        workspaceId={routeWorkspaceId}
        onShowSessions={() => setRailOpen(true)}
      >
        {pageId === PLUGINS_PAGE_ID ? <PluginsPage workspaceId={routeWorkspaceId} pluginId={pluginId} /> : null}
        {pageId === TEAM_PAGE_ID ? <TeamPage /> : null}
      </PluginPage>
    ) : kind === 'workspace' && routeWorkspaceId !== undefined ? (
      <WorkspacePage workspaceId={routeWorkspaceId} onShowSessions={() => setRailOpen(true)} />
    ) : kind === 'home' && !noSessions ? (
      <HomePage hosts={homeHosts} onShowSessions={() => setRailOpen(true)} />
    ) : null;
  return (
    <div data-testid="cockpit" className="h-full min-w-0 overflow-hidden">
      <AdvancedRailedLayout
        view={page || tab ? 'panel' : noSessions ? 'welcome' : 'conversation'}
        navigationOpen={railOpen}
        desktopActivityOpen={dockOpen}
        mobileActivityOpen={mobileActivityOpen}
        onNavigationOpenChange={setRailOpen}
        onDesktopActivityOpenChange={setDockOpen}
        onMobileActivityOpenChange={setMobileActivityOpen}
        onDismiss={() => setRailOpen(false)}
        homeHosts={homeHosts}
        slots={{
          header: (options) =>
            page ? null : (
              <>
                <TopBar
                  {...options}
                  view={tab?.id ?? 'conversation'}
                  onShowSessions={() => {
                    setMobileActivityOpen(false);
                    setRailOpen(true);
                  }}
                  onShowActivity={() => {
                    setRailOpen(false);
                    setMobileActivityOpen(true);
                  }}
                />
                {/* A plugin's line about this session, such as the run a workflow step belongs to. */}
                <ConversationStripBar className="px-[max(0.75rem,calc((100%-min(100%-1.5rem,960px))/2))] pt-2">
                  <PluginSurface slot={HOST_SLOTS.conversationStrip} sessionId={sessionId ?? null} />
                </ConversationStripBar>
              </>
            ),
          notices:
            transferLabel === null ? null : (
              <TransferNotice>
                {t('templateAdvanced.conversation.transferringVoice', 'Transferring voice to {name}...', {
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
                narrow={!wide}
                conversationShown={wide && dockOpen && dockTab === 'conversation'}
                onOpenRail={() => {
                  setDockOpen(true);
                  setDockTab(focusedId, 'conversation');
                }}
                conversation={asideConversation}
              >
                <tab.panel {...slotProps} />
              </ConversationAside>
            ) : (
              <tab.panel {...slotProps} />
            )
          ) : noSessions ? (
            <WelcomePanel />
          ) : (
            <Timeline scrollerClassName="px-[max(0.75rem,calc((100%-min(100%-1.5rem,960px))/2))]" />
          ),
          composer: page ? null : tab ? (
            !childTab && tab.retainComposer === true && !aside ? (
              <Composer composerContext={composerContext} inset="none" />
            ) : null
          ) : noSessions ? null : (
            <Composer inset="none" />
          ),
          controls:
            !childTab && !page && (!tab || tab.targetSessionId !== undefined) && !noSessions && dormantMeta === null ? (
              <SelectionBar />
            ) : null,
          activity: page ? null : (
            <ActivityDock
              // The hidden dock stays mounted below lg, so the rail's prompt mounts only when it can show.
              conversation={aside && wide && dockOpen ? asideConversation : undefined}
              conversationBeside={aside ? transientTab?.asideFace : undefined}
              conversationLabel={aside ? tab?.label : undefined}
              scope={
                tab === transientTab && transientTab?.targetSessionId !== undefined
                  ? transientTab.activityScope
                  : undefined
              }
              onClose={closeActivity}
              onOpenContent={() => setMobileActivityOpen(false)}
            />
          ),
        }}
      />
      <SessionRailDialogs />
    </div>
  );
}
