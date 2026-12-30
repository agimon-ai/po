import { t } from '@agimon-ai/po-core/web';
import { useT, type WebTemplateContribution } from '@agimon-ai/po-core/web';
import { ActivityPanelContext } from '@agimon-ai/po-web-components';
import {
  ActivityIcon,
  EmptyState,
  FolderIcon,
  MessageIcon,
  Popover,
  PopoverContent,
  PopoverTrigger,
  PuzzleIcon,
} from '@agimon-ai/po-web-components';
import {
  useActivityAttention,
  closeTransientTab,
  DashboardRendererProvider,
  dashboardStateFor,
  dockTabFor,
  findTransientTab,
  HOST_SLOTS,
  openSessionGroups,
  sessionsStore,
  settingsReturnLink,
  useSettingsReturn,
  setDockTab,
  transientTabsStore,
  uiStore,
  PLUGINS_PAGE_ID,
  TEAM_PAGE_ID,
  useDashboardRoute,
  useDashboardState,
  useDockFaceBadges,
  useDockFaces,
  usePluginSlotProps,
  useWebPluginRegistry,
  watchDashboardTranscript,
  type DashboardRenderers,
  type DashboardRoute,
} from '@agimon-ai/po-web-dashboard';
import {
  CommandPalette,
  Composer,
  ContextPanel,
  DialogOverlay,
  DockConversation,
  HomePage,
  PluginPage,
  PluginsPage,
  TeamPage,
  PluginSurface,
  RefusedCard,
  SessionActivity,
  SessionRailDialogs,
  SessionTranscriptView,
  ThreadView,
  ChildConversation,
  useHomeAttentionCount,
  useSessionRail,
  WorkspacePage,
} from '@agimon-ai/po-web-dashboard/views';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import type { ComponentProps } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';

import {
  addWidget,
  closeWindow,
  coveredWindows,
  drawnLayout,
  EMPTY_LAYOUT,
  findWindow,
  focusWindow,
  frontWindow,
  LAYOUT_STORAGE_KEY,
  minimizeAll,
  minimizeWindow,
  restoreWindows,
  openWindow,
  parseLayout,
  placeWindow,
  raiseSession,
  rectOf,
  removeWidget,
  resetPlace,
  serializeLayout,
  sessionWindowId,
  stackRoot,
  stacksOf,
  swapStack,
  tabWindowId,
  toggleMaximize,
  toggleWidgetExpanded,
  type DesktopLayout,
  type DesktopWindow as LayoutWindow,
  type Rect,
} from '../_lib/windowLayout';
import { DesktopAddWorkspaceDialog } from './DesktopAddWorkspaceDialog';
import { DesktopBar, type BarStack } from './DesktopBar';
import { DesktopMenu, DesktopSessionDialogs, openSessionRenameDialog, sessionRunning } from './DesktopMenu';
import { DesktopRail, type RailFace } from './DesktopRail';
import {
  WindowContext,
  DesktopQuietTurn,
  FocusedSession,
  TabWindowBody,
  WatchingSession,
} from './DesktopSessionWindow';
import { DesktopSettings } from './DesktopSettings';
import { DesktopWidgets } from './DesktopWidgets';
import { DesktopWindow, GLASS, place } from './DesktopWindow';

const presentation = {
  renderTurn: DesktopQuietTurn,
  showThinking: false,
  scrollerClassName: 'px-[max(1rem,calc((100%-var(--po-col-width))/2))]',
};
export const renderers: DashboardRenderers = {
  childConversation: (ownerSessionId, spec) => (
    <WindowContext.Consumer>
      {(surface) => (
        <ChildConversation
          {...presentation}
          ownerSessionId={ownerSessionId}
          spec={
            spec.identity.name.trim()
              ? spec
              : {
                  ...spec,
                  identity: { ...spec.identity, name: t('templateDesktop.child.conversation', 'Child conversation') },
                }
          }
          watch={watchDashboardTranscript}
          variant="quiet"
          {...surface}
        />
      )}
    </WindowContext.Consumer>
  ),
  thread: (id, threadId, options) => (
    <ThreadView
      sessionId={id}
      threadId={threadId}
      options={options}
      {...(!options?.compact && options?.limit === undefined ? presentation : {})}
    />
  ),
  activity: (id, open) => <SessionActivity sessionId={id} onOpenConversation={open} />,
  transcript: (id, options) => (
    <SessionTranscriptView
      sessionId={id}
      options={options}
      {...(!options?.compact && options?.limit === undefined ? presentation : {})}
      watch={watchDashboardTranscript}
    />
  ),
};

/** Below this width every window fills the screen and Activity floats over them. */
const NARROW = 768;

/** Storage is optional: a browser that refuses it starts from a clean desktop. */
function readSavedLayout(): DesktopLayout {
  try {
    return parseLayout(window.localStorage.getItem(LAYOUT_STORAGE_KEY));
  } catch {
    return EMPTY_LAYOUT;
  }
}

/** Watches an element's size; zero until it mounts. */
function useSize(): [(element: HTMLElement | null) => void, { width: number; height: number }] {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const ref = useCallback((element: HTMLElement | null) => {
    if (element === null) return;
    const read = (): void => setSize({ width: element.clientWidth, height: element.clientHeight });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

/**
 * The plain wallpaper: one surface step below the windows, so they lift in light and dark alike. It
 * steps aside while the host draws a chosen backdrop behind the template.
 */
function Wallpaper() {
  return <div aria-hidden className="pointer-events-none absolute inset-0 bg-po-deep [[data-po-backdrop]_&]:hidden" />;
}

/** The window the route asks for: its session, Settings, or a workspace or plugin page. */
function routeWindowFor(
  kind: DashboardRoute['kind'],
  sessionId: string | undefined,
  workspaceId: string | undefined,
): LayoutWindow | undefined {
  if (kind === 'session' && sessionId !== undefined)
    return { id: sessionWindowId(sessionId), kind: 'session', sessionId };
  if (kind === 'settings') return { id: 'settings', kind: 'settings' };
  if (kind === 'page' || (kind === 'workspace' && workspaceId !== undefined)) return { id: 'page', kind: 'page' };
  return undefined;
}

function sentenceCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The Desktop template: Po as a calm desktop. Sessions open in floating windows at default slots,
 * the Po button opens sessions and options, and Activity is a column of chosen widgets. Only the
 * focused session (the route's) is interactive; every other session window reads along.
 */
export function DesktopDashboard({
  isSignedInWorkerOrigin = false,
  accountSettings,
  homeHosts,
  hostManagement,
}: ComponentProps<WebTemplateContribution['app']> = {}) {
  const t = useT();
  useWebPluginRegistry();
  const route = useDashboardRoute();
  const navigate = useNavigate();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const settingsReturn = useSettingsReturn(activeId);
  const hydrated = useStore(sessionsStore, (state) => state.hydrated);
  const sessionIdList = useStore(sessionsStore, (state) => Object.keys(state.byId).join('\n'));
  const transient = useStore(transientTabsStore);
  const [menuOpen, setMenuOpen] = useState(false);
  // The windows Home set aside, or null while Home is not showing. Page state only: a reload keeps
  // the minimized windows minimized and starts with Home's button unpressed.
  const [homeHidden, setHomeHidden] = useState<readonly string[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [narrowActivity, setNarrowActivity] = useState(false);
  const [snap, setSnap] = useState<Rect | null>(null);
  // While a window moves or resizes, the ones it covered may show, so none stays frozen.
  const [gesture, setGesture] = useState(false);
  const [stored, setStored] = useDashboardState<DesktopLayout>('desktop/layout', readSavedLayout);
  const rail = useSessionRail({ accountBrand: 'full', onDismiss: () => setMenuOpen(false) });
  const homeAttentionCount = useHomeAttentionCount(homeHosts);
  const [rootRef, rootSize] = useSize();
  const [surfaceRef, surface] = useSize();
  const narrow = rootSize.width > 0 && rootSize.width < NARROW;

  const routeWindow = routeWindowFor(route.kind, route.sessionId, route.workspaceId);

  const sessionsById = useStore(sessionsStore, (state) => state.byId);
  const sessionIds = useMemo(() => new Set(sessionIdList.split('\n').filter(Boolean)), [sessionIdList]);
  // Each workflow step session and its workflow session, so a step's window stacks on the workflow's.
  const stepLinks = useStore(sessionsStore, (state) =>
    Object.values(state.byId)
      .flatMap(({ summary }) =>
        summary.sessionProvenance === 'workflow' && summary.parentSessionId !== undefined
          ? [`${summary.id} ${summary.parentSessionId}`]
          : [],
      )
      .join('\n'),
  );
  const stepParents = useMemo(
    () =>
      new Map(
        stepLinks
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split(' ') as [string, string]),
      ),
    [stepLinks],
  );
  const layout = drawnLayout(
    stored,
    routeWindow,
    hydrated
      ? {
          sessionIds,
          tabOpen: (sessionId, tabId) => findTransientTab(transient, sessionId, tabId) !== undefined,
          stepParent: (sessionId) => stepParents.get(sessionId),
        }
      : undefined,
  );

  useEffect(() => {
    if (layout !== stored) setStored(layout);
  }, [layout, stored, setStored]);

  const sessionFallback = dashboardStateFor<readonly string[] | undefined>('navigation/sessionFallback', undefined);
  // Publish before the host's missing-session effect runs. An empty list means Home, not the first rail row.
  useLayoutEffect(() => {
    const windows = stored.z
      .slice()
      .reverse()
      .map((id) => findWindow(stored, id))
      .filter((win): win is LayoutWindow => win?.kind === 'session');
    sessionFallback.setState(() =>
      windows
        .sort((a, b) => Number(a.minimized === true) - Number(b.minimized === true))
        .map((win) => win.sessionId as string),
    );
    return () => sessionFallback.setState(() => undefined);
  }, [stored, sessionFallback]);
  useEffect(() => {
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, serializeLayout(stored));
    } catch {
      // Storage is optional: the layout stays for this page.
      return;
    }
  }, [stored]);

  // A route change brings its window forward; a routed tab that has its own window comes up too.
  const { kind, sessionId: routeSessionId, tabId: routeTabId, pageId, workspaceId: routeWorkspaceId } = route;
  useEffect(() => {
    const target = routeWindowFor(kind, routeSessionId, routeWorkspaceId);
    if (target === undefined) return;
    setStored((previous) => {
      const next = raiseSession(openWindow(previous, target), target.id);
      const tabWindow =
        routeSessionId !== undefined && routeTabId !== undefined ? tabWindowId(routeSessionId, routeTabId) : undefined;
      return tabWindow !== undefined && findWindow(next, tabWindow) !== undefined ? focusWindow(next, tabWindow) : next;
    });
  }, [kind, routeSessionId, routeTabId, pageId, routeWorkspaceId, setStored]);

  const update = (change: (current: DesktopLayout) => DesktopLayout): void => setStored(change);
  // Stable, so the focused conversation (memoised) skips renders driven by other sessions.
  const openTabWindow = useCallback(
    (sessionId: string, tabId: string): void => {
      setStored((current) => openWindow(current, { id: tabWindowId(sessionId, tabId), kind: 'tab', sessionId, tabId }));
      void navigate({ to: '/session/$sessionId', params: { sessionId } });
    },
    [navigate, setStored],
  );

  // Stable for the same reason: the focused window's cue shows the rail on its Conversation face.
  const askPo = useCallback((): void => {
    setDockTab(activeId, 'conversation');
    setStored((current) => (current.activityHidden ? { ...current, activityHidden: false } : current));
  }, [activeId, setStored]);

  const focus = (win: LayoutWindow): void => {
    update((current) => focusWindow(current, win.id));
    if ((win.kind === 'session' || win.kind === 'tab') && win.sessionId !== undefined && win.sessionId !== activeId) {
      rail.actions.openSession(win.sessionId);
    }
  };

  const leaveRoute = (): void => {
    if (activeId !== null && route.kind !== 'session') {
      void navigate({ to: '/session/$sessionId', params: { sessionId: activeId } });
    } else rail.actions.openHome();
  };

  const close = (win: LayoutWindow): void => {
    if (win.kind === 'settings') {
      void navigate(settingsReturnLink(settingsReturn));
      return;
    }
    if (win.kind === 'page') {
      leaveRoute();
      return;
    }
    if (win.kind === 'tab' && win.sessionId !== undefined && win.tabId !== undefined) {
      closeTransientTab(win.sessionId, win.tabId);
    }
    // The route's session would come straight back while the route still names it, so closing it
    // goes Home first and drops the window once the route has left.
    if (win.kind === 'session' && win.sessionId === route.sessionId) {
      void navigate({ to: '/' }).then(() => update((current) => closeWindow(current, win.id)));
      return;
    }
    update((current) => closeWindow(current, win.id));
  };

  const stacks = stacksOf(layout);
  const covered = gesture ? new Set<string>() : coveredWindows(layout, surface.width, narrow);
  const front = frontWindow(layout);
  const frontRoot = front === undefined ? undefined : stackRoot(front);

  const titleOf = (win: LayoutWindow): { title: string; subtitle?: string } => {
    if (win.kind === 'settings') return { title: t('templateDesktop.dashboard.settings', 'Settings') };
    if (win.kind === 'page') {
      const workspace = rail.workspaces.find((entry) => entry.id === route.workspaceId);
      return {
        title:
          route.pageId !== undefined
            ? sentenceCase(route.pageId)
            : (workspace?.name ?? t('templateDesktop.dashboard.workspace', 'Workspace')),
      };
    }
    const workspace = rail.workspaces.find((entry) => entry.sessions.some((session) => session.id === win.sessionId));
    const railSession = workspace?.sessions.find((session) => session.id === win.sessionId);
    // A finished workflow step leaves the rail but keeps its window, so its name comes from the store.
    const name =
      railSession?.name || (win.sessionId === undefined ? '' : sessionsStore.state.byId[win.sessionId]?.summary.name);
    if (win.kind === 'tab') {
      const tab = findTransientTab(transient, win.sessionId, win.tabId);
      return { title: tab?.label ?? t('templateDesktop.dashboard.tab', 'Tab'), subtitle: name || undefined };
    }
    const where = [workspace?.kind === 'session' ? undefined : workspace?.name, railSession?.git?.branch]
      .filter(Boolean)
      .join(' · ');
    return {
      title: name || t('templateDesktop.dashboard.untitled', 'Untitled'),
      subtitle: win.sessionId === activeId ? where || undefined : t('templateDesktop.dashboard.readOnly', 'read only'),
    };
  };

  const bodyOf = (win: LayoutWindow, isFront: boolean, surfaceVisible: boolean): ReactNode => {
    if (win.kind === 'settings')
      return (
        <DesktopSettings
          homeHosts={homeHosts}
          isSignedInWorkerOrigin={isSignedInWorkerOrigin}
          hostManagement={hostManagement}
          accountSettings={accountSettings}
        />
      );
    if (win.kind === 'page') {
      return route.pageId !== undefined ? (
        <PluginPage
          pageId={route.pageId}
          sessionId={null}
          workspaceId={route.workspaceId}
          onShowSessions={() => setMenuOpen(true)}
        >
          {route.pageId === PLUGINS_PAGE_ID ? (
            <PluginsPage workspaceId={route.workspaceId} pluginId={route.pluginId} />
          ) : null}
          {route.pageId === TEAM_PAGE_ID ? <TeamPage /> : null}
        </PluginPage>
      ) : route.workspaceId !== undefined ? (
        <WorkspacePage workspaceId={route.workspaceId} onShowSessions={() => setMenuOpen(true)} />
      ) : null;
    }
    if (win.sessionId === undefined) return null;
    if (win.kind === 'tab') {
      return win.tabId === undefined ? null : (
        <TabWindowBody sessionId={win.sessionId} tabId={win.tabId} focused={isFront} surfaceVisible={surfaceVisible} />
      );
    }
    if (win.sessionId !== activeId) {
      // A minimized window is only hidden; its live transcript would keep rendering every streamed token.
      // ponytail: covered (but not minimized) windows still render; skip those too if scrolling stays slow.
      return win.minimized === true ? null : <WatchingSession sessionId={win.sessionId} />;
    }
    const sessionId = win.sessionId;
    const windowedTabs = layout.windows
      .filter((entry) => entry.kind === 'tab' && entry.sessionId === sessionId)
      .map((entry) => entry.tabId as string)
      .join('\n');
    return (
      <FocusedSession
        focused={isFront}
        sessionId={sessionId}
        tabId={route.sessionId === sessionId ? route.tabId : undefined}
        windowedTabs={windowedTabs}
        onOpenInWindow={openTabWindow}
        narrow={narrow}
        conversationShown={conversationShown}
        onAskPo={askPo}
        surfaceVisible={surfaceVisible}
      />
    );
  };

  const railSessionOf = (sessionId: string | undefined) =>
    sessionId === undefined
      ? undefined
      : rail.workspaces.flatMap((entry) => entry.sessions).find((session) => session.id === sessionId);
  const barStacks: BarStack[] = stacks.map((stack) => {
    const top = stack.members[stack.members.length - 1] as LayoutWindow;
    // A stack is named for its root's session: a workflow's, when its steps' windows sit on it.
    const named = findWindow(layout, stack.root) ?? top;
    const base = { root: stack.root, kind: top.kind, size: stack.members.length, focused: stack.root === frontRoot };
    const minimized = top.minimized === true;
    const swap =
      stack.members.length > 1
        ? t('templateDesktop.dashboard.stacked', '{count} windows stacked, click again to swap', {
            count: stack.members.length,
          })
        : undefined;
    const workspace = rail.workspaces.find((entry) => entry.sessions.some((session) => session.id === named.sessionId));
    const railSession = workspace?.sessions.find((session) => session.id === named.sessionId);
    if (railSession === undefined) {
      return { ...base, minimized, label: titleOf(top).title, details: [swap].filter((line) => line !== undefined) };
    }
    // Every session in the stack counts once toward its ring and waiting count.
    const members = [...new Set(stack.members.map((member) => member.sessionId))].flatMap((id) => {
      const session = railSessionOf(id);
      return session === undefined ? [] : [session];
    });
    const where = [
      workspace?.kind === 'session' ? undefined : workspace?.name,
      railSession.git
        ? railSession.git.dirty
          ? t('templateDesktop.dashboard.branchChanged', '{branch}, changed', { branch: railSession.git.branch })
          : railSession.git.branch
        : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    const waiting = members.reduce((total, session) => total + (session.waitingCount ?? 0), 0);
    const details = [
      top.id === named.id
        ? undefined
        : t('templateDesktop.dashboard.showing', 'Showing {title}', { title: titleOf(top).title }),
      where || undefined,
      waiting > 0 ? t('templateDesktop.bar.waitingForYou', '{count} waiting for you', { count: waiting }) : undefined,
      top.sessionId === activeId
        ? undefined
        : t('templateDesktop.dashboard.readOnlyFocus', 'Read only, click to focus and reply'),
      minimized ? t('templateDesktop.dashboard.minimized', 'Minimized') : undefined,
      swap,
    ];
    return {
      ...base,
      minimized,
      label: railSession.name || t('templateDesktop.dashboard.untitled', 'Untitled'),
      profile: railSession.profile,
      ...(railSession.assistant === true ? { assistant: true } : {}),
      ...(railSession.coordinator === true ? { coordinator: true } : {}),
      ...(railSession.dormant === true ? { dormant: true } : {}),
      running: members.some(sessionRunning),
      waiting,
      status: railSession.status,
      clock: railSession.clock,
      details: details.filter((line) => line !== undefined),
    };
  });

  const onStack = (root: string): void => {
    const stack = stacks.find((entry) => entry.root === root);
    if (stack === undefined) return;
    const top = stack.members[stack.members.length - 1] as LayoutWindow;
    if (root !== frontRoot || top.minimized === true) {
      focus(top);
      return;
    }
    if (stack.members.length > 1) {
      const next = stack.members[stack.members.length - 2] as LayoutWindow;
      update((current) => swapStack(current, root));
      if (next.sessionId !== undefined && next.sessionId !== activeId) rail.actions.openSession(next.sessionId);
    } else update((current) => minimizeWindow(current, root));
  };

  const sessions = rail.workspaces.flatMap((workspace) => workspace.sessions);
  const countWaiting = (list: typeof sessions): number =>
    list.reduce((total, session) => total + (session.waitingCount ?? (session.awaitingInput ? 1 : 0)), 0);
  const waiting = countWaiting(sessions);
  // The Po button counts only sessions without a bar button, since a shown stack carries its own ring and count.
  const barSessionIds = new Set(stacks.flatMap((stack) => stack.members.map((member) => member.sessionId)));
  const offBar = sessions.filter((session) => !barSessionIds.has(session.id));
  const visible = layout.windows.filter((win) => win.minimized !== true);
  // First run keeps the desktop to the one card: no right column and no rail tabs until a workspace exists.
  const firstRun = rail.workspaces.length === 0 && visible.length === 0;
  const activityShown = !firstRun && (narrow ? narrowActivity : !layout.activityHidden);
  // The focused window's file canvas that gives its composer to the rail; one in its own window keeps it.
  const routeTab = routeSessionId === activeId ? findTransientTab(transient, routeSessionId, routeTabId) : undefined;
  const asideTab =
    routeTab !== undefined &&
    routeTab.presentation !== 'childConversation' &&
    routeTab.retainComposer === true &&
    routeTab.composerAside === true &&
    activeId !== null &&
    findWindow(layout, tabWindowId(activeId, routeTab.id)) === undefined
      ? routeTab
      : undefined;
  // The right rail's tabs, as Advanced's dock lists them: Activity, the session's plugin faces, Context.
  const slotProps = usePluginSlotProps(activeId);
  const declaredFaces = useDockFaces(activeId).filter(
    (entry) => entry.requiredMode === undefined || slotProps.activeModes?.includes(entry.requiredMode),
  );
  const badges = useDockFaceBadges(declaredFaces, activeId);
  const { waitingCount: activityWaiting } = useActivityAttention(activeId);
  const pluginFaces: RailFace[] = declaredFaces.map((entry) => ({
    id: entry.id,
    label: entry.label,
    icon: entry.icon ?? PuzzleIcon,
    badge: badges[entry.id] ?? 0,
  }));
  // The conversation sits right after the face whose canvas gave up the prompt, the pair one group;
  // without that face it keeps its place after Activity.
  const besideFace =
    asideTab !== undefined && !narrow ? pluginFaces.find((entry) => entry.id === asideTab.asideFace) : undefined;
  const groupLabel =
    asideTab === undefined
      ? undefined
      : t('templateDesktop.dashboard.workingOn', 'Working on {label}', { label: asideTab.label });
  const conversationFace: RailFace[] =
    asideTab !== undefined && !narrow
      ? [
          {
            id: 'conversation',
            label: t('templateDesktop.dashboard.conversationAbout', 'Conversation about {label}', {
              label: asideTab.label,
            }),
            icon: MessageIcon,
            badge: 0,
            ...(besideFace === undefined ? {} : { group: groupLabel }),
          },
        ]
      : [];
  const railFaces: RailFace[] = [
    {
      id: 'activity',
      label: t('templateDesktop.dashboard.activity', 'Activity'),
      icon: ActivityIcon,
      badge: activityWaiting,
    },
    ...(besideFace === undefined ? conversationFace : []),
    ...pluginFaces.flatMap((entry) =>
      entry === besideFace ? [{ ...entry, group: groupLabel }, ...conversationFace] : [entry],
    ),
    { id: 'context', label: t('templateDesktop.dashboard.context', 'Context'), icon: PuzzleIcon, badge: 0 },
  ];
  const savedFace = useStore(uiStore, (state) => dockTabFor(state, activeId));
  // A saved face that is not available now (its mode is off) shows Activity until it is.
  const face = railFaces.some((entry) => entry.id === savedFace) ? savedFace : 'activity';
  const shownRailFace = railFaces.find((entry) => entry.id === face);
  const contributedFace = declaredFaces.find((entry) => entry.id === face);
  const conversationShown = activityShown && face === 'conversation';
  // Home lives on the desktop itself: the button sets every window aside, and again brings back the
  // ones it set aside. Opening a window meanwhile makes the next press set them aside again.
  const homeShown = homeHidden !== null && visible.length === 0;
  const toggleHome = (): void => {
    if (homeShown) {
      update((current) => restoreWindows(current, homeHidden));
      setHomeHidden(null);
      return;
    }
    const { layout: aside, hidden } = minimizeAll(layout);
    update(() => aside);
    setHomeHidden(hidden);
  };

  return (
    <ActivityPanelContext.Provider
      value={{
        sessionId: activeId,
        open: activityShown && face === 'activity',
        setOpen: (open) => {
          if (open) setDockTab(activeId, 'activity');
          if (narrow) setNarrowActivity(open);
          else update((current) => ({ ...current, activityHidden: !open }));
        },
      }}
    >
      <DashboardRendererProvider value={renderers}>
        <div
          ref={rootRef}
          data-testid="desktop"
          className="relative isolate flex h-full min-w-0 flex-col overflow-hidden font-sans text-po-text"
        >
          <Wallpaper />
          {/* This template has no top bar: like a menu bar, the strip above the windows moves the desktop window. */}
          <div
            aria-hidden
            data-po-window-drag
            className="absolute inset-x-0 top-0 h-[var(--po-window-inset-top,0px)]"
          />
          <div className="relative flex min-h-0 flex-1">
            <main
              aria-label={t('templateDesktop.dashboard.desktop', 'Desktop')}
              className="relative isolate min-h-0 min-w-0 flex-1 p-1.5 pt-[max(0.375rem,var(--po-window-inset-top,0px))]"
            >
              <div ref={surfaceRef} data-desktop-surface className="relative h-full">
                {firstRun ? (
                  <EmptyState
                    size="page"
                    icon={<FolderIcon />}
                    title={t('templateDesktop.dashboard.emptyTitle', 'No workspaces yet')}
                    description={t(
                      'templateDesktop.dashboard.emptyDescription',
                      'Add a folder for Po to work in. Each session opens in its own window.',
                    )}
                    action={{
                      label: t('templateDesktop.dashboard.addWorkspace', 'Add workspace'),
                      onAction: () => rail.actions.openAddWorkspace(),
                    }}
                    className="absolute inset-0"
                  />
                ) : rail.workspaces.length === 0 ? null : (
                  // Home sits on the desktop itself, under every window, with no background or heading of its own.
                  <div data-testid="desktop-home-panel" className="absolute inset-0 flex overflow-hidden">
                    <HomePage hosts={homeHosts} bare onShowSessions={() => setMenuOpen(true)} />
                  </div>
                )}
                {snap !== null ? (
                  <div aria-hidden style={place(snap)} className="absolute z-[55] p-1.5">
                    <div className="h-full rounded-2xl bg-po-panel/40 ring-2 ring-po-green backdrop-blur-sm animate-po-fade" />
                  </div>
                ) : null}
                {layout.windows.map((win) => {
                  const stack = stacks.find((entry) => entry.root === stackRoot(win));
                  const members = stack?.members ?? [];
                  const isFront = front?.id === win.id;
                  const { title, subtitle } = titleOf(win);
                  const root = findWindow(layout, stackRoot(win)) ?? win;
                  const renameId = win.kind === 'session' ? win.sessionId : undefined;
                  const canEditGroups = renameId !== undefined && sessionsById[renameId]?.canInteract === true;
                  return (
                    <DesktopWindow
                      key={win.id}
                      testId={`desktop-window-${win.id}`}
                      title={title}
                      subtitle={subtitle}
                      rect={rectOf(layout, win.id, surface.width)}
                      layer={layout.z.indexOf(win.id)}
                      focused={isFront}
                      minimized={win.minimized === true}
                      maximized={root.maximized === true}
                      covered={covered.has(win.id)}
                      stacked={
                        members.length < 2 ? 'alone' : members[members.length - 1]?.id === win.id ? 'top' : 'under'
                      }
                      narrow={narrow}
                      desktop={surface}
                      headerRegion={win.kind === 'session' && win.sessionId === activeId ? 'header' : undefined}
                      onFocus={() => focus(win)}
                      onClose={() => close(win)}
                      onRename={renameId === undefined ? undefined : () => openSessionRenameDialog(renameId, title)}
                      onGroups={canEditGroups ? () => openSessionGroups(renameId) : undefined}
                      onMinimize={() => update((current) => minimizeWindow(current, win.id))}
                      onToggleMaximize={() => update((current) => toggleMaximize(current, win.id))}
                      onPlace={(rect) => update((current) => placeWindow(current, win.id, rect))}
                      onResetPlace={() => update((current) => resetPlace(current, win.id))}
                      onSnapPreview={setSnap}
                      onGesture={setGesture}
                    >
                      {bodyOf(win, isFront, win.minimized !== true && !covered.has(win.id))}
                    </DesktopWindow>
                  );
                })}
              </div>
            </main>
            {!activityShown ? null : face === 'activity' ? (
              <DesktopWidgets
                layout={layout}
                activeId={activeId}
                editing={editing}
                overlay={narrow}
                onEditingChange={setEditing}
                onRemove={(name, available) => update((current) => removeWidget(current, name, available))}
                onAdd={(name, available) => update((current) => addWidget(current, name, available))}
                onToggleExpanded={(name) => update((current) => toggleWidgetExpanded(current, name))}
              />
            ) : face === 'conversation' && asideTab !== undefined && shownRailFace !== undefined ? (
              <DesktopRail face={shownRailFace} ownsScroll overlay={narrow}>
                <DockConversation
                  label={asideTab.label}
                  renderTurn={DesktopQuietTurn}
                  composer={
                    <Composer
                      attentionFocused={front?.kind === 'session' && front.sessionId === activeId}
                      composerContext={asideTab.composerContext}
                      quiet
                    />
                  }
                />
              </DesktopRail>
            ) : shownRailFace !== undefined ? (
              <DesktopRail face={shownRailFace} ownsScroll={contributedFace?.ownsScroll === true} overlay={narrow}>
                {contributedFace !== undefined ? <contributedFace.panel {...slotProps} /> : <ContextPanel />}
              </DesktopRail>
            ) : null}
          </div>
          <Popover open={menuOpen} onOpenChange={setMenuOpen}>
            <DesktopBar
              accountBrand={rail.accountBrand}
              menuOpen={menuOpen}
              menuTrigger={(button) => <PopoverTrigger asChild>{button}</PopoverTrigger>}
              stacks={barStacks}
              waiting={waiting}
              menuWaiting={menuOpen ? 0 : countWaiting(offBar)}
              menuRunning={offBar.filter(sessionRunning).length}
              faces={firstRun ? [] : railFaces}
              face={face}
              railShown={activityShown}
              homeShown={homeShown}
              homeAttentionCount={homeAttentionCount}
              onHome={toggleHome}
              onStack={onStack}
              onFace={(id) => {
                if (activityShown && id === face) {
                  if (narrow) setNarrowActivity(false);
                  else update((current) => ({ ...current, activityHidden: true }));
                  return;
                }
                setDockTab(activeId, id);
                if (narrow) setNarrowActivity(true);
                else update((current) => (current.activityHidden ? { ...current, activityHidden: false } : current));
              }}
            />
            <PopoverContent
              side="top"
              align="start"
              sideOffset={10}
              // no-untranslated-jsx: ignore - Po is the product brand name
              aria-label="Po"
              className={`flex max-h-[min(40rem,calc(100vh-6rem))] w-[min(28rem,calc(100vw-1.5rem))] flex-col rounded-3xl border-0 shadow-2xl ${GLASS}`}
            >
              <DesktopMenu
                rail={{ ...rail, homeAttentionCount }}
                onHome={toggleHome}
                onClose={() => setMenuOpen(false)}
              />
            </PopoverContent>
          </Popover>
        </div>
        {rail.addWorkspace ? (
          <DesktopAddWorkspaceDialog suggestedPaths={rail.addWorkspace.suggestedPaths} actions={rail.actions} />
        ) : null}
        <SessionRailDialogs />
        <DesktopSessionDialogs actions={rail.actions} />
        <DialogOverlay />
        <RefusedCard />
        <CommandPalette />
        <PluginSurface slot={HOST_SLOTS.overlay} sessionId={activeId} />
      </DashboardRendererProvider>
    </ActivityPanelContext.Provider>
  );
}
