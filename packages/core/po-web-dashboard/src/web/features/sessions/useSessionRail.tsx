import { t, useT, type WebTemplateRail, type WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import { ChevronRightIcon, DropdownMenuItem, GridIcon, PuzzleIcon, UsersIcon } from '@agimon-ai/po-web-components';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AccountButton } from '../../components/AccountButton';
import { useAccountRelay } from '../../components/accountRelay';
import { OrganizationChartLink } from '../../components/OrganizationChartLink';
import { PluginSurface } from '../../components/PluginSurface';
import { RailItem } from '../../components/RailItem';
import { Region } from '../../components/Region';
import { dashboardLogger } from '../../lib/dashboardLogger';
import { dashboardRouteFrom, PLUGINS_PAGE_ID, PLUGINS_ROUTE, TEAM_PAGE_ID, TEAM_ROUTE } from '../../lib/dashboardRoute';
import { defaultHostId, splitHostId } from '../../lib/hostIdentity';
import {
  deleteSessionGroup,
  discoverWorkspaces,
  fetchHostSessionSnapshot,
  listDirectory,
  listWorkspaces,
  removeWorkspace,
  renameSessionGroup,
  searchDirectories,
  setSessionGroups,
  setSessionRole,
  stopSession,
} from '../../lib/hubApi';
import { HOST_SLOTS, slotFills } from '../../lib/pluginRegistry';
import { pluginSlotFills } from '../../lib/pluginSlotProps';
import {
  buildPinnedRailSessions,
  buildRailWorkspaces,
  coordinatorHostTargets,
  isSessionPinnable,
  railShortcutOrder,
  reuseRailWorkspaces,
  sessionSetupActionFor,
} from '../../lib/sessionRailModel';
import {
  ACCOUNT_SETTINGS_SECTION,
  DEFAULT_REPOSITORY_SETTINGS_SECTION,
  DEFAULT_SETTINGS_SECTION,
} from '../../lib/settingsSections';
import { type AccountState, accountStore, signOutAccount } from '../../stores/accountStore';
import { useAssistantOffSessions } from '../../stores/collaborationStore';
import { chartAddress } from '../../stores/coordinationStore';
import { closeNewSession, newSessionStore, openGeneralSession, openNewSession } from '../../stores/newSessionStore';
import { paletteStore } from '../../stores/paletteStore';
import {
  addDashboardCoordinator,
  openResumeDialog,
  openMoveSessionDialog,
  openSessionGroups,
  openSessionSharing,
  railRestartStore,
  restartDashboardSession,
} from '../../stores/railDialogStore';
import {
  clearSessionPinError,
  pinnedIdsForScope,
  pinScopeKeyForAccount,
  pruneDeletedSessionPin,
  sessionPinsStore,
  setSessionPin,
} from '../../stores/sessionPinsStore';
import {
  applySessionRemoved,
  applySessionsSnapshot,
  railParentIds,
  railViaWorkflowStepIds,
  sessionsStore,
  useRailEntries,
} from '../../stores/sessionsStore';
import { renameSession, sessionPortraits, sessionStoreFor, setAgentLock } from '../../stores/sessionStore';
import { teamStore } from '../../stores/teamStore';
import { useRailAttention } from '../../stores/useActivityAttention';
import { useSavedRailEntries } from '../../stores/useSavedRailEntries';
import { useSessionAvatars } from '../../stores/useSessionAvatars';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';
import {
  admitDashboardWorkspace,
  admitDeclaredDashboardWorkspaces,
  resetWorkspaceAdmission,
  workspaceAdmissionStore,
} from '../../stores/workspaceAdmissionStore';
import {
  applyWorkspaceRemoved,
  applyWorkspacesSnapshot,
  selectWorkspace,
  workspacesStore,
  workspaceHostLabelsStore,
} from '../../stores/workspacesStore';

/** Refreshes and reconciles strictly validated workspace and session summaries for one host. */
export async function refreshHostSessionSummaries(hostId?: string): Promise<{ ok: true } | { error: string }> {
  const snapshot = await fetchHostSessionSnapshot(hostId);
  if ('error' in snapshot) return snapshot;
  applyWorkspacesSnapshot({ workspaces: snapshot.workspaces }, hostId);
  applySessionsSnapshot({ sessions: snapshot.sessions }, hostId);
  return { ok: true };
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

/** A key pressed inside an overlay belongs to that overlay, never to the rail. */
function insideOverlay(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest('dialog, [role="dialog"], [role="menu"], [role="alertdialog"]') !== null
  );
}

/** Po Cloud's web app always has a team; Po Desktop has one only while it is signed in to Po Cloud. */
function hasTeam(client: unknown, account: AccountState): boolean {
  return client !== undefined && (!account.bridge || account.status.signedIn);
}

/**
 * The session rail as data and actions for the active template.
 *
 * Owns what must keep working whichever template renders (or hides) the rail:
 * the status clock, workspace hydration, the Ctrl+T and 1-9 shortcuts, and the
 * actions that reach the hub and the router.
 */
export function useSessionRail({
  onDismiss,
  accountBrand,
}: {
  onDismiss?: () => void;
  accountBrand?: 'compact' | 'full';
}): WebTemplateRail & { accountBrand?: React.ReactNode } {
  const relay = useAccountRelay();
  // Rerenders on a language change; the rail's actions are memoised once, so every label reads `t` when drawn.
  useT();
  const navigate = useNavigate();
  const scrollTop = useRef(0);
  const scrollRef = useCallback((element: HTMLElement | null) => {
    if (element === null) return;
    element.scrollTop = scrollTop.current;
    return () => {
      scrollTop.current = element.scrollTop;
    };
  }, []);
  const order = useStore(sessionsStore, (state) => state.order);
  const entries = useRailEntries();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const workspaceOrder = useStore(workspacesStore, (state) => state.order);
  const hostLabels = useStore(workspaceHostLabelsStore);
  const workspacesById = useStore(workspacesStore, (state) => state.byId);
  const selectedWorkspaceId = useStore(workspacesStore, (state) => state.selectedId);
  const visibleWorkspaceId = useRouterState({
    select: (state) => {
      const route = dashboardRouteFrom(state);
      return route.kind === 'workspace' ? route.workspaceId : undefined;
    },
  });
  const shortcutWorkspaceId = visibleWorkspaceId ?? selectedWorkspaceId;
  const workspacesHydrated = useStore(workspacesStore, (state) => state.hydrated);
  const hasDialog = useStore(sessionStoreFor(activeId), (state) => state.dialog !== null);
  const activeOperation = useStore(sessionStoreFor(activeId), (state) =>
    state.lifecycle === null ? state.streaming : state.lifecycle.operation !== null,
  );
  const creating = useStore(newSessionStore, (state) => state);
  const restarts = useStore(railRestartStore);
  const portraits = useStore(sessionPortraits);
  const avatarUrls = useSessionAvatars(order, entries);
  const assistantOff = useAssistantOffSessions();
  const attentionCounts = useRailAttention(order);
  const account = useStore(accountStore, (state) => state);
  const pinScopeKey = pinScopeKeyForAccount(account);
  const pinState = useStore(sessionPinsStore, (state) => state);
  const pinnedIds = useMemo(() => pinnedIdsForScope(pinState, pinScopeKey), [pinState, pinScopeKey]);
  const byId = useSavedRailEntries(order, entries, activeId, shortcutWorkspaceId ?? null, pinnedIds, pinScopeKey);
  useEffect(() => {
    clearSessionPinError();
  }, [pinScopeKey]);
  useEffect(() => {
    if (workspacesHydrated) return;
    let stale = false;
    void listWorkspaces().then((result) => {
      if (!stale && 'workspaces' in result) applyWorkspacesSnapshot(result);
    });
    return () => {
      stale = true;
    };
  }, [workspacesHydrated]);

  useEffect(() => {
    const workspaceId = activeId === null ? undefined : byId[activeId]?.summary.workspaceId;
    if (workspaceId !== undefined && workspacesById[workspaceId] !== undefined) selectWorkspace(workspaceId);
  }, [activeId, byId, workspacesById]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (isEditable(event.target) || insideOverlay(event.target) || paletteStore.state.open || hasDialog) return;
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === 't') {
        if (visibleWorkspaceId !== undefined && !workspacesById[visibleWorkspaceId]) return;
        event.preventDefault();
        onDismiss?.();
        if (shortcutWorkspaceId !== null && workspacesById[shortcutWorkspaceId]?.kind === 'session')
          openGeneralSession(splitHostId(shortcutWorkspaceId)?.hostId);
        else openNewSession(shortcutWorkspaceId);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const ordinal = Number.parseInt(event.key, 10);
      if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 9) return;
      const target = railShortcutOrder(order, byId, pinnedIds)[ordinal - 1];
      if (target === undefined) return;
      event.preventDefault();
      onDismiss?.();
      void navigate({ to: '/session/$sessionId', params: { sessionId: target } });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [order, byId, pinnedIds, hasDialog, navigate, onDismiss, visibleWorkspaceId, shortcutWorkspaceId, workspacesById]);

  // Read once per change; each card's LiveDuration ages its own clock, so the rail keeps no ticking state.
  // Unchanged sessions keep the object the last commit rendered, so only the card that moved renders again.
  const committedWorkspaces = useRef<readonly WebTemplateRailWorkspace[]>([]);
  const workspaces = useMemo(
    () =>
      reuseRailWorkspaces(
        committedWorkspaces.current,
        buildRailWorkspaces({
          order,
          byId,
          activeId,
          activeOperation,
          workspaceOrder,
          workspacesById,
          nested: railParentIds(byId, order),
          viaWorkflowStep: railViaWorkflowStepIds(byId, order),
          now: Date.now(),
          restarts,
          avatarUrls,
          portraits,
          assistantOff,
          attentionCounts,
          pinnedIds,
        }),
      ),
    [
      order,
      byId,
      activeId,
      activeOperation,
      workspaceOrder,
      workspacesById,
      restarts,
      avatarUrls,
      portraits,
      pinnedIds,
      assistantOff,
      attentionCounts,
    ],
  );
  const pinnedSessions = useMemo(
    () => buildPinnedRailSessions(workspaces, pinnedIds, hostLabels),
    [workspaces, pinnedIds, hostLabels],
  );
  useEffect(() => {
    committedWorkspaces.current = workspaces;
  }, [workspaces]);

  // The actions read these when called, so one object serves every render and never defeats a card's memo.
  const latest = useRef({ navigate, onDismiss, selectedWorkspaceId });
  useEffect(() => {
    latest.current = { navigate, onDismiss, selectedWorkspaceId };
  });
  const actions = useMemo<WebTemplateRail['actions']>(
    () => ({
      openSession(sessionId) {
        latest.current.onDismiss?.();
        void latest.current.navigate({ to: '/session/$sessionId', params: { sessionId } });
      },
      renameSession(sessionId, name) {
        const trimmed = name.trim();
        if (trimmed !== '' && trimmed !== sessionsStore.state.byId[sessionId]?.summary.name)
          renameSession(trimmed, sessionId);
      },
      async setSessionGroups(sessionId, groups) {
        const result = await setSessionGroups(sessionId, groups);
        return 'error' in result ? { error: result.error } : undefined;
      },
      async renameGroup(from, to, hostId) {
        return renameSessionGroup(from, to, hostId);
      },
      addCoordinator: addDashboardCoordinator,
      // The reopened session's upsert carries its new provenance, so the card updates without a reload.
      async setSessionRole(sessionId, coordinator, expectedCoordinatorSessionIds, assistant) {
        const result = await setSessionRole(sessionId, coordinator, expectedCoordinatorSessionIds, assistant);
        return 'error' in result ? { error: result.error } : undefined;
      },
      async setSessionPinned(sessionId, pinned) {
        return setSessionPin(pinScopeKeyForAccount(accountStore.state), sessionId, pinned);
      },
      async deleteGroup(name, hostId) {
        return deleteSessionGroup(name, hostId);
      },
      async refreshHostSessions(hostId) {
        const result = await refreshHostSessionSummaries(hostId);
        return 'error' in result ? { error: result.error } : undefined;
      },
      openMoveSession: openMoveSessionDialog,
      openSessionSharing,
      restartSession(sessionId) {
        void restartDashboardSession(sessionId);
      },
      async removeSession(sessionId) {
        const result = await stopSession(sessionId);
        if ('error' in result) return { error: result.error };
        applySessionRemoved({ sessionId });
        pruneDeletedSessionPin(pinScopeKeyForAccount(accountStore.state), sessionId);
        return undefined;
      },
      resumeSession(sessionId) {
        openResumeDialog({ sessionId });
      },
      createSession(workspaceId) {
        selectWorkspace(workspaceId);
        latest.current.onDismiss?.();
        if (workspacesStore.state.byId[workspaceId]?.kind === 'session')
          openGeneralSession(splitHostId(workspaceId)?.hostId);
        else openNewSession(workspaceId);
      },
      createGeneralSession() {
        latest.current.onDismiss?.();
        openGeneralSession();
      },
      resumeInWorkspace(workspaceId) {
        openResumeDialog({ workspaceId });
      },
      openWorkspaceSettings(workspaceId) {
        selectWorkspace(workspaceId);
        latest.current.onDismiss?.();
        void latest.current.navigate({
          to: '/settings/$section',
          params: { section: DEFAULT_REPOSITORY_SETTINGS_SECTION },
          search: { workspace: workspaceId },
        });
      },
      async deleteWorkspace(workspaceId) {
        const result = await removeWorkspace(workspaceId);
        if ('error' in result) return { error: result.error };
        applyWorkspaceRemoved({ workspaceId });
        return undefined;
      },
      openAddWorkspace() {
        latest.current.onDismiss?.();
        openNewSession(null);
      },
      closeAddWorkspace() {
        if (workspaceAdmissionStore.state.pending) return;
        resetWorkspaceAdmission();
        closeNewSession();
      },
      async addWorkspace(input) {
        const result = await admitDashboardWorkspace(input);
        if (result === undefined) closeNewSession();
        return result;
      },
      discoverWorkspaces,
      async addDeclaredWorkspaces(input) {
        const outcome = await admitDeclaredDashboardWorkspaces(input);
        if (
          outcome.results.length > 0 &&
          outcome.results.every((entry) => entry.workspaceId !== undefined && !entry.error)
        ) {
          resetWorkspaceAdmission();
          closeNewSession();
        }
        return outcome;
      },
      searchDirectories,
      listDirectory,
      async removePendingSetup(sessionId, setupId) {
        const summary = sessionsStore.state.byId[sessionId]?.summary;
        if (summary?.workspaceId === undefined)
          return { error: t('webDashboard.rail.noWorkspace', 'This session belongs to no workspace.') };
        const setup = summary.pendingSetups?.find((entry) => entry.id === setupId);
        // The package that reserved the setup owns its removal route; the host owns the transport.
        const action =
          setup === undefined
            ? undefined
            : sessionSetupActionFor(
                slotFills(HOST_SLOTS.sessionSetupActions).map((fill) => fill.data),
                setup,
              );
        if (action?.remove === undefined)
          return { error: t('webDashboard.rail.noSetupRemover', 'No installed package can remove this setup.') };
        return action.remove({ workspaceId: summary.workspaceId, sessionId, setupId }, (input, init) =>
          browserTransport.fetch(input, init),
        );
      },
      openWorkspace(workspaceId) {
        latest.current.onDismiss?.();
        void latest.current.navigate({ to: '/workspace/$workspaceId', params: { workspaceId } });
      },
      openHome() {
        latest.current.onDismiss?.();
        void latest.current.navigate({ to: '/' });
      },
      openSettings() {
        latest.current.onDismiss?.();
        void latest.current.navigate({
          to: '/settings/$section',
          params: { section: DEFAULT_SETTINGS_SECTION },
          search: { workspace: latest.current.selectedWorkspaceId ?? undefined },
        });
      },
      renderSessionMenuItems: (sessionId) => {
        const summary = sessionsStore.state.byId[sessionId]?.summary;
        const nested = railParentIds(sessionsStore.state.byId, sessionsStore.state.order).has(sessionId);
        const pinEligible = summary !== undefined && isSessionPinnable(summary, nested);
        const activePinScope = pinScopeKeyForAccount(accountStore.state);
        const isPinned = pinEligible && pinnedIdsForScope(sessionPinsStore.state, activePinScope).includes(sessionId);
        const workspaceId = summary?.workspaceId;
        const isAssistant = summary?.bot !== undefined;
        const isCoordinator = summary?.sessionProvenance === 'coordinator';
        return (
          <>
            {pinEligible && activePinScope !== null ? (
              <DropdownMenuItem
                data-testid={`session-pin-${sessionId}`}
                onSelect={() => {
                  void setSessionPin(activePinScope, sessionId, !isPinned);
                }}
              >
                {isPinned
                  ? t('webDashboard.rail.unpinSession', 'Unpin session')
                  : t('webDashboard.rail.pinSession', 'Pin session')}
              </DropdownMenuItem>
            ) : null}
            {workspaceId && (isAssistant || isCoordinator) ? (
              <DropdownMenuItem asChild className="min-h-11">
                <OrganizationChartLink
                  data-testid={`session-org-chart-${sessionId}`}
                  search={{ ...chartAddress(workspaceId, sessionId), view: 'canvas' }}
                >
                  {t('webDashboard.orgChart.showDecisionControls', 'Organization chart & decision controls')}
                </OrganizationChartLink>
              </DropdownMenuItem>
            ) : null}
            {/* Sharing is for teammates, so it is offered only where there is a team to share with. */}
            {hasTeam(teamStore.state.client, accountStore.state) ? (
              <DropdownMenuItem
                data-testid={`session-sharing-${sessionId}`}
                onSelect={() => openSessionSharing(sessionId)}
              >
                {t('webDashboard.rail.share', 'Share session…')}
              </DropdownMenuItem>
            ) : null}
            {sessionsStore.state.byId[sessionId]?.canInteract === true ? (
              <DropdownMenuItem
                data-testid={`session-groups-${sessionId}`}
                onSelect={() => openSessionGroups(sessionId)}
              >
                {t('webDashboard.rail.groups', 'Groups')}
              </DropdownMenuItem>
            ) : null}
            {sessionsStore.state.byId[sessionId]?.canInteract === true ? (
              <PluginSurface slot={HOST_SLOTS.sessionMenu} sessionId={sessionId} />
            ) : null}
            {/* ponytail: a session whose channel this page does not hold reads unlocked, so Lock may show for an already locked one; locking again is harmless. */}
            {sessionsStore.state.byId[sessionId]?.canInteract === true &&
            sessionsStore.state.byId[sessionId]?.summary.dormant !== true &&
            sessionStoreFor(sessionId).state.agentLocked !== true ? (
              <DropdownMenuItem
                data-testid={`session-agent-lock-${sessionId}`}
                onSelect={() => setAgentLock(true, sessionId)}
              >
                {t('webDashboard.rail.lockAgent', 'Lock agent')}
              </DropdownMenuItem>
            ) : null}
          </>
        );
      },
    }),
    [],
  );

  // A boolean selector, so the rail renders again only when Home is entered or left.
  const homeActive = useRouterState({ select: (state) => dashboardRouteFrom(state).kind === 'home' });
  const pluginsActive = useRouterState({ select: (state) => dashboardRouteFrom(state).pageId === PLUGINS_PAGE_ID });
  const teamActive = useRouterState({ select: (state) => dashboardRouteFrom(state).pageId === TEAM_PAGE_ID });
  const openPlugins = useCallback(() => {
    latest.current.onDismiss?.();
    void latest.current.navigate({
      to: PLUGINS_ROUTE,
      search: { workspace: latest.current.selectedWorkspaceId ?? undefined },
    });
  }, []);
  const openTeam = useCallback(() => {
    latest.current.onDismiss?.();
    void latest.current.navigate({ to: TEAM_ROUTE });
  }, []);
  const addingWorkspace =
    creating.open &&
    creating.kind !== 'general' &&
    (creating.workspaceId === null || workspacesById[creating.workspaceId] === undefined);
  const accountEmail = account.status.signedIn ? account.status.email : undefined;
  const teamShown = hasTeam(
    useStore(teamStore, (state) => state.client),
    account,
  );
  const branded = accountBrand && relay && relay.email === accountEmail;
  const accountButton =
    account.bridge && account.openAccount && account.checked ? (
      <Region slot={HOST_SLOTS.accountRegion} sessionId={null}>
        <div className="px-3 pt-1 group-data-[rail=desktop]/rail:p-0 group-data-[rail=elegant]/rail:p-0">
          <AccountButton
            compact={!!branded && accountBrand === 'compact'}
            {...(accountEmail === undefined
              ? {}
              : {
                  account: {
                    name: accountEmail.split('@')[0] ?? accountEmail,
                    email: accountEmail,
                    ...(account.reachability === undefined ? {} : { cloud: account.reachability }),
                  },
                })}
            onSignIn={account.openAccount}
            onOpenSettings={() =>
              void navigate({ to: '/settings/$section', params: { section: ACCOUNT_SETTINGS_SECTION } })
            }
            onSignOut={() =>
              void signOutAccount().catch((error: unknown) => dashboardLogger.warn('Sign out failed.', { error }))
            }
          />
        </div>
      </Region>
    ) : null;
  return {
    workspaces,
    pinnedSessions,
    ...(pinState.error === undefined ? {} : { pinError: pinState.error }),
    coordinatorHosts: coordinatorHostTargets(workspaces, defaultHostId(), hostLabels),
    scrollRef,
    ...(branded ? { accountBrand: accountButton } : {}),
    pluginContent: (
      <>
        <RailItem
          active={pluginsActive}
          onOpen={openPlugins}
          icon={PuzzleIcon}
          label={t('webDashboard.plugins.title', 'Plugins')}
          testId="plugins-open"
        />
        {teamShown ? (
          <RailItem
            active={teamActive}
            onOpen={openTeam}
            icon={UsersIcon}
            label={t('webDashboard.team.title', 'Team')}
            testId="team-open"
          />
        ) : null}
        <RailApps />
        {!branded && accountButton}
      </>
    ),
    homeActive,
    ...(addingWorkspace ? { addWorkspace: { suggestedPaths: [] } } : {}),
    actions,
  };
}

/** Keep plugin rows as siblings so each template retains its own alignment. */
function RailApps() {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  useWebPluginRegistry();
  if (!pluginSlotFills(HOST_SLOTS.rail, null).length) return null;
  return (
    <>
      <RailItem
        active={false}
        expanded={expanded}
        onOpen={() => setExpanded((open) => !open)}
        icon={GridIcon}
        label={t('webDashboard.rail.apps', 'Apps')}
        testId="apps-toggle"
        trailing={
          <ChevronRightIcon aria-hidden className={`ml-auto size-4 text-po-dim ${expanded ? 'rotate-90' : ''}`} />
        }
      />
      {expanded ? <PluginSurface slot={HOST_SLOTS.rail} sessionId={null} /> : null}
    </>
  );
}
