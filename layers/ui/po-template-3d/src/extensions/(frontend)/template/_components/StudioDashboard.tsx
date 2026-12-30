import { PO_REGIONS, useT, type WebTemplateContribution } from '@agimon-ai/po-core/web';
import {
  Button,
  ArrowLeftIcon,
  CloseIcon,
  HomeIcon,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-web-components';
import {
  dashboardStateFor,
  defaultHostId,
  newSessionStore,
  setDockOpen,
  splitHostId,
  uiStore,
  DashboardRendererProvider,
  type DashboardRenderers,
  HOST_SLOTS,
  PLUGINS_PAGE_ID,
  TEAM_PAGE_ID,
  railShortcutOrder,
  sessionDisplayName,
  sessionsStore,
  useDashboardRoute,
  useWebPluginRegistry,
  watchDashboardTranscript,
  workspaceName,
  workspacesStore,
} from '@agimon-ai/po-web-dashboard';
import {
  ActivityDock,
  TransferNotice,
  useHomeAttentionCount,
  ChildConversation,
  CommandPalette,
  DialogOverlay,
  HomePage,
  PluginPage,
  PluginsPage,
  PluginSurface,
  RefusedCard,
  SessionActivity,
  SessionRailDialogs,
  SessionTranscriptView,
  TeamPage,
  ThreadView,
  useSessionRail,
} from '@agimon-ai/po-web-dashboard/views';
import { Link, useBlocker, useLocation, useNavigate } from '@tanstack/react-router';
import { shallow, useSelector, useStore } from '@tanstack/react-store';
import { type ComponentProps, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { storageKey } from '../_domain/visuals';
import type { VoiceMode } from '../_scene/StudioDock';
import { StudioStage } from '../_scene/StudioStage';
import { StudioVisualsProvider } from '../_visuals/StudioVisuals';
import { FocusedDeskPanel } from './FocusedDeskPanel';
import { StudioSettings } from './StudioSettings';

const renderers: DashboardRenderers = {
  childConversation: (ownerSessionId, spec) => (
    <ChildConversation ownerSessionId={ownerSessionId} spec={spec} watch={watchDashboardTranscript} />
  ),
  thread: (id, threadId, options) => <ThreadView sessionId={id} threadId={threadId} options={options} />,
  activity: (id, open) => <SessionActivity sessionId={id} onOpenConversation={open} />,
  transcript: (id, options) => (
    <SessionTranscriptView sessionId={id} options={options} watch={watchDashboardTranscript} />
  ),
};

type Props = ComponentProps<WebTemplateContribution['app']>;
const unresolved = { status: 'unresolved', authGeneration: '' } as const;

export function StudioDashboard(props: Props = {}) {
  const owner = props.ownerSignal ?? unresolved;
  return (
    <Dashboard
      key={JSON.stringify([
        owner.status,
        owner.status === 'verified-account' ? owner.ownerKey : null,
        owner.authGeneration,
      ])}
      {...props}
    />
  );
}
function Dashboard(props: Props) {
  const t = useT();
  useWebPluginRegistry();
  const route = useDashboardRoute();
  const navigate = useNavigate();
  const [showRail, setShowRail] = useState(false);
  const dismiss = useCallback(() => setShowRail(false), []);
  const rail = useSessionRail({ onDismiss: dismiss });
  const homeAttentionCount = useHomeAttentionCount(props.homeHosts);
  const tools = useStore(uiStore, (state) => state.dockOpen && state.dockChosen);
  const { byId, order, activeId, hydrated, transferringToId } = useSelector(
    sessionsStore,
    ({ byId, order, activeId, hydrated, transferringToId }) => ({ byId, order, activeId, hydrated, transferringToId }),
    { compare: shallow },
  );
  const workspaces = useSelector(
    workspacesStore,
    ({ byId, order, selectedId, hydrated }) => ({ byId, order, selectedId, hydrated }),
    { compare: shallow },
  );
  const overlay = route.kind === 'settings' || route.kind === 'page';
  const [roster, setRoster] = useState<'home' | 'dock' | null>(null);
  const [last, setLast] = useState<{ workspaceId: string | null; sessionId: string | null; tabId?: string } | null>(
    null,
  );
  const selectedId = overlay ? (last?.sessionId ?? null) : route.kind === 'session' ? (route.sessionId ?? null) : null;
  const creating = useStore(newSessionStore);
  const [voiceCreation, setVoiceCreation] = useState<{ dialog: typeof creating; mode: VoiceMode }>();
  const [voiceTarget, setVoiceTarget] = useState<{ id: string; mode: VoiceMode; arrived: boolean }>();
  // Only the exact creation dialog or selected roster row may request confirmation.
  if (voiceCreation && (voiceCreation.dialog !== creating || selectedId || overlay)) setVoiceCreation(undefined);
  if (voiceTarget) {
    if (
      overlay ||
      transferringToId ||
      props.missingSessionNotice ||
      (selectedId !== voiceTarget.id && (selectedId || voiceTarget.arrived))
    )
      setVoiceTarget(undefined);
    else if (selectedId === voiceTarget.id && !voiceTarget.arrived) setVoiceTarget({ ...voiceTarget, arrived: true });
  }
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const screen = window.visualViewport;
    const root = viewport.current;
    if (!screen || !root) return;
    const resize = () => {
      const keyboard = screen.scale === 1 && screen.height < window.innerHeight - 2;
      root.style.maxHeight = keyboard ? screen.height + 'px' : '';
      root.style.top = keyboard ? screen.offsetTop + 'px' : '';
    };
    resize();
    screen.addEventListener('resize', resize);
    screen.addEventListener('scroll', resize);
    return () => {
      screen.removeEventListener('resize', resize);
      screen.removeEventListener('scroll', resize);
    };
  }, []);
  const globalTools = !activeId && !selectedId && tools && route.kind !== 'settings';
  const [homeOpen, setHomeOpen] = useState(false);
  useBlocker({
    enableBeforeUnload: false,
    disabled: !showRail && !globalTools && !homeOpen,
    shouldBlockFn: ({ action }) => {
      if (action === 'BACK') {
        if (showRail) dismiss();
        else if (homeOpen) setHomeOpen(false);
        else setDockOpen(false);
        return true;
      }
      dismiss();
      setHomeOpen(false);
      return false;
    },
  });
  const selected = selectedId ? byId[selectedId]?.summary : undefined;
  const atHome = route.kind === 'home';
  const generalHome = useLocation({ select: (location) => location.hash === 'outback-general' });
  const camps = workspaces.order.filter((id) => workspaces.byId[id] && workspaces.byId[id].kind !== 'session');
  const origin = last?.workspaceId ?? workspaces.selectedId ?? (camps.length === 1 ? camps[0] : null);
  const camp = !generalHome && origin && camps.includes(origin) ? origin : null;
  const parent = overlay
    ? last?.workspaceId
    : route.kind === 'session'
      ? selected
        ? selected.workspaceId
        : last?.workspaceId
      : atHome
        ? camp
        : route.workspaceId;
  const workspace = parent ? workspaces.byId[parent] : undefined;
  const workspaceId = workspace && workspace.kind !== 'session' ? workspace.id : null;
  const ready = hydrated && workspaces.hydrated && (!selectedId || !!selected);
  const unavailable = (route.kind === 'workspace' && !workspaceId) || (!!parent && !workspace);
  // Keep only identifiers across overlays. Resolve permissions and titles again on every render.
  if (
    !overlay &&
    ready &&
    !unavailable &&
    (!last || last.workspaceId !== workspaceId || last.sessionId !== selectedId || last.tabId !== route.tabId)
  ) {
    setLast({ workspaceId, sessionId: selectedId, tabId: route.tabId });
  }
  const name = workspace && workspaceId ? workspaceName(workspace) : t('template3d.general', 'General');
  const { sessions, general, world } = useMemo(() => {
    const all = Object.values(byId)
      .map(({ summary }) => summary)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const general = all.filter(
      (session) => !session.workspaceId || workspaces.byId[session.workspaceId]?.kind === 'session',
    );
    const world = all.map((session) => {
      const room = session.workspaceId ? workspaces.byId[session.workspaceId] : undefined;
      const camp = room && room.kind !== 'session' ? room : undefined;
      return {
        id: session.id,
        name: sessionDisplayName(session),
        summary: session,
        campId: camp?.id ?? null,
        campName: camp ? workspaceName(camp) : t('template3d.general', 'General'),
      };
    });
    return {
      sessions: workspaceId ? all.filter((session) => session.workspaceId === workspaceId) : general,
      general,
      world,
    };
  }, [byId, workspaces.byId, workspaceId, t]);
  const assistant = selected?.profile?.name?.trim() || 'Assistant';
  const duplicate =
    selected &&
    sessions.some(
      (item) =>
        item.id !== selected.id &&
        item.name === selected.name &&
        (item.profile?.name?.trim() || 'Assistant') === assistant,
    );
  const recipient = selected ? assistant + ' · ' + selected.name + (duplicate ? ' · ' + selected.id : '') : selectedId;
  function hostLabel(id: string) {
    const hostId = splitHostId(id)?.hostId ?? defaultHostId();
    return (
      props.hostInventory?.hosts.find((host) => host.id === hostId)?.name ??
      props.homeHosts?.find((host) => host.id === hostId)?.name ??
      rail.coordinatorHosts?.find((host) => host.hostId === hostId)?.label ??
      hostId
    );
  }
  const shortcuts = useMemo(
    () =>
      railShortcutOrder(
        order,
        byId,
        rail.pinnedSessions?.map(({ session }) => session.id),
      ),
    [order, byId, rail.pinnedSessions],
  );
  const onSelect = useCallback(
    (sessionId: string) => {
      dismiss();
      setRoster(null);
      setHomeOpen(false);
      void navigate({ to: '/session/$sessionId', params: { sessionId } });
    },
    [navigate, dismiss],
  );
  const home = useCallback(() => setHomeOpen(true), []);
  const pageKey = route.pageId ? (splitHostId(route.pageId)?.localId ?? route.pageId) : '';
  const windowTitle =
    pageKey === 'calendar'
      ? t('calendar.ui.calendar', 'Calendar')
      : pageKey === 'space'
        ? t('space.ui.space', 'Space')
        : pageKey === PLUGINS_PAGE_ID
          ? t('webDashboard.plugins.title', 'Plugins')
          : pageKey === TEAM_PAGE_ID
            ? t('webDashboard.team.title', 'Team')
            : pageKey;
  function back() {
    if (route.tabId && selectedId) onSelect(selectedId);
    else if (workspaceId) void navigate({ to: '/workspace/$workspaceId', params: { workspaceId } });
    else void navigate({ to: '/' });
  }

  // An empty fallback forbids opening a different session while the host recovers the parent.
  useLayoutEffect(() => {
    const fallback = dashboardStateFor<readonly string[] | undefined>('navigation/sessionFallback', undefined);
    fallback.setState(() => []);
    return () => {
      fallback.setState(() => undefined);
    };
  }, []);

  const closeTools = () => setDockOpen(false);
  const notice = props.missingSessionNotice;
  const showSettings = () => setShowRail(true);
  const ownerKey = storageKey(props.ownerSignal ?? unresolved);
  return (
    <DashboardRendererProvider value={renderers}>
      <StudioVisualsProvider
        owner={props.ownerSignal ?? unresolved}
        workspaceId={workspaceId}
        workspaceName={name}
        onSelect={onSelect}
      >
        <div
          ref={viewport}
          data-testid="cockpit"
          className="relative flex h-full min-w-0 flex-col overflow-hidden text-sm text-po-text pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11"
        >
          {transferringToId && (
            <TransferNotice>
              Transferring voice to {byId[transferringToId]?.summary.name ?? 'destination session'}…
            </TransferNotice>
          )}
          {notice ? (
            <output className="bg-po-panel p-3 pl-[max(0.75rem,var(--po-window-inset-left,0px))] text-po-hi">
              {notice.name
                ? t('template3d.removed', 'Session {name} was removed', { name: notice.name })
                : t('template3d.notFound', 'Session not found')}
            </output>
          ) : null}
          <div
            data-po-region={PO_REGIONS.content}
            className="relative flex min-h-0 flex-1 flex-col pt-[var(--po-window-inset-top,0px)]"
          >
            {/* The scene has no top bar, so the sky left of its own controls moves the desktop window. */}
            <div
              aria-hidden
              data-po-window-drag
              className="pointer-events-none absolute top-0 right-[calc(45%+10.5rem)] left-0 h-[var(--po-window-inset-top,0px)]"
            />
            {(!overlay || last) && !unavailable && (ready || last) && (
              <div className="absolute inset-0" inert={overlay}>
                <StudioStage
                  voiceMode={voiceTarget?.id === selectedId ? voiceTarget?.mode : undefined}
                  onVoiceTarget={(mode, id) => {
                    if (id) setVoiceTarget({ mode, id, arrived: false });
                    else if (newSessionStore.state.open) setVoiceCreation({ dialog: newSessionStore.state, mode });
                  }}
                  workspaceId={workspaceId}
                  workspaceName={name}
                  sessions={sessions}
                  world={world}
                  tabKey={ownerKey ? JSON.stringify(['outback-layout-v2', ownerKey, defaultHostId()]) : undefined}
                  general={general}
                  onMore={rail.actions.openSettings}
                  covered={route.kind === 'page'}
                  blocked={overlay || homeOpen || showRail}
                  rosterOpen={!!roster}
                  onRosterOpenChange={(open) => {
                    setRoster(open ? 'dock' : null);
                    if (!open && roster === 'home') setHomeOpen(true);
                  }}
                  onCreate={
                    workspaceId &&
                    rail.workspaces.some((room) => room.id === workspaceId && room.available && !room.legacy)
                      ? () => {
                          setHomeOpen(false);
                          rail.actions.createSession(workspaceId);
                        }
                      : !workspaceId && rail.actions.createGeneralSession
                        ? () => {
                            setHomeOpen(false);
                            rail.actions.createGeneralSession?.();
                          }
                        : undefined
                  }
                  rail={{ ...rail, homeAttentionCount }}
                  railShortcutOrder={shortcuts}
                  selectedId={selectedId}
                  onSelect={onSelect}
                  onSelectWorkspace={(nextWorkspaceId) => {
                    if (nextWorkspaceId) {
                      void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: nextWorkspaceId } });
                    } else {
                      void navigate({ to: '/', hash: 'outback-general' });
                    }
                  }}
                  onHome={home}
                >
                  {ready && selected && selectedId === activeId ? (
                    <FocusedDeskPanel
                      key={selected.id}
                      id={selected.id}
                      name={assistant}
                      recipient={recipient ?? undefined}
                      subtitle={name}
                      tabId={overlay ? last?.tabId : route.tabId}
                      onBack={back}
                    />
                  ) : selectedId ? (
                    <output className="absolute bottom-24 left-3 z-20 max-w-[90%] break-words rounded-2xl bg-po-panel/90 p-3 text-po-hi">
                      Opening {recipient}… <Button onClick={back}>Close</Button>
                    </output>
                  ) : null}
                </StudioStage>
              </div>
            )}
            {!overlay && unavailable ? (
              <Button onClick={showSettings}>
                {parent && hostLabel(parent)} · {parent} ·{' '}
                {t('template3d.unavailable', 'Workspace unavailable. Choose a workspace')}
              </Button>
            ) : !overlay && !ready && !last ? (
              <output className="p-4">Opening {recipient ?? parent ?? 'camp'}…</output>
            ) : null}
            {route.kind === 'settings' && (
              <div
                className={
                  last
                    ? 'absolute inset-2 z-30 overflow-hidden rounded-3xl border border-po-border/50 bg-po-panel/95 shadow-2xl backdrop-blur-xl'
                    : 'absolute inset-0'
                }
              >
                <StudioSettings {...props} onShowWorkspaces={showSettings} />
              </div>
            )}
            {route.kind === 'page' && (
              <section
                key={route.pageId}
                data-outback-window={pageKey}
                aria-label={windowTitle}
                className="absolute inset-2 z-30 flex min-h-0 min-w-0 flex-col overflow-hidden rounded-3xl border border-po-border/50 bg-po-panel shadow-2xl"
              >
                <header
                  data-po-region={PO_REGIONS.header}
                  data-po-window-drag
                  className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b border-po-border py-2 pr-3 pl-[max(0.75rem,var(--po-window-inset-left,0px))] sm:h-14 sm:py-0 sm:pr-6 sm:pl-[max(1.5rem,var(--po-window-inset-left,0px))]"
                >
                  <h1 className="truncate text-xl font-semibold text-po-hi">{windowTitle}</h1>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-11 gap-1.5 sm:min-h-0"
                    onClick={() => (selectedId ? onSelect(selectedId) : back())}
                  >
                    <ArrowLeftIcon aria-hidden className="size-3.5" />
                    {selectedId
                      ? t('template3d.settings.backToSession', 'Back to session')
                      : workspaceId
                        ? t('template3d.settings.backToWorkspace', 'Back to workspace')
                        : t('template3d.home', 'Home')}
                  </Button>
                </header>
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {route.pageId && (
                    <PluginPage pageId={route.pageId} sessionId={null} workspaceId={route.workspaceId}>
                      {route.pageId === PLUGINS_PAGE_ID ? (
                        <PluginsPage workspaceId={route.workspaceId} pluginId={route.pluginId} />
                      ) : null}
                      {route.pageId === TEAM_PAGE_ID ? <TeamPage /> : null}
                    </PluginPage>
                  )}
                </div>
              </section>
            )}
          </div>
        </div>
        <Sheet open={homeOpen} onOpenChange={setHomeOpen}>
          <SheetContent
            side="left"
            aria-describedby={undefined}
            className="inset-y-2 left-2 flex h-auto w-[calc(100%-1rem)] max-w-none flex-col overflow-hidden rounded-3xl border border-po-border/50 bg-po-panel/95 p-0 shadow-2xl backdrop-blur-xl sm:max-w-none [&>button]:hidden"
            onCloseAutoFocus={(event) => {
              const trigger = document.querySelector<HTMLButtonElement>('[data-studio-home]');
              if (trigger) {
                event.preventDefault();
                trigger.focus();
              }
            }}
          >
            <SheetHeader
              dismissible={false}
              data-po-window-drag
              className="h-14 justify-between gap-2 py-2 pr-4 pl-[max(1rem,var(--po-window-inset-left,0px))]"
            >
              <SheetTitle className="flex items-center gap-2">
                <HomeIcon aria-hidden />
                {t('template3d.home', 'Home')}
              </SheetTitle>
              <Button variant="ghost" className="min-h-11" onClick={() => setHomeOpen(false)}>
                {t('template3d.camp.return', 'Back to camp')}
                <CloseIcon aria-hidden />
              </Button>
            </SheetHeader>
            <HomePage
              bare
              hosts={props.homeHosts}
              hostInventory={props.hostInventory}
              onShowSessions={() => {
                setHomeOpen(false);
                setRoster('home');
              }}
            />
          </SheetContent>
        </Sheet>
        <Sheet open={globalTools} onOpenChange={setDockOpen}>
          <SheetContent
            side="right"
            data-po-region={PO_REGIONS.activity}
            aria-describedby={undefined}
            className="flex w-full flex-col bg-po-panel p-0 sm:max-w-xl"
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Tools</SheetTitle>
            </SheetHeader>
            <ActivityDock onClose={closeTools} onOpenContent={closeTools} />
          </SheetContent>
        </Sheet>
        <Sheet open={showRail} onOpenChange={setShowRail}>
          <SheetContent
            aria-describedby={undefined}
            side="left"
            data-po-region={PO_REGIONS.rail}
            className="inset-y-4 left-3 h-auto w-[calc(100%-1.5rem)] overflow-y-auto rounded-3xl border border-po-border/50 bg-po-panel/85 shadow-2xl backdrop-blur-xl sm:inset-y-[8%] sm:left-[3%] sm:max-w-lg"
          >
            <SheetHeader>
              <SheetTitle>{t('template3d.workspaces', 'Workspaces')}</SheetTitle>
            </SheetHeader>
            <nav className="flex flex-col gap-2 p-3 [&_button]:min-h-11 [&_a]:min-h-11">
              {workspaces.order.map((id) => {
                const item = workspaces.byId[id];
                const host = hostLabel(id);
                return item && item.kind !== 'session' ? (
                  <Button key={id} asChild variant="ghost">
                    <Link to="/workspace/$workspaceId" params={{ workspaceId: id }} onClick={dismiss}>
                      {host && host + ' · '}
                      {workspaceName(item)}
                    </Link>
                  </Button>
                ) : null;
              })}
              <Button variant="outline" onClick={rail.actions.openAddWorkspace}>
                {t('template3d.addWorkspace', 'Add workspace')}
              </Button>
            </nav>
          </SheetContent>
        </Sheet>
        <SessionRailDialogs
          onCreated={(id) => {
            if (voiceCreation && voiceCreation.dialog === newSessionStore.state)
              setVoiceTarget({ id, mode: voiceCreation.mode, arrived: false });
          }}
        />
        <DialogOverlay />
        <RefusedCard />
        <CommandPalette />
        <PluginSurface slot={HOST_SLOTS.overlay} sessionId={activeId} />
      </StudioVisualsProvider>
    </DashboardRendererProvider>
  );
}
