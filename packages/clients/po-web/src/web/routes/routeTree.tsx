import {
  bindAccount,
  useHostRailSummaries,
  canonicalSettingsSection,
  pluginsSearch,
  dashboardStateFor,
  reviveSession,
  sessionsStore,
  setActiveSession,
  workspacesStore,
  webTabs,
  transientTabsStore,
  findTransientTab,
  useDashboardRoute,
  holdSessionChannels,
  useWebPluginRegistry,
  webPluginCompositionStore,
  webPluginMountState,
  focusWorkspaceWebPlugins,
} from '@agimon-ai/po-web-dashboard';
import { OrganizationChartPage } from '@agimon-ai/po-web-dashboard/views';
import { browserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';
import { createRootRoute, createRoute, redirect, useNavigate, useRouterState } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { CLOUD_PAGE_ROUTE } from '../../types/cloud';
import { CloudPageRoute, createCloudController } from '../components/CloudPage';
import { QuickChatPage } from '../components/QuickChatPage';
import { TemplateHost } from '../components/TemplateHost';
import { getShellCloud, getShellPlatform } from '../lib/shellContext';

/** The desktop menu bar's compact chat; it picks its own session, so the dashboard's session routing stays out. */
const QUICK_CHAT_ROUTE = '/quick';
function workspaceSearch(search: Record<string, unknown>): { workspace?: string } {
  return typeof search.workspace === 'string' && search.workspace !== '' ? { workspace: search.workspace } : {};
}

const railRequest = (host?: string) => (host ? browserTransportForHost(host) : browserTransport).fetch;

/** Canonical navigation is durable. Templates own everything below the one app boundary. */
function DashboardRoot() {
  useHostRailSummaries(railRequest);
  const route = useDashboardRoute();
  const { sessionId, tabId } = route;
  const navigate = useNavigate();
  // The Po Cloud page exists only inside Po Desktop, whose preload offers the sign-in bridge.
  // Use the committed match like useDashboardRoute. During navigation the new location can
  // precede its params, making the old Cloud page look like a session with no selection.
  const cloudPage = useRouterState({ select: (state) => state.matches.at(-1)?.fullPath === CLOUD_PAGE_ROUTE });
  const orgChart = useRouterState({ select: (state) => state.location.pathname === '/org-chart' });
  const quickChat = useRouterState({ select: (state) => state.location.pathname === QUICK_CHAT_ROUTE });
  const cloudBridge = getShellCloud();
  // One Po Cloud controller per Desktop window, above the route switch: leaving `/cloud` keeps its wait and code, and
  // it is the only reader of the account, which it pushes to the store Settings and the rail read.
  const desktopCloud = getShellPlatform() === 'desktop' && !quickChat ? cloudBridge : undefined;
  const cloud = useMemo(
    () => (desktopCloud === undefined ? undefined : createCloudController(desktopCloud, { pushAccount: true })),
    [desktopCloud],
  );
  useEffect(() => {
    if (cloud === undefined) return undefined;
    const unbind = bindAccount(desktopCloud, () => void navigate({ to: CLOUD_PAGE_ROUTE }), { pushed: true });
    const disconnect = cloud.connect(() => void navigate({ to: CLOUD_PAGE_ROUTE, replace: true }));
    return () => {
      disconnect();
      unbind();
    };
  }, [cloud, desktopCloud, navigate]);
  useWebPluginRegistry();
  // Read routing facts, not the session's streaming conversation state.
  const sessionWorkspaceId = useStore(sessionsStore, (state) =>
    sessionId === undefined ? undefined : state.byId[sessionId]?.summary.workspaceId,
  );
  const sessionName = useStore(sessionsStore, (state) =>
    sessionId === undefined ? undefined : state.byId[sessionId]?.summary.name,
  );
  const templateId = useStore(webPluginCompositionStore, (state) => state.template?.id);
  const workspaceFallback = useStore(
    dashboardStateFor<boolean | undefined>('navigation/workspaceFallback', undefined),
    (state) => state,
  );
  const lastKnown = useRef<{ id: string; name?: string; workspaceId?: string; templateId?: string } | undefined>(
    undefined,
  );
  const [notice, setNotice] = useState<{ name?: string; workspaceId?: string; templateId?: string }>();
  const hydrated = useStore(sessionsStore, (state) => state.hydrated);
  const order = useStore(sessionsStore, (state) => state.order);
  // `order` lists the rail's rows; a session the rail leaves out, such as a workflow step's, can still be opened.
  const knownSession = useStore(sessionsStore, (state) => sessionId !== undefined && sessionId in state.byId);
  const knownJoined = useStore(sessionsStore, (state) => tabId !== undefined && `${sessionId}/${tabId}` in state.byId);
  const workspaceId =
    route.kind === 'session' ? sessionWorkspaceId : route.kind === 'home' || orgChart ? undefined : route.workspaceId;
  const targetWorkspace = useStore(workspacesStore, (state) =>
    workspaceId === undefined ? undefined : state.byId[workspaceId],
  );
  // The server picks the app; the route only scopes session contributions and their styles.
  // Stable identity, so TemplateHost does not re-focus plugin styles on every render.
  const mount = useMemo(
    () =>
      workspaceId === undefined
        ? { scope: 'host' as const }
        : sessionId === undefined
          ? { scope: 'workspace' as const, workspaceId }
          : { scope: 'session' as const, workspaceId, sessionId },
    [workspaceId, sessionId],
  );
  const readiness = useStore(webPluginCompositionStore, (state) => webPluginMountState(mount, state).phase);
  const transient = useStore(transientTabsStore, (state) => findTransientTab(state, sessionId, tabId));
  const selectedTab =
    (tabId === undefined ? undefined : webTabs(sessionId ?? null).find((tab) => tab.id === tabId)) ?? transient;
  const focusedSessionId = selectedTab?.targetSessionId ?? sessionId ?? null;
  const knownTab = tabId === undefined || tabId === 'mcp' || selectedTab !== undefined;
  // Settings and plugin pages leave the focused session as it was, so Back returns to it.
  const offSession = route.kind !== 'session' || cloudPage || quickChat || orgChart;

  // Keep the last qualified parent above the template: deleting the last session unmounts its app.
  useLayoutEffect(() => {
    if (!offSession && sessionId && knownSession) {
      lastKnown.current = { id: sessionId, name: sessionName, workspaceId: sessionWorkspaceId, templateId };
    } else if (offSession || lastKnown.current?.id !== sessionId || lastKnown.current?.templateId !== templateId) {
      lastKnown.current = undefined;
    }
  }, [offSession, sessionId, knownSession, sessionName, sessionWorkspaceId, templateId]);
  const showingNotice =
    notice &&
    workspaceFallback &&
    notice.templateId === templateId &&
    (notice.workspaceId
      ? route.kind === 'workspace' && route.workspaceId === notice.workspaceId
      : route.kind === 'home');
  if (notice && !showingNotice && (offSession || knownSession)) setNotice(undefined);
  useLayoutEffect(() => {
    if (!offSession) setActiveSession(focusedSessionId, sessionId ?? null);
  }, [offSession, sessionId, focusedSessionId]);

  // One wake per conversation visit. A later Stop, idle release or reconnect is not a new visit.
  const visit = offSession || tabId !== undefined ? undefined : sessionId;
  const wakeState = useStore(sessionsStore, (state) => {
    const row = visit && state.byId[visit];
    if (!row || !row.summary.workspaceId || row.attach === 'offline' || row.attach === 'refused') return;
    if (!row.summary.dormant || row.summary.parentSessionId) return 'skip';
    return row.canInteract ? 'wake' : undefined;
  });
  const visited = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (visited.current === visit) return;
    visited.current = undefined;
    if (!visit || !wakeState) return;
    visited.current = visit;
    if (wakeState === 'wake') void reviveSession(visit, { silent: true });
  }, [visit, wakeState]);

  useEffect(() => {
    if (
      (route.kind !== 'workspace' && route.kind !== 'page') ||
      workspaceId === undefined ||
      targetWorkspace === undefined ||
      targetWorkspace.available === false
    )
      return;
    // Composition delivery records errors on its mount; workspace screens render that state.
    void focusWorkspaceWebPlugins(workspaceId).catch(() => undefined);
  }, [route.kind, workspaceId, targetWorkspace]);
  useEffect(() => {
    if (offSession || sessionId === undefined || focusedSessionId === sessionId) return undefined;
    return holdSessionChannels(sessionId);
  }, [offSession, sessionId, focusedSessionId]);
  useEffect(() => {
    if (offSession || !hydrated) return;
    if (sessionId !== undefined && knownSession) {
      if (readiness === 'ready' && !knownTab)
        void navigate({ to: '/session/$sessionId', params: { sessionId }, replace: true });
      return;
    }
    // A cloud session id is `<host>/<id>`. Its link carries the slash as %2F, which the static assets layer
    // redirects to a real slash, so the URL arrives here as session `<host>` and tab `<id>`.
    const joined = tabId === undefined ? undefined : `${sessionId}/${tabId}`;
    if (joined !== undefined && knownJoined) {
      void navigate({ to: '/session/$sessionId', params: { sessionId: joined }, replace: true });
      return;
    }
    if (workspaceFallback === undefined) return;
    if (workspaceFallback) {
      const previous = lastKnown.current;
      const parent = previous?.workspaceId;
      const destination = order.length > 0 && parent && workspacesStore.state.byId[parent] ? parent : undefined;
      setNotice({ name: previous?.name, workspaceId: destination, templateId });
      if (destination)
        void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: destination }, replace: true });
      else void navigate({ to: '/', replace: true });
      return;
    }
    // Templates may restrict fallback to their open sessions; an empty list sends the person Home.
    const preferred = dashboardStateFor<readonly string[] | undefined>('navigation/sessionFallback', undefined).state;
    const next = (preferred ?? order).find((id) => id in sessionsStore.state.byId);
    if (next !== undefined) void navigate({ to: '/session/$sessionId', params: { sessionId: next }, replace: true });
    else if (sessionId !== undefined) void navigate({ to: '/', replace: true });
  }, [
    offSession,
    hydrated,
    order,
    knownSession,
    knownJoined,
    sessionId,
    tabId,
    knownTab,
    readiness,
    navigate,
    templateId,
    workspaceFallback,
  ]);
  useEffect(() => {
    if (cloudPage && cloudBridge === undefined) void navigate({ to: '/', replace: true });
  }, [cloudPage, cloudBridge, navigate]);
  if (cloudPage && cloudBridge !== undefined) return <CloudPageRoute bridge={cloudBridge} controller={cloud} />;
  if (quickChat) return <QuickChatPage />;
  return <TemplateHost missingSessionNotice={showingNotice ? notice : undefined} mount={mount} orgChart={orgChart} />;
}

const rootRoute = createRootRoute({ component: DashboardRoot });
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search: Record<string, unknown>): { tab?: string } =>
    typeof search.tab === 'string' && search.tab !== '' ? { tab: search.tab } : {},
});
const sessionRoute = createRoute({ getParentRoute: () => rootRoute, path: '/session/$sessionId' });
const sessionTabRoute = createRoute({ getParentRoute: () => rootRoute, path: '/session/$sessionId/$tabId' });
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  validateSearch: workspaceSearch,
});
const settingsSectionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings/$section',
  beforeLoad: ({ params, search, location }) => {
    const section = canonicalSettingsSection(params.section);
    if (section !== params.section)
      throw redirect({ to: '/settings/$section', params: { section }, search, hash: location.hash, replace: true });
  },
  validateSearch: (search: Record<string, unknown>): { workspace?: string; environmentId?: string } => ({
    ...workspaceSearch(search),
    ...(search.environmentId === undefined
      ? {}
      : { environmentId: typeof search.environmentId === 'string' ? search.environmentId : '' }),
  }),
});
function chartSearch(search: Record<string, unknown>) {
  return {
    ...workspaceSearch(search),
    ...(typeof search.host === 'string' && search.host ? { host: search.host } : {}),
    ...(typeof search.session === 'string' && search.session ? { session: search.session } : {}),
    ...(typeof search.review === 'string' && search.review ? { review: search.review } : {}),
    ...(search.view === 'canvas' || search.view === 'list' ? { view: search.view as 'canvas' | 'list' } : {}),
    ...(Array.isArray(search.expanded)
      ? { expanded: search.expanded.filter((value): value is string => typeof value === 'string') }
      : {}),
  };
}
const pageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/page/$pageId',
  validateSearch: (search: Record<string, unknown>) => ({
    ...workspaceSearch(search),
    ...(typeof search.item === 'string' && search.item !== '' ? { item: search.item } : {}),
    ...(search.chart && typeof search.chart === 'object' && !Array.isArray(search.chart)
      ? { chart: chartSearch(search.chart as Record<string, unknown>) }
      : {}),
    ...(typeof search.tab === 'string' && search.tab !== '' ? { tab: search.tab } : {}),
  }),
});
const pluginsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/plugins',
  validateSearch: pluginsSearch,
});
const pluginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/plugins/$pluginId',
  validateSearch: pluginsSearch,
});
const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: '/workspace/$workspaceId' });
const cloudRoute = createRoute({ getParentRoute: () => rootRoute, path: CLOUD_PAGE_ROUTE });
const orgChartRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/org-chart',
  component: OrganizationChartPage,
  validateSearch: chartSearch,
});
const quickChatRoute = createRoute({ getParentRoute: () => rootRoute, path: QUICK_CHAT_ROUTE });
// Po Cloud's Team pages; templates draw them as a host page, so they need no component here.
const teamRoute = createRoute({ getParentRoute: () => rootRoute, path: '/organization' });
const teamMembersRoute = createRoute({ getParentRoute: () => rootRoute, path: '/organization/members' });
const teamInvitationsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/organization/invitations' });

export const routeTree = rootRoute.addChildren([
  indexRoute,
  sessionRoute,
  sessionTabRoute,
  settingsRoute,
  settingsSectionRoute,
  pageRoute,
  pluginsRoute,
  pluginRoute,
  workspaceRoute,
  cloudRoute,
  quickChatRoute,
  orgChartRoute,
  teamRoute,
  teamMembersRoute,
  teamInvitationsRoute,
]);
