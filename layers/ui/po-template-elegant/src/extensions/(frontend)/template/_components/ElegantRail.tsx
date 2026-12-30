import { railWork, t, useT, type WebTemplateRail, type WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Avatar,
  AvatarFallback,
  AvatarImage,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DownloadIcon,
  EditIcon,
  EmptyState,
  GearIcon,
  HomeIcon,
  LanguagesIcon,
  LoadingState,
  MessageIcon,
  NavTabBadge,
  SidebarIcon,
} from '@agimon-ai/po-web-components';
import { crewPortrait } from '@agimon-ai/po-web-dashboard';
import { HOST_SLOTS, sessionsStore, useDashboardState } from '@agimon-ai/po-web-dashboard';
import { LanguageMenu, PluginSurface, StagedUpdate } from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { useEffect, useId, useRef } from 'react';

import { ElegantSessionCard } from './ElegantSessionCard';
import { ElegantSessionWork } from './ElegantSessionWork';
import { ElegantWorkspaceGroup } from './ElegantWorkspaceGroup';

const navRow =
  'h-9 w-full justify-start gap-3 rounded-lg border-0 px-2.5 text-base font-medium outline-none focus-visible:ring-2 focus-visible:ring-po-green/70';
/** Advanced's key, so the fold follows the person between templates. */
const OTHER_OPEN_KEY = 'po.other-workspaces-open';

/** The browser keeps the fold across launches; a blocked storage keeps it for this page. */
function storedOtherOpen(): boolean {
  try {
    return window.localStorage.getItem(OTHER_OPEN_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Whether the fold was saved; when storage is blocked, the in-memory choice still holds for this page. */
function keepOtherOpen(open: boolean): boolean {
  try {
    window.localStorage.setItem(OTHER_OPEN_KEY, String(open));
    return true;
  } catch {
    return false;
  }
}

const idle = (workspace: WebTemplateRailWorkspace) => workspace.kind !== 'session' && workspace.sessions.length === 0;

/** The drawer's session list: brand and remote access, your agents, workspaces with their sessions, then creation and settings. */
export function ElegantRail({
  rail,
  onClose,
}: {
  rail: WebTemplateRail & { accountBrand?: React.ReactNode };
  onClose: () => void;
}) {
  // Hook-free, so its element tree can be walked without rendering: plain `t` reads the language at render,
  // and the conversation above subscribes with useT, so a language change renders this rail again.
  const { actions } = rail;
  const coordinatorHosts = rail.coordinatorHosts ?? [];
  const homeAttentionCount = rail.homeAttentionCount ?? 0;
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <div
        data-testid="rail-header"
        data-po-session-rail-header=""
        data-po-window-drag
        className="flex shrink-0 items-center gap-1 pt-4 pr-3 pb-3 pl-[max(0.75rem,var(--po-window-inset-left,0px))]"
      >
        {/* no-untranslated-jsx: ignore - Po is the product name. */}
        {rail.accountBrand ?? (
          // The name, then the logo, wraps out of sight, whole, when the window buttons leave too little room for it.
          // no-untranslated-jsx: ignore - Po is the product name.
          <span
            className="-ml-1 flex h-8 min-w-0 flex-1 flex-wrap items-center gap-x-2 overflow-hidden before:h-8 before:w-0 before:content-['']"
            aria-label="Po"
          >
            <Avatar aria-hidden="true" className="size-8 rounded-lg bg-po-tint-green">
              <AvatarImage src="/favicon.svg" alt="" />
              {/* no-untranslated-jsx: ignore - Po is the product name. */}
              <AvatarFallback className="text-po-green">PO</AvatarFallback>
            </Avatar>
            <span aria-hidden="true" className="text-xl leading-8 font-semibold text-po-hi">
              {/* no-untranslated-jsx: ignore - Po is the product name. */}
              {'Po'}
            </span>
          </span>
        )}
        <div data-rail-status="elegant-action" className="contents">
          <PluginSurface slot={HOST_SLOTS.railStatus} sessionId={null} />
        </div>
        <LanguageMenu>
          {(label) => (
            <Button
              variant="ghost"
              size="icon"
              data-testid="rail-language"
              title={label}
              aria-label={label}
              className="rounded-lg text-po-dim hover:bg-po-panel/70 hover:text-po-hi"
            >
              <LanguagesIcon aria-hidden className="size-3.5" />
            </Button>
          )}
        </LanguageMenu>
        {/* Only on a phone, where the sheet covers the top bar; wider, the top bar's toggle sits right beside it. */}
        <Button
          variant="ghost"
          size="icon"
          data-testid="mobile-sessions-close"
          title={t('templateElegant.rail.hideSessions', 'Hide sessions')}
          aria-label={t('templateElegant.rail.hideSessions', 'Hide sessions')}
          onClick={onClose}
          className="text-po-dim hover:text-po-hi md:hidden"
        >
          <SidebarIcon aria-hidden className="size-4" />
        </Button>
      </div>
      {/* Only the content scrolls, so the header and footer reserve space instead of covering sessions. */}
      <div data-testid="rail-scroll-content" className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-0.5 px-3">
          <Button
            variant="ghost"
            size="md"
            data-testid="home-open"
            aria-current={rail.homeActive ? 'page' : undefined}
            onClick={actions.openHome}
            className={`${navRow} ${rail.homeActive ? 'bg-po-panel text-po-hi' : 'text-po-text hover:bg-po-panel/50'}`}
          >
            <HomeIcon aria-hidden className={rail.homeActive ? 'size-4 text-po-green' : 'size-4 text-po-dim'} />
            {t('templateElegant.rail.home', 'Home')}
            {homeAttentionCount > 0 ? (
              <>
                <NavTabBadge ask aria-hidden className="ml-auto">
                  {homeAttentionCount}
                </NavTabBadge>
                <span className="sr-only">
                  {t('templateElegant.card.waitingForYou', ', {count} waiting for you', { count: homeAttentionCount })}
                </span>
              </>
            ) : null}
          </Button>
          {/* Plugin rows such as Calendar take this rail's compact row look from the group. */}
          <div data-rail="elegant" className="group/rail contents">
            {rail.pluginContent}
          </div>
        </div>

        <div className="flex flex-col gap-6 px-3 pt-5 pb-4">
          <ElegantTeam workspaces={rail.workspaces} openSession={actions.openSession} />
          <ElegantSessionList rail={rail} />
        </div>
      </div>

      <div data-testid="rail-footer" className="shrink-0 bg-po-rail">
        <div className="flex flex-col gap-0.5 border-t border-po-border-soft px-3 py-2">
          {/* Creation sits with the other standing actions, a full row clear of everything else. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="md"
                data-testid="session-create-menu"
                aria-label={t('templateElegant.rail.createMenu', 'Create')}
                className={`${navRow} text-po-text hover:bg-po-panel/50`}
              >
                <EditIcon aria-hidden className="size-4 text-po-dim" />
                <span className="flex-1 text-left">{t('templateElegant.rail.create', 'Create…')}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-56">
              <DropdownMenuItem data-testid="add-workspace-open" onSelect={actions.openAddWorkspace}>
                {t('templateElegant.rail.createWorkspace', 'Create workspace')}
              </DropdownMenuItem>
              {actions.createGeneralSession ? (
                <DropdownMenuItem data-testid="new-session-open" onSelect={actions.createGeneralSession}>
                  {t('templateElegant.rail.createSession', 'Create session without a workspace')}
                </DropdownMenuItem>
              ) : null}
              {actions.addCoordinator
                ? coordinatorHosts.map((host) => (
                    <DropdownMenuItem
                      key={host.hostId ?? 'local'}
                      data-testid={host.hostId ? `coordinator-create-${host.hostId}` : 'coordinator-create'}
                      onSelect={() => void actions.addCoordinator?.(undefined, host.hostId)}
                    >
                      {coordinatorHosts.length > 1
                        ? t('templateElegant.rail.createBotOn', 'Create assistant on {host}', { host: host.label })
                        : t('templateElegant.rail.createBot', 'Create assistant')}
                    </DropdownMenuItem>
                  ))
                : null}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="md"
              data-testid="settings-open"
              onClick={actions.openSettings}
              className={`${navRow} min-w-0 flex-1 text-po-text hover:bg-po-panel/50`}
            >
              <GearIcon aria-hidden className="size-4 text-po-dim" />
              {t('templateElegant.rail.settings', 'Settings')}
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
                  className={`size-9 shrink-0 rounded-lg ${phase === 'failed' ? 'text-po-yellow' : 'text-po-green'}`}
                >
                  {phase === 'failed' ? (
                    <AlertIcon aria-hidden className="size-4" />
                  ) : (
                    <DownloadIcon
                      aria-hidden
                      className={`size-4 ${phase === 'applying' ? 'motion-safe:animate-pulse' : ''}`}
                    />
                  )}
                </Button>
              )}
            </StagedUpdate>
          </div>
        </div>
      </div>
    </div>
  );
}

interface TeamMember {
  key: string;
  label: string;
  initials: string;
  avatarUrl?: string;
  working: boolean;
  sessionId: string;
}

/** Every agent on the rail once, working ones first, each pointing at the session it is on. */
function teamOf(workspaces: readonly WebTemplateRailWorkspace[]): TeamMember[] {
  const team = new Map<string, TeamMember>();
  for (const session of workspaces.flatMap((workspace) => workspace.sessions)) {
    const key = session.profile?.name ?? 'po';
    // ponytail: the status fallback only covers older hosts and previews without `running`.
    const working = session.running ?? session.status.startsWith('running');
    const seen = team.get(key);
    if (seen && (seen.working || !working)) continue;
    team.set(key, {
      key,
      label: session.profile?.label ?? 'Po',
      initials: session.profile?.initials ?? 'PO',
      ...(session.profile?.avatarUrl ? { avatarUrl: session.profile.avatarUrl } : {}),
      working,
      sessionId: session.id,
    });
  }
  return [...team.values()].sort((a, b) => Number(b.working) - Number(a.working));
}

/** The agents with you, as a chat app's "active" row: presence on the avatar, a click opens their session. */
export function ElegantTeam({
  workspaces,
  openSession,
}: {
  workspaces: readonly WebTemplateRailWorkspace[];
  openSession: (sessionId: string) => void;
}) {
  const t = useT();
  const team = teamOf(workspaces);
  // One persona is on every card already; the row would only repeat it.
  if (team.length < 2) return null;
  return (
    <section aria-labelledby="rail-team-heading" data-testid="rail-team" className="flex flex-col gap-2 px-2.5">
      <h2 id="rail-team-heading" className="text-sm font-medium text-po-dim">
        {t('templateElegant.rail.activeAssistants', 'Active assistants')}
      </h2>
      {/* The row scrolls sideways, so it keeps room on every side for a focused avatar's ring without moving. */}
      <ul className="-mx-1 -mt-1 flex gap-2 overflow-x-auto px-1 pt-1 pb-1">
        {team.map((member) => (
          <li key={member.key} className="shrink-0">
            <button
              type="button"
              data-testid={`rail-team-${member.key}`}
              aria-label={
                member.working
                  ? t('templateElegant.rail.memberWorking', '{name}, working', { name: member.label })
                  : t('templateElegant.rail.memberFree', '{name}, free', { name: member.label })
              }
              onClick={() => openSession(member.sessionId)}
              className="flex w-14 flex-col items-center gap-1 rounded-lg py-1 outline-none transition-colors hover:bg-po-panel/50 focus-visible:ring-2 focus-visible:ring-po-green/70"
            >
              <span className="relative">
                <Avatar className="size-11 rounded-full">
                  <AvatarImage src={crewPortrait(member.key, 'face', member.avatarUrl).src} alt="" />
                  <AvatarFallback className="bg-po-tint-green text-xs font-semibold text-po-green">
                    {member.initials}
                  </AvatarFallback>
                </Avatar>
                {member.working ? (
                  <Dot tone="green" size="lg" className="absolute -right-0.5 -bottom-0.5 ring-2 ring-po-rail" />
                ) : null}
              </span>
              <span className="w-full truncate text-center text-sm text-po-text">{member.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The production Sessions section, also rendered by its approved stories. */
export function ElegantSessionList({ rail }: { rail: WebTemplateRail }) {
  const t = useT();
  const { actions } = rail;
  const pinnedHeadingId = useId();
  const pinnedEntries = rail.pinnedSessions ?? [];
  const pinnedIds = new Set(pinnedEntries.map(({ session }) => session.id));
  const allSessions = rail.workspaces.flatMap((workspace) => workspace.sessions);
  const rows = railWork(allSessions);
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
  // Headerless scopes share one visible list across hosts, as on native.
  const standalone = workspaces.filter((workspace) => workspace.kind === 'session');
  const visibleWorkspaces =
    standalone.length > 1 && standalone[0]
      ? [
          { ...standalone[0], sessions: standalone.flatMap((scope) => scope.sessions) },
          ...workspaces.filter((workspace) => workspace.kind !== 'session'),
        ]
      : workspaces;
  // Idle workspaces fold away, so the rail reads as empty whenever no session is listed.
  const empty = rail.workspaces.every((workspace) => workspace.sessions.length === 0);
  // Before the hub's first session list, an empty rail only means it has not answered yet.
  const loading = !useStore(sessionsStore, (state) => state.hydrated);
  const createGeneral = actions.createGeneralSession;
  const others = workspaces.filter(idle);
  const showPersona = teamOf(rail.workspaces).length > 1;
  const [otherOpen, setOtherOpen] = useDashboardState('rail/other-workspaces-open', storedOtherOpen);
  const list = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useDashboardState('rail/initial-selection-revealed', false);
  useEffect(() => {
    if (revealed) return;
    const selected = list.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (!selected) return;
    selected.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    // Survive scope remounts without overriding the person's subsequent scrolling.
    setRevealed(true);
  }, [rail.workspaces, revealed, setRevealed]);
  return (
    <section aria-labelledby="rail-sessions-heading">
      <h2 id="rail-sessions-heading" className="sr-only">
        {t('templateElegant.rail.sessions', 'Sessions')}
      </h2>
      <div ref={list} className="flex flex-col gap-6">
        {pinnedEntries.length > 0 || rail.pinError ? (
          <section
            aria-labelledby={pinnedHeadingId}
            data-testid="pinned-sessions-section"
            className="flex flex-col gap-1.5"
          >
            {pinnedEntries.length > 0 ? (
              <>
                <h3 id={pinnedHeadingId} className="px-2.5 text-sm font-medium text-po-dim">
                  {t('templateElegant.rail.pinned', 'Pinned')}
                </h3>
                <div className="flex flex-col gap-0.5">
                  {pinnedEntries.flatMap(({ session, workspaceName }) => {
                    const source = rail.workspaces.find((workspace) =>
                      workspace.sessions.some((entry) => entry.id === session.id),
                    );
                    const coordinates =
                      session.coordinatorEligible === true
                        ? source?.kind === 'session'
                          ? t('templateElegant.rail.home', 'Home')
                          : (workspaceName ?? source?.name)
                        : undefined;
                    return [
                      <ElegantSessionCard
                        key={session.id}
                        session={session}
                        actions={actions}
                        showPersona={showPersona}
                        showBranch
                        {...(coordinates === undefined ? {} : { coordinates })}
                      />,
                      <ElegantSessionWork
                        key={`${session.id}/work`}
                        session={session}
                        work={rows.work.get(session.id)}
                        actions={actions}
                      />,
                    ];
                  })}
                </div>
              </>
            ) : null}
            {rail.pinError ? (
              <p role="alert" data-testid="pinned-sessions-error" className="px-2.5 text-sm text-po-red">
                {rail.pinError}
              </p>
            ) : null}
          </section>
        ) : null}
        {visibleWorkspaces
          .filter((workspace) => !idle(workspace))
          .map((workspace) => (
            <ElegantWorkspaceGroup
              key={workspace.id}
              workspace={workspace}
              actions={actions}
              showPersona={showPersona}
            />
          ))}
        {others.length > 0 ? (
          <section data-testid="other-workspaces" className="flex flex-col gap-0.5">
            <button
              type="button"
              data-testid="other-workspaces-toggle"
              aria-expanded={otherOpen}
              aria-label={t('templateElegant.rail.otherWorkspacesLabel', '{count} workspaces without sessions', {
                count: String(others.length),
              })}
              onClick={() => {
                setOtherOpen(!otherOpen);
                keepOtherOpen(!otherOpen);
              }}
              className="flex h-8 items-center gap-1.5 rounded-sm px-2.5 text-left text-sm font-medium text-po-dim outline-none hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green/70"
            >
              {otherOpen ? (
                <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
              )}
              <span className="flex-1">{t('templateElegant.rail.otherWorkspaces', 'Workspaces without sessions')}</span>
              {/* A neutral count, apart from the rose counts of things waiting on the person. */}
              <span className="min-w-5.5 rounded-full bg-po-panel px-1.5 text-center text-xs text-po-dim">
                {others.length}
              </span>
            </button>
            {otherOpen ? (
              <div className="flex flex-col gap-0.5 pl-4">
                {others.map((workspace) => (
                  <ElegantWorkspaceGroup key={workspace.id} workspace={workspace} actions={actions} />
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {empty && loading ? (
          <LoadingState
            data-testid="rail-loading"
            size="compact"
            label={t('templateElegant.rail.loadingSessions', 'Loading sessions')}
          />
        ) : empty ? (
          <EmptyState
            data-testid="rail-empty"
            size="compact"
            icon={<MessageIcon />}
            title={t('templateElegant.rail.emptyTitle', 'No sessions yet')}
            description={t(
              'templateElegant.rail.emptyDescription',
              'Start a session to work with Po. No workspace needed.',
            )}
            action={
              createGeneral
                ? {
                    label: t('templateElegant.rail.newSession', 'New session'),
                    onAction: () => createGeneral(),
                    testId: 'rail-empty-new-session',
                  }
                : undefined
            }
          />
        ) : null}
      </div>
    </section>
  );
}
