import { useT, type TabContribution, type TransientTab } from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  Button,
  CloseIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  GridIcon,
  Input,
  KebabIcon,
  MessageIcon,
  NavTab,
  NavTabBadge,
  SidebarIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import { Link, useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { OrganizationChartLink } from '../../components/OrganizationChartLink';
import { assistantName, assistantRole, isAssistantSummary } from '../../lib/assistantIdentity';
import { useActivityGroups } from '../../lib/composition';
import { defaultHostId, qualifyHostId, splitHostId } from '../../lib/hostIdentity';
import { webTabs } from '../../lib/pluginRegistry';
import { chartAddress } from '../../stores/coordinationStore';
import { useDashboardState } from '../../stores/dashboardStateStore';
import { openSessionGroups } from '../../stores/railDialogStore';
import { sessionsStore, useNoSessions } from '../../stores/sessionsStore';
import { renameSession, sessionStoreFor, useActiveSession } from '../../stores/sessionStore';
import { closeTransientTab, useTransientTabs } from '../../stores/transientTabsStore';
import { useActivityAttention } from '../../stores/useActivityAttention';
import { workspacesStore, workspaceHostLabelsStore } from '../../stores/workspacesStore';
import { TabLabel } from './TabLabel';
/** One registry tab: its hooks are stable per tab, so the calls are unconditional. A hidden tab still shows while open. */
function PluginTab({ tab, sessionId, active }: { tab: TabContribution; sessionId: string; active: boolean }) {
  const useBadge = tab.useBadge ?? noBadge;
  const count = useBadge(sessionId);
  const visible = (tab.useVisible ?? alwaysVisible)(sessionId);
  if (!visible && !active) return null;
  return (
    <NavTab asChild active={active}>
      <Link
        to="/session/$sessionId/$tabId"
        params={{ sessionId, tabId: tab.id }}
        data-testid={`tab-${tab.id}`}
        className="shrink-0"
      >
        {tab.label}
        {count > 0 ? (
          <NavTabBadge active={active} data-testid={`tab-${tab.id}-count`}>
            {count}
          </NavTabBadge>
        ) : null}
      </Link>
    </NavTab>
  );
}

function noBadge(): number {
  return 0;
}

function alwaysVisible(): boolean {
  return true;
}

/**
 * A tab a plugin opened at runtime: its link with the close beside it, since
 * a button cannot live inside a link. Closing the shown tab needs no
 * navigation of its own; the page falls back to the conversation once the
 * id is gone.
 */
function TransientTabChip({ tab, sessionId, active }: { tab: TransientTab; sessionId: string; active: boolean }) {
  const t = useT();
  const label = tab.translateLabel?.(t) ?? tab.label;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <span data-testid={`tab-${tab.id}-chip`} data-active={active} className="flex shrink-0 items-center gap-0.5">
      <NavTab asChild active={active}>
        <Link
          to="/session/$sessionId/$tabId"
          params={{ sessionId, tabId: tab.id }}
          data-testid={`tab-${tab.id}`}
          title={label}
          className="min-w-0 max-w-[160px]"
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        >
          <TabLabel label={label} reveal={active || hovered || focused} />
        </Link>
      </NavTab>
      <Button
        variant="ghost"
        size="icon"
        data-testid={`tab-${tab.id}-close`}
        title={t('webDashboard.topBar.closeTab', 'close this tab')}
        onClick={() => closeTransientTab(sessionId, tab.id)}
        className="h-5 w-5 shrink-0"
      >
        <CloseIcon className="h-2.5 w-2.5" />
      </Button>
    </span>
  );
}

/** A plugin tab inside the menu; one component per tab keeps its hooks unconditional. */
function MenuTab({ tab, sessionId, active }: { tab: TabContribution; sessionId: string; active: boolean }) {
  const count = (tab.useBadge ?? noBadge)(sessionId);
  const visible = (tab.useVisible ?? alwaysVisible)(sessionId);
  if (!visible && !active) return null;
  return (
    <DropdownMenuRadioItem value={tab.id} data-testid={`mobile-tab-${tab.id}`} className={MENU_TAB_CLASS}>
      <span className="min-w-0 truncate">{tab.label}</span>
      {count > 0 ? <NavTabBadge className="ml-auto">{count}</NavTabBadge> : null}
    </DropdownMenuRadioItem>
  );
}

// The shown tab reads jade like the strip's active tab; 44px rows for touch.
const MENU_TAB_CLASS = 'min-h-11 data-[state=checked]:font-semibold data-[state=checked]:text-po-green';
/**
 * Below sm the strip keeps only the shown tab, so the title, that tab and the
 * actions share one row; every tab is one tap away here.
 */
function MobileTabsMenu({
  sessionId,
  view,
  transientTabs,
}: {
  sessionId: string;
  view: string;
  transientTabs: readonly TransientTab[];
}) {
  const t = useT();
  const navigate = useNavigate();
  const pluginTabs = webTabs(sessionId);
  const open = (tabId: string): void => {
    if (tabId === 'conversation') void navigate({ to: '/session/$sessionId', params: { sessionId } });
    else void navigate({ to: '/session/$sessionId/$tabId', params: { sessionId, tabId } });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-md"
          data-testid="mobile-tabs-open"
          title={t('webDashboard.topBar.showTabs', 'Show tabs')}
          aria-label={t('webDashboard.topBar.showTabs', 'Show tabs')}
          className="shrink-0 text-po-dim sm:hidden"
        >
          <GridIcon className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-testid="mobile-tabs-menu" className="min-w-56 max-w-[calc(100vw-24px)]">
        <DropdownMenuLabel>{t('webDashboard.topBar.tabs', 'Tabs')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={view} onValueChange={open}>
          <DropdownMenuRadioItem value="conversation" data-testid="mobile-tab-conversation" className={MENU_TAB_CLASS}>
            {t('webDashboard.conversationAside.conversation', 'Conversation')}
          </DropdownMenuRadioItem>
          {pluginTabs.map((tab) => (
            <MenuTab key={tab.id} tab={tab} sessionId={sessionId} active={view === tab.id} />
          ))}
          {transientTabs.map((tab) => (
            <DropdownMenuRadioItem
              key={tab.id}
              value={tab.id}
              data-testid={`mobile-tab-${tab.id}`}
              className={MENU_TAB_CLASS}
            >
              <span className="min-w-0 truncate">{tab.translateLabel?.(t) ?? tab.label}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
export function TopBar({
  view = 'conversation',
  onShowSessions,
  onShowActivity,
  navigationToggle = 'mobile',
  activityToggle = 'mobile',
  sessionsOpen,
  sessionsBadge = 0,
  sessionsRunning: running = 0,
}: {
  view?: string;
  onShowSessions?: () => void;
  onShowActivity?: () => void;
  navigationToggle?: 'mobile' | 'always';
  activityToggle?: 'mobile' | 'always';
  /** A docked rail's state, so the sessions button toggles and says so. Absent for a drawer rail. */
  sessionsOpen?: boolean;
  /** How many things wait on the person across sessions; shown on the sessions button while the rail is hidden. */
  sessionsBadge?: number;
  /** How many sessions the rail shows as running; shown on the sessions button's lower corner. */
  sessionsRunning?: number;
}) {
  const t = useT();
  const session = useActiveSession((state) => state);
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const noSessions = useNoSessions();
  const ownerId = useStore(sessionsStore, (state) => state.tabOwnerId ?? state.activeId);
  const transientTabs = useTransientTabs(ownerId);
  const ownerSummary = useStore(sessionsStore, (state) =>
    ownerId === null ? undefined : state.byId[ownerId]?.summary,
  );
  const ownerName = ownerSummary?.name;
  const ownerWorkspaceId = ownerSummary?.workspaceId;
  const ownerIsAssistant = ownerSummary?.bot !== undefined;
  const ownerIsCoordinator = ownerSummary?.sessionProvenance === 'coordinator';
  const ownerProfile = ownerSummary?.profile;
  const ownerHost =
    ownerWorkspaceId !== undefined
      ? splitHostId(ownerWorkspaceId)?.hostId
      : ownerId !== null
        ? splitHostId(ownerId)?.hostId
        : undefined;
  const profileOrgPageId =
    ownerHost !== undefined && ownerHost !== defaultHostId() ? qualifyHostId(ownerHost, 'profiles') : 'profiles';
  const chartTarget =
    ownerWorkspaceId === undefined || ownerId === null || (!ownerIsAssistant && !ownerIsCoordinator)
      ? undefined
      : chartAddress(ownerWorkspaceId, ownerId);
  const workspaceLabel = useStore(workspacesStore, (state) =>
    ownerWorkspaceId === undefined ? undefined : state.byId[ownerWorkspaceId]?.name,
  );
  const ownerHostId = ownerHost ?? defaultHostId();
  const hostLabel = useStore(workspaceHostLabelsStore, (state) =>
    ownerHostId === undefined ? undefined : state[ownerHostId],
  );
  const ownerCanInteract = useStore(
    sessionsStore,
    (state) => ownerId !== null && state.byId[ownerId]?.canInteract === true,
  );
  const ownerAgentName = useStore(sessionStoreFor(ownerId), (state) => state.agent?.sessionName);
  const title = ownerName || ownerAgentName || t('webDashboard.home.untitled', 'Untitled');
  const [renaming, setRenaming] = useDashboardState(`session-title/${ownerId}/open`, false);
  const [draft, setDraft] = useDashboardState(`session-title/${ownerId}/draft`, '');
  const backgroundWorkActive = useActivityGroups(session.statuses, session.widgets, activeId, session.modes).some(
    (group) => group.active,
  );
  const { waitingCount: activityWaiting } = useActivityAttention(activeId);
  // The name lives in the agent, so the rail's rename and this one are the
  // same act through the same door; the new name arrives back on the socket.
  const profileOrgLink =
    chartTarget !== undefined && ownerIsAssistant && ownerProfile?.name ? (
      <Link
        to="/page/$pageId"
        params={{ pageId: profileOrgPageId }}
        search={{
          ...(ownerWorkspaceId === undefined ? {} : { workspace: ownerWorkspaceId }),
          item: ownerProfile.name,
          tab: 'organization',
        }}
        data-testid="top-bar-profile-organization"
      >
        {t('webDashboard.orgChart.profileOrganization', '{profile} · Organization', {
          profile: ownerProfile.displayName || ownerProfile.name,
        })}
      </Link>
    ) : undefined;
  const commitRename = (): void => {
    const next = draft.trim();
    if (ownerId !== null && sessionsStore.state.byId[ownerId]?.canInteract === true && next && next !== title)
      renameSession(next, ownerId);
    setRenaming(false);
  };
  return (
    <header
      data-testid="top-bar"
      data-po-region="header"
      data-po-window-drag
      className="flex min-h-16 shrink-0 items-center justify-between gap-2 border-b border-po-border-soft py-2 pr-3 pl-[max(0.75rem,var(--po-window-inset-left,0px))] sm:gap-3 sm:pr-6 sm:pl-[max(1.5rem,var(--po-window-inset-left,0px))]"
    >
      <div data-testid="session-switcher" className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
        {onShowSessions ? (
          <Button
            variant="ghost"
            size="icon-md"
            data-testid="mobile-sessions-open"
            title={
              sessionsOpen
                ? t('webDashboard.common.hideSessions', 'Hide sessions')
                : t('webDashboard.common.showSessions', 'Show sessions')
            }
            aria-label={`${
              sessionsOpen
                ? t('webDashboard.common.hideSessions', 'Hide sessions')
                : t('webDashboard.common.showSessions', 'Show sessions')
            }${
              sessionsBadge > 0
                ? t('webDashboard.topBar.waitingSuffix', ', {count} waiting on you', { count: sessionsBadge })
                : ''
            }${running > 0 ? t('webDashboard.topBar.runningSuffix', ', {count} running', { count: running }) : ''}`}
            aria-expanded={sessionsOpen}
            onClick={onShowSessions}
            className={`relative shrink-0 rounded-lg bg-po-panel/60 text-po-text hover:bg-po-panel hover:text-po-hi ${navigationToggle === 'mobile' ? 'md:hidden' : ''}`}
          >
            <SidebarIcon aria-hidden className="size-4" />
            {sessionsBadge > 0 ? (
              <span
                aria-hidden
                data-testid="sessions-waiting-badge"
                className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-po-magenta px-1 text-xs leading-none font-semibold text-po-rail"
              >
                {sessionsBadge > 9 ? '9+' : sessionsBadge}
              </span>
            ) : null}
            {running > 0 ? (
              <span
                aria-hidden
                data-testid="sessions-running-count"
                className="absolute -right-0.5 -bottom-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-po-green px-1 text-xs leading-none font-semibold text-po-rail"
              >
                {running > 9 ? '9+' : running}
              </span>
            ) : null}
          </Button>
        ) : null}
        {/* With no session there is no name to show, so the bar does not report
            'Untitled' for something that was never started. */}
        {noSessions ? null : ownerCanInteract && renaming && ownerId !== null ? (
          <Input
            data-testid="session-title-input"
            value={draft}
            autoFocus
            aria-label={t('webDashboard.newSession.namePlaceholder', 'Session name')}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitRename();
              if (event.key === 'Escape') setRenaming(false);
            }}
            onBlur={commitRename}
            className="h-9 w-56 shrink-0 border-po-blue/60 px-1.5 text-lg font-semibold"
          />
        ) : ownerCanInteract ? (
          <Button
            variant="ghost"
            data-testid="session-title"
            title={ownerId === null ? undefined : t('webDashboard.topBar.rename', 'Rename this session')}
            disabled={ownerId === null}
            onClick={() => {
              setDraft(title);
              setRenaming(true);
            }}
            className="block h-9 min-w-0 shrink truncate px-1.5 text-lg leading-9 font-semibold text-po-hi sm:max-w-80 sm:shrink-0"
          >
            {title}
          </Button>
        ) : (
          <span
            data-testid="session-title"
            className="block h-9 min-w-0 shrink truncate px-1.5 text-lg leading-9 font-semibold text-po-hi sm:max-w-80 sm:shrink-0"
          >
            {title}
          </span>
        )}
        {ownerSummary !== undefined && isAssistantSummary(ownerSummary) ? (
          <span data-testid="session-identity" className="max-w-[40%] min-w-0 truncate text-sm text-po-dim">
            <span className="font-medium text-po-text">{assistantName(ownerSummary)}</span>
            {' · '}
            {assistantRole(ownerSummary)}
          </span>
        ) : null}
        {ownerId !== null ? (
          // Tabs never shrink; past the width the badges leave them, the strip
          // scrolls sideways (scrollbar hidden) instead of running under them.
          // On a phone only the shown tab stays; the rest are in the tabs menu.
          <nav
            aria-label={t('webDashboard.topBar.views', 'Conversation views')}
            className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] max-sm:shrink-0 max-sm:[&>*:not([data-active=true])]:hidden [&::-webkit-scrollbar]:hidden [&>*]:min-h-8 [&>*]:rounded-md [&>*]:px-3"
          >
            <NavTab asChild active={view === 'conversation'}>
              <Link
                to="/session/$sessionId"
                params={{ sessionId: ownerId }}
                data-testid="tab-conversation"
                className="shrink-0 gap-1.5"
              >
                <MessageIcon aria-hidden className="size-4" />
                {t('webDashboard.conversationAside.conversation', 'Conversation')}
              </Link>
            </NavTab>
            {webTabs(ownerId).map((tab) => (
              <PluginTab key={tab.id} tab={tab} sessionId={ownerId} active={view === tab.id} />
            ))}
            {transientTabs.map((tab) => (
              <TransientTabChip key={tab.id} tab={tab} sessionId={ownerId} active={view === tab.id} />
            ))}
          </nav>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {ownerId !== null ? <MobileTabsMenu sessionId={ownerId} view={view} transientTabs={transientTabs} /> : null}
        {chartTarget !== undefined || (ownerId !== null && ownerCanInteract) ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-md"
                className="min-h-11 min-w-11"
                aria-label={t('webDashboard.topBar.sessionContext', 'Session context')}
              >
                <KebabIcon aria-hidden className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuLabel>
                {workspaceLabel
                  ? t('webDashboard.topBar.hostAndWorkspace', '{host} · Workspace: {workspace}', {
                      host: hostLabel ?? t('webDashboard.topBar.thisHost', 'This host'),
                      workspace: workspaceLabel,
                    })
                  : (hostLabel ?? t('webDashboard.topBar.thisHost', 'This host'))}
              </DropdownMenuLabel>
              {chartTarget === undefined ? null : (
                <DropdownMenuItem asChild className="min-h-11">
                  <OrganizationChartLink search={chartTarget} data-testid="top-bar-org-chart">
                    {t('webDashboard.orgChart.showDecisionControls', 'Organization chart & decision controls')}
                  </OrganizationChartLink>
                </DropdownMenuItem>
              )}
              {profileOrgLink === undefined ? null : (
                <DropdownMenuItem asChild className="min-h-11">
                  {profileOrgLink}
                </DropdownMenuItem>
              )}
              {ownerId !== null && ownerCanInteract ? (
                <DropdownMenuItem
                  data-testid="top-bar-session-groups"
                  className="min-h-11 gap-2"
                  onSelect={() => openSessionGroups(ownerId)}
                >
                  <UsersIcon aria-hidden className="size-4" />
                  {t('webDashboard.topBar.groups', 'Groups')}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {onShowActivity ? (
          <Button
            variant="ghost"
            size="icon-md"
            data-testid="mobile-activity-open"
            data-active={backgroundWorkActive}
            title={
              activityWaiting > 0
                ? t('webDashboard.topBar.activityWaiting', 'Something in Activity would like your eye')
                : backgroundWorkActive
                  ? t('webDashboard.topBar.activityRunning', 'Background work is running')
                  : t('webDashboard.topBar.showActivity', 'Show activity')
            }
            aria-label={`${t('webDashboard.topBar.showActivity', 'Show activity')}${
              activityWaiting > 0
                ? t('webDashboard.topBar.waitingSuffix', ', {count} waiting on you', { count: activityWaiting })
                : ''
            }`}
            onClick={onShowActivity}
            className={`relative shrink-0 ${activityToggle === 'mobile' ? 'lg:hidden' : ''} ${backgroundWorkActive ? 'text-po-yellow' : 'text-po-dim'}`}
          >
            <ActivityIcon className="size-4" />
            {activityWaiting > 0 ? (
              <span
                aria-hidden
                data-testid="activity-waiting-badge"
                className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-po-magenta px-1 text-xs leading-none font-semibold text-po-rail"
              >
                {activityWaiting > 9 ? '9+' : activityWaiting}
              </span>
            ) : null}
          </Button>
        ) : null}
      </div>
    </header>
  );
}
