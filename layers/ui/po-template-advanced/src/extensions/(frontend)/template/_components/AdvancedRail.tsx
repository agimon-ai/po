import { railWork, useT, type WebTemplateRail, type WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  FolderIcon,
  GearIcon,
  GlobeIcon,
  HomeIcon,
  Kbd,
  LanguagesIcon,
  MessageIcon,
  NavTabBadge,
  PlusIcon,
  SlidersIcon,
} from '@agimon-ai/po-web-components';
import { HOST_SLOTS, useDashboardState } from '@agimon-ai/po-web-dashboard';
import { LanguageMenu, PluginSurface, StagedUpdate } from '@agimon-ai/po-web-dashboard/views';
import { Fragment, useEffect, useId, useRef } from 'react';

import { richText } from '../_lib/richText';
import { sessionTimeline } from '../_lib/sessionTimeline';
import { AdvancedSessionCard } from './AdvancedSessionCard';
import { AdvancedSessionWork } from './AdvancedSessionWork';
import { AdvancedWorkspaceGroup } from './AdvancedWorkspaceGroup';

type SessionView = 'workspaces' | 'sessions';

const VIEW_KEY = 'po.session-view';
/** The `window.poDesktop.platform` a self-hosted Worker's shell sets (po-web `selfHostRuntime`). */
const SELF_HOST_PLATFORM = 'self-host';
const OTHER_OPEN_KEY = 'po.other-workspaces-open';
const VIEWS = [
  { value: 'workspaces', Icon: FolderIcon },
  { value: 'sessions', Icon: MessageIcon },
] as const;

/** The browser keeps the view and fold choices across launches; a blocked storage keeps them for this page. */
function stored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function keep(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    // The in-memory choice still holds for this page.
    return false;
  }
}

/** Po Desktop's preload offers the Po Cloud sign-in bridge; a browser cockpit has none. */
function hasCloudBridge(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset.poCloud === 'true';
}

/**
 * A self-hosted Po Worker's shell marks its bridge `self-host`. The Worker answers the hub routes the rail needs,
 * but it has no Po Cloud page of its own.
 */
function isSelfHostShell(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset.poPlatform === SELF_HOST_PLATFORM;
}

/** The cockpit's router follows history events, so the rail needs no router of its own here. */
function openCloudPage(): void {
  window.history.pushState(null, '', '/cloud');
  window.dispatchEvent(new PopStateEvent('popstate'));
}

const idle = (workspace: WebTemplateRailWorkspace) => workspace.kind !== 'session' && workspace.sessions.length === 0;

export function AdvancedHomeRow({
  active,
  count = 0,
  onOpen,
}: {
  active: boolean;
  count?: number;
  onOpen?: () => void;
}) {
  const t = useT();
  return (
    <Button
      variant="ghost"
      size="lg"
      data-testid="home-open"
      aria-current={active ? 'page' : undefined}
      onClick={onOpen}
      className="group/home w-full justify-start gap-2.5 border border-transparent px-2 text-po-text aria-[current=page]:border-po-edge-green aria-[current=page]:bg-po-tint-green aria-[current=page]:text-po-hi"
    >
      <HomeIcon aria-hidden className="size-5 text-po-dim group-aria-[current=page]/home:text-po-green" />
      {t('templateAdvanced.rail.home', 'Home')}
      {count > 0 ? (
        <>
          <NavTabBadge ask aria-hidden className="ml-auto">
            {count}
          </NavTabBadge>
          <span className="sr-only">
            {t('templateAdvanced.card.waitingForYou', ', {count} waiting for you', { count })}
          </span>
        </>
      ) : null}
    </Button>
  );
}
/** The persistent session rail: workspaces with their sessions, remote access, and settings. */
export function AdvancedRail({
  rail,
  onClose,
  selfHost = isSelfHostShell(),
  cloud = hasCloudBridge() && !selfHost,
}: {
  rail: WebTemplateRail & { accountBrand?: React.ReactNode };
  onClose: () => void;
  /**
   * Shows the Po Cloud entry; defaults to whether Po Desktop offers its cloud bridge. A self-hosted shell already
   * lists its own workspaces in the rail and signs out from Settings, so it has no Po Cloud page to open.
   */
  cloud?: boolean;
  /** A self-hosted Worker's shell, which offers no Po Cloud entry; defaults to whether this page is its shell. */
  selfHost?: boolean;
}) {
  const t = useT();
  const { actions } = rail;
  return (
    <div className="flex min-h-full flex-col">
      <div
        data-po-session-rail-header
        data-po-window-drag
        className="flex min-h-16 items-center justify-between gap-2 py-3 pr-5 pl-[max(1.25rem,var(--po-window-inset-left,0px))]"
      >
        {rail.accountBrand ?? (
          // The name wraps out of sight, whole, when the window buttons leave too little room for it.
          // no-untranslated-jsx: ignore - Po is the product name.
          <span className="flex h-9 min-w-0 flex-1 flex-wrap items-center gap-x-2.5 overflow-hidden" aria-label="Po">
            <img src="/favicon.svg" alt="" aria-hidden="true" className="size-9 rounded-lg" />
            <span aria-hidden="true" className="text-2xl leading-9 font-semibold text-po-hi">
              Po
            </span>
          </span>
        )}
        <span className="flex shrink-0 items-center gap-1">
          <div data-rail-status="advanced-action" className="contents">
            <PluginSurface slot={HOST_SLOTS.railStatus} sessionId={null} />
          </div>
          <LanguageMenu>
            {(label) => (
              <Button
                variant="outline"
                size="icon"
                data-testid="rail-language"
                title={label}
                aria-label={label}
                className="rounded-md bg-po-panel text-po-dim hover:text-po-hi"
              >
                <LanguagesIcon aria-hidden className="size-4" />
              </Button>
            )}
          </LanguageMenu>
          <Button
            variant="ghost"
            size="icon"
            data-testid="mobile-sessions-close"
            title={t('templateAdvanced.rail.hideSessions', 'Hide sessions')}
            aria-label={t('templateAdvanced.rail.hideSessions', 'Hide sessions')}
            onClick={onClose}
            className="text-po-dim md:hidden"
          >
            <CloseIcon className="size-3.5" />
          </Button>
        </span>
      </div>
      <div className="px-3 pt-4">
        <AdvancedHomeRow active={rail.homeActive} count={rail.homeAttentionCount} onOpen={actions.openHome} />
      </div>
      {rail.pluginContent}
      <AdvancedSessionList rail={rail} />
      <div className="flex-1" />
      <div className="sticky bottom-0 mt-auto shrink-0 bg-po-rail">
        <div data-rail-status="advanced-banner" className="contents">
          <PluginSurface slot={HOST_SLOTS.railStatus} sessionId={null} />
        </div>
        <div className="flex flex-col gap-1 border-t border-po-border-soft px-3 py-3">
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="lg"
              data-testid="settings-open"
              onClick={actions.openSettings}
              className="min-w-0 flex-1 justify-start gap-2.5 px-2 text-po-text"
            >
              <GearIcon className="size-5 text-po-dim" />
              {t('templateAdvanced.rail.settings', 'Settings')}
            </Button>
            <StagedUpdate>
              {({ label, phase, apply }) => (
                <Button
                  variant="ghost"
                  size="icon"
                  data-testid="staged-update-apply"
                  title={label}
                  aria-label={label}
                  aria-busy={phase === 'applying'}
                  onClick={apply}
                  className={`size-10 shrink-0 ${phase === 'failed' ? 'text-po-yellow' : 'text-po-green'}`}
                >
                  {phase === 'failed' ? (
                    <AlertIcon aria-hidden className="size-5" />
                  ) : (
                    <DownloadIcon
                      aria-hidden
                      className={`size-5 ${phase === 'applying' ? 'motion-safe:animate-pulse' : ''}`}
                    />
                  )}
                </Button>
              )}
            </StagedUpdate>
          </div>
          {cloud ? (
            <Button
              variant="ghost"
              size="lg"
              data-testid="cloud-open"
              onClick={openCloudPage}
              className="justify-start gap-2.5 px-2 text-po-text"
            >
              <GlobeIcon className="size-5 text-po-dim" />
              {t('templateAdvanced.rail.cloud', 'Po Cloud')}
            </Button>
          ) : null}
          <span className="px-2 text-sm text-po-dim max-sm:hidden">
            {richText(t('templateAdvanced.rail.shortcuts', '{commandsKey} commands · {sessionKey} new session'), {
              commandsKey: <Kbd className="bg-po-panel">ctrl+k</Kbd>,
              sessionKey: <Kbd className="bg-po-panel">ctrl+t</Kbd>,
            })}
          </span>
        </div>
      </div>
    </div>
  );
}

/** The production Sessions section, also rendered by its approved stories. */
export function AdvancedSessionList({
  rail,
  createMenuDefaultOpen = false,
}: {
  rail: WebTemplateRail;
  createMenuDefaultOpen?: boolean;
}) {
  const t = useT();
  const { actions } = rail;
  const coordinatorHosts = rail.coordinatorHosts ?? [];
  const [coordinatorError, setCoordinatorError] = useDashboardState('rail/coordinator-error', '');
  const createCoordinator = async (hostId?: string): Promise<void> => {
    setCoordinatorError('');
    const result = await actions.addCoordinator?.(undefined, hostId);
    if (result !== undefined) setCoordinatorError(result.error);
  };
  const sessions = rail.workspaces.flatMap((workspace) => workspace.sessions);
  const rows = railWork(sessions);
  const topLevel = new Set(rows.sessions.map((session) => session.id));
  const pinnedHeadingId = useId();
  const pinnedEntries = rail.pinnedSessions ?? [];
  const pinnedIds = new Set(pinnedEntries.map(({ session }) => session.id));
  const incumbentByWorkspace = new Map(
    rail.workspaces.map((workspace) => [workspace.id, workspace.sessions.find((entry) => entry.coordinator)]),
  );
  const workspaces =
    pinnedIds.size === 0
      ? rail.workspaces
      : rail.workspaces.map((workspace) => ({
          ...workspace,
          sessions: workspace.sessions.filter((session) => {
            const owner = rows.ownerOf.get(session.id);
            return !pinnedIds.has(session.id) && (owner === undefined || !pinnedIds.has(owner));
          }),
        }));
  // Idle workspaces fold away, so the rail reads as empty whenever no session is listed.
  const empty = rail.workspaces.every((workspace) => workspace.sessions.length === 0);
  const createGeneral = actions.createGeneralSession;
  const others = workspaces.filter(idle);
  const homes = workspaces.filter((workspace) => workspace.kind === 'session');
  const homeCoordinators = new Map<string, string | undefined>();
  // Standalone sessions share one list, but role changes still belong to their original host.
  for (const home of homes) {
    const incumbent = incumbentByWorkspace.get(home.id);
    for (const session of home.sessions) {
      homeCoordinators.set(session.id, incumbent?.id === session.id ? undefined : incumbent?.name);
    }
  }
  const groupedWorkspaces =
    homes.length > 1 && homes[0]
      ? [
          { ...homes[0], sessions: homes.flatMap((home) => home.sessions) },
          ...workspaces.filter((w) => w.kind !== 'session'),
        ]
      : workspaces;
  const list = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useDashboardState('rail/initial-selection-revealed', false);
  const [view, setView] = useDashboardState<SessionView>('rail/session-view', () =>
    stored(VIEW_KEY) === 'sessions' ? 'sessions' : 'workspaces',
  );
  const [otherOpen, setOtherOpen] = useDashboardState(
    'rail/other-workspaces-open',
    () => stored(OTHER_OPEN_KEY) === 'true',
  );
  const viewCopy = (value: SessionView) =>
    value === 'sessions'
      ? {
          title: t('templateAdvanced.rail.viewSessions', 'Sessions'),
          description: t('templateAdvanced.rail.viewSessionsDescription', 'Needs you first, then latest change'),
        }
      : {
          title: t('templateAdvanced.rail.viewWorkspaces', 'Workspaces'),
          description: t('templateAdvanced.rail.viewWorkspacesDescription', 'Sessions grouped by workspace'),
        };
  const current = viewCopy((VIEWS.find((entry) => entry.value === view) ?? VIEWS[0]).value);
  useEffect(() => {
    if (revealed) return;
    const selected = list.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (!selected) return;
    selected.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    // Survive scope remounts without overriding the person's subsequent scrolling.
    setRevealed(true);
  }, [rail.workspaces, revealed, setRevealed]);
  return (
    <>
      <div className="flex items-center justify-between px-5 pt-4 pb-2">
        <h2 className="text-lg font-semibold text-po-hi">{t('templateAdvanced.rail.sessions', 'Sessions')}</h2>
        <span className="flex items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                data-testid="session-view-menu"
                title={t('templateAdvanced.rail.viewLabel', 'View: {view}', { view: current.title })}
                aria-label={t('templateAdvanced.rail.viewLabel', 'View: {view}', { view: current.title })}
                className="text-po-dim hover:text-po-hi"
              >
                <SlidersIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" aria-label={t('templateAdvanced.rail.view', 'View')}>
              {VIEWS.map(({ value, Icon }) => (
                <DropdownMenuItem
                  key={value}
                  data-testid={`session-view-${value}`}
                  aria-checked={view === value}
                  role="menuitemradio"
                  onSelect={() => {
                    setView(value);
                    keep(VIEW_KEY, value);
                  }}
                  className={`items-start gap-2.5 ${view === value ? 'bg-po-tint-green' : ''}`}
                >
                  <Icon
                    aria-hidden
                    className={`mt-0.5 size-4 shrink-0 ${view === value ? 'text-po-green' : 'text-po-dim'}`}
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-po-hi">{viewCopy(value).title}</span>
                    <span className="text-sm text-po-dim">{viewCopy(value).description}</span>
                  </span>
                  {view === value ? <CheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-green" /> : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu defaultOpen={createMenuDefaultOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                data-testid="session-create-menu"
                title={t('templateAdvanced.rail.createMenu', 'Create workspace, session or assistant')}
                aria-label={t('templateAdvanced.rail.createMenu', 'Create workspace, session or assistant')}
                className="text-po-dim hover:text-po-hi"
              >
                <PlusIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem data-testid="add-workspace-open" onSelect={actions.openAddWorkspace}>
                {t('templateAdvanced.rail.createWorkspace', 'Create workspace')}
              </DropdownMenuItem>
              {actions.createGeneralSession ? (
                <DropdownMenuItem data-testid="new-session-open" onSelect={actions.createGeneralSession}>
                  {t('templateAdvanced.rail.createSession', 'Create session')}
                </DropdownMenuItem>
              ) : null}
              {actions.addCoordinator
                ? coordinatorHosts.map((host) => (
                    <DropdownMenuItem
                      key={host.hostId ?? 'local'}
                      data-testid={host.hostId ? `coordinator-create-${host.hostId}` : 'coordinator-create'}
                      onSelect={() => void createCoordinator(host.hostId)}
                    >
                      {coordinatorHosts.length > 1
                        ? t('templateAdvanced.rail.createBotOn', 'Create assistant on {host}', { host: host.label })
                        : t('templateAdvanced.rail.createBot', 'Create assistant')}
                    </DropdownMenuItem>
                  ))
                : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
      {coordinatorError ? (
        <p data-testid="coordinator-create-error" className="px-5 text-sm text-po-red">
          {coordinatorError}
        </p>
      ) : null}
      <div ref={list} className="flex flex-col gap-4 px-3 pb-3">
        {pinnedEntries.length > 0 || rail.pinError ? (
          <section
            aria-labelledby={pinnedHeadingId}
            data-testid="pinned-sessions-section"
            className="flex flex-col gap-1"
          >
            {pinnedEntries.length > 0 ? (
              <>
                <h3 id={pinnedHeadingId} className="px-2 text-xs font-semibold tracking-wide text-po-dim uppercase">
                  {t('templateAdvanced.rail.pinned', 'Pinned')}
                </h3>
                {pinnedEntries.flatMap(({ session, workspaceName }) => {
                  const source = rail.workspaces.find((workspace) =>
                    workspace.sessions.some((entry) => entry.id === session.id),
                  );
                  const coordinates =
                    source?.kind === 'session'
                      ? t('templateAdvanced.rail.home', 'Home')
                      : (workspaceName ?? source?.name);
                  const coordinator = source?.sessions.find(
                    (entry) => entry.coordinator && entry.id !== session.id,
                  )?.name;
                  return [
                    <AdvancedSessionCard
                      key={session.id}
                      session={session}
                      actions={actions}
                      workspaceName={workspaceName}
                      coordinates={coordinates}
                      coordinatorEligible={session.coordinatorEligible === true}
                      coordinator={coordinator}
                    />,
                    <AdvancedSessionWork
                      key={`${session.id}/work`}
                      session={session}
                      work={rows.work.get(session.id)}
                      actions={actions}
                    />,
                  ];
                })}
              </>
            ) : null}
            {rail.pinError ? (
              <p role="alert" data-testid="pinned-sessions-error" className="px-2 text-sm text-po-red">
                {rail.pinError}
              </p>
            ) : null}
          </section>
        ) : null}
        {view === 'sessions'
          ? sessionTimeline(
              workspaces.flatMap((workspace) =>
                workspace.sessions
                  .filter((session) => topLevel.has(session.id))
                  .map((session) => ({
                    session,
                    workspaceName: workspace.kind === 'session' ? undefined : workspace.name,
                    coordinates:
                      workspace.kind === 'session' ? t('templateAdvanced.rail.home', 'Home') : workspace.name,
                    coordinatorEligible: session.coordinatorEligible === true,
                    coordinator: (() => {
                      const incumbent = incumbentByWorkspace.get(workspace.id);
                      return incumbent && incumbent.id !== session.id ? incumbent.name : undefined;
                    })(),
                  })),
              ),
              (id) => (rows.work.get(id)?.waiting ?? 0) + (rows.work.get(id)?.failed ?? 0) > 0,
            ).map((section) => (
              <section
                key={section.key}
                data-testid={`session-timeline-${section.key}`}
                className="flex flex-col gap-1"
              >
                <h3 className="px-2 text-xs font-semibold tracking-wide text-po-dim uppercase">
                  {section.key === 'needs'
                    ? t('templateAdvanced.rail.needsYou', 'Needs you')
                    : t('templateAdvanced.rail.recent', 'Recent')}
                </h3>
                {section.data.map(({ session, workspaceName, coordinates, coordinatorEligible, coordinator }) => (
                  <Fragment key={session.id}>
                    <AdvancedSessionCard
                      session={session}
                      actions={actions}
                      workspaceName={workspaceName}
                      coordinates={coordinates}
                      coordinatorEligible={coordinatorEligible}
                      coordinator={coordinator}
                    />
                    <AdvancedSessionWork session={session} work={rows.work.get(session.id)} actions={actions} />
                  </Fragment>
                ))}
              </section>
            ))
          : groupedWorkspaces
              .filter((workspace) => !idle(workspace))
              .map((workspace) => (
                <AdvancedWorkspaceGroup
                  key={workspace.id}
                  workspace={workspace}
                  actions={actions}
                  coordinator={incumbentByWorkspace.get(workspace.id)}
                  homeCoordinators={workspace.kind === 'session' ? homeCoordinators : undefined}
                />
              ))}
        {view === 'workspaces' && others.length > 0 ? (
          <section data-testid="other-workspaces" className="flex flex-col gap-1">
            <button
              type="button"
              data-testid="other-workspaces-toggle"
              aria-expanded={otherOpen}
              aria-label={t(
                'templateAdvanced.rail.otherWorkspacesLabel',
                'Other workspaces, {count} without sessions',
                {
                  count: String(others.length),
                },
              )}
              onClick={() => {
                setOtherOpen(!otherOpen);
                keep(OTHER_OPEN_KEY, String(!otherOpen));
              }}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors outline-none hover:bg-po-panel/60 focus-visible:ring-2 focus-visible:ring-po-green/70"
            >
              {otherOpen ? (
                <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
              )}
              <span className="flex-1 text-base font-semibold text-po-hi">
                {t('templateAdvanced.rail.otherWorkspaces', 'Other workspaces')}
              </span>
              {/* A neutral count, apart from the rose counts of things waiting on the person. */}
              <span className="min-w-5.5 rounded-full bg-po-panel px-1.5 text-center text-xs text-po-dim">
                {others.length}
              </span>
            </button>
            {otherOpen ? (
              <div className="flex flex-col gap-0.5 pl-4">
                {others.map((workspace) => (
                  <AdvancedWorkspaceGroup key={workspace.id} workspace={workspace} actions={actions} quiet />
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {empty || (view === 'sessions' && sessions.length === 0) ? (
          <EmptyState
            data-testid="rail-empty"
            size="compact"
            icon={<MessageIcon />}
            title={t('templateAdvanced.rail.emptyTitle', 'No sessions yet')}
            description={t(
              'templateAdvanced.rail.emptyDescription',
              'Start a session to work with Po. No workspace needed.',
            )}
            action={
              createGeneral
                ? {
                    label: t('templateAdvanced.rail.newSession', 'New session'),
                    onAction: () => createGeneral(),
                    testId: 'rail-empty-new-session',
                  }
                : undefined
            }
          />
        ) : null}
      </div>
    </>
  );
}
