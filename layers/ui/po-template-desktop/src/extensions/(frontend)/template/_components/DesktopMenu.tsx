import {
  normalizeSessionGroupName,
  PO_REGIONS,
  railWork,
  useT,
  type WebTemplateRail,
  type WebTemplateRailActions,
  type WebTemplateRailSession,
  type WebTemplateRailWorkspace,
} from '@agimon-ai/po-core/web';
import {
  LockIcon,
  AlertIcon,
  Button,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  cn,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  FolderIcon,
  GearIcon,
  HomeIcon,
  Input,
  KebabIcon,
  LiveDuration,
  LoaderIcon,
  MessageIcon,
  NavTabBadge,
  UsersIcon,
  PauseIcon,
  PlusIcon,
  SearchIcon,
  SlidersIcon,
} from '@agimon-ai/po-web-components';
import { dashboardStateFor, groupRailSessions, railSummaries, useDashboardState } from '@agimon-ai/po-web-dashboard';
import {
  CoordinatorRoleReview,
  RailSessionWork,
  SessionGroupChips,
  useRailWorkOpen,
  VoicePresenceBadge,
} from '@agimon-ai/po-web-dashboard/views';
import { useStore } from '@tanstack/react-store';
import { Fragment, useState, type ReactNode } from 'react';

import { richText } from '../_lib/richText';
import { sessionTimeline } from '../_lib/sessionTimeline';
import { ProfileAvatar } from './DesktopBar';

/** The rail's status copy is the only running signal a template gets; the menu and the bar share this reading. */
export function sessionRunning(session: WebTemplateRailSession): boolean {
  if (session.statusTone === 'paused') return false;
  if (session.running !== undefined) return session.running;
  return session.status.startsWith('running') || session.status.startsWith('workflow');
}

/**
 * A dialog the menu asked for. It outlives the menu, which closes so the dialog has the page; `error`
 * reports an action that failed after the menu had already closed.
 */
type MenuDialog =
  | { mode: 'rename' | 'remove'; sessionId: string; name: string }
  | { mode: 'promote' | 'demote'; sessionId: string; name: string; coordinates: string }
  | { mode: 'delete-workspace'; workspaceId: string; name: string; root: string }
  | { mode: 'error'; title: string; message: string };

const MENU_DIALOG_KEY = 'desktop/menu-dialog';

/** Opens the same rename dialog from a session's window title. */
export function openSessionRenameDialog(sessionId: string, name: string): void {
  dashboardStateFor<MenuDialog | null>(MENU_DIALOG_KEY, null).setState(() => ({ mode: 'rename', sessionId, name }));
}

type SessionView = 'workspaces' | 'sessions';

/** Advanced's keys, so the person's view and fold choices follow them between templates. */
const VIEW_KEY = 'po.session-view';
const OTHER_OPEN_KEY = 'po.other-workspaces-open';
const VIEWS = [
  { value: 'workspaces', Icon: FolderIcon },
  { value: 'sessions', Icon: MessageIcon },
] as const;

/** The browser keeps the view choice across launches; a blocked storage keeps it for this page. */
function storedView(): SessionView {
  try {
    return window.localStorage.getItem(VIEW_KEY) === 'sessions' ? 'sessions' : 'workspaces';
  } catch {
    return 'workspaces';
  }
}

/** Whether the choice was saved; when storage is blocked, the in-memory choice still holds for this page. */
function keepView(view: SessionView): boolean {
  try {
    window.localStorage.setItem(VIEW_KEY, view);
    return true;
  } catch {
    return false;
  }
}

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

function SessionRow({
  session,
  actions,
  coordinates,
  workspaceName,
  onOpen,
  onDialog,
  line,
}: {
  session: WebTemplateRailSession;
  actions: WebTemplateRailActions;
  /** What a coordinator here would coordinate: the workspace's name, or Home. */
  coordinates: string;
  /** The Sessions view names the workspace on each row, since no heading does. */
  workspaceName?: string;
  onOpen: () => void;
  /** Hands a dialog to the desktop and closes the menu. */
  onDialog: (dialog: MenuDialog) => void;
  /** Drawn in place of the row's own copy when it is one line of another session's work. */
  line?: ReactNode;
}) {
  const t = useT();
  const role = session.coordinator
    ? t('templateDesktop.menu.coordinatorBadge', 'Coordinator')
    : session.assistant
      ? t('templateDesktop.menu.assistantBadge', 'Assistant')
      : undefined;
  const paused = session.statusTone === 'paused';
  const failed = session.statusTone === 'failed' || session.error !== undefined || session.status.includes('failed');
  const running = !paused && sessionRunning(session);
  const name = session.name || t('templateDesktop.menu.untitled', 'Untitled');
  // As in Elegant: promoting replaces a current coordinator, so that asks first; demoting does not.
  const roleItem =
    actions.setSessionRole === undefined || session.coordinatorEligible !== true ? null : session.coordinator ? (
      <DropdownMenuItem
        disabled={session.restartBlocked === true}
        onSelect={() => onDialog({ mode: 'demote', sessionId: session.id, name, coordinates })}
      >
        {t('templateDesktop.menu.makeRegular', 'Make regular session')}
      </DropdownMenuItem>
    ) : (
      <DropdownMenuItem
        data-testid={`desktop-session-make-coordinator-${session.id}`}
        disabled={session.restartBlocked === true}
        onSelect={() => onDialog({ mode: 'promote', sessionId: session.id, name, coordinates })}
      >
        {t('templateDesktop.menu.makeCoordinator', 'Make coordinator')}
      </DropdownMenuItem>
    );
  return (
    <div className="group relative">
      <button
        type="button"
        data-testid={`desktop-menu-session-${session.id}`}
        aria-current={session.active ? 'true' : undefined}
        onClick={onOpen}
        className={`flex w-full items-center gap-3 text-left hover:bg-po-rail focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none ${
          line ? 'rounded-lg px-2 py-1.5' : 'rounded-xl py-2 pr-12 pl-3 [@media(pointer:coarse)]:pr-14'
        } ${session.active ? 'bg-po-rail/70' : ''}`}
      >
        {line ?? (
          <>
            {role ? (
              <ProfileAvatar
                profile={session.profile}
                fallbackName={session.identity?.name ?? name}
                className="size-9 shrink-0 rounded-full"
              />
            ) : (
              <span
                className={`grid size-9 shrink-0 place-items-center rounded-lg ${
                  failed
                    ? 'bg-po-tint-red text-po-red'
                    : paused
                      ? 'bg-po-tint-blue text-po-blue'
                      : running
                        ? 'bg-po-tint-yellow text-po-yellow'
                        : 'bg-po-rail text-po-dim'
                }`}
              >
                {failed ? (
                  <AlertIcon aria-hidden className="size-4" />
                ) : paused ? (
                  <PauseIcon aria-hidden className="size-4" />
                ) : running ? (
                  <LoaderIcon aria-hidden className="size-4 animate-spin" />
                ) : (
                  <MessageIcon aria-hidden className="size-4" />
                )}
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-base font-medium text-po-hi" title={session.identity ? name : undefined}>
                {session.identity?.name ?? name}
              </span>
              <span className="truncate text-sm text-po-dim">
                {role ? (
                  <span data-testid="session-kind">{session.identity?.role ?? role}</span>
                ) : session.profile ? (
                  <>
                    <ProfileAvatar
                      profile={session.profile}
                      fallbackName={session.profile.label}
                      className="mr-1.5 inline-flex size-4 rounded-full align-middle"
                    />
                    {session.profile.label}
                  </>
                ) : null}
                {(role || session.profile) && ' · '}
                <span className={failed ? 'text-po-red' : paused ? 'text-po-blue' : undefined}>
                  {session.clock ? (
                    <LiveDuration label={session.clock.label} since={session.clock.since} />
                  ) : (
                    session.status
                  )}
                </span>
                {workspaceName ? ` · ${workspaceName}` : null}
              </span>
              {session.voicePresence !== undefined ? (
                <span className="self-start pt-0.5">
                  <VoicePresenceBadge presence={session.voicePresence} />
                </span>
              ) : null}
              {session.groups !== undefined && session.groups.length > 0 ? (
                <SessionGroupChips groups={session.groups} />
              ) : null}
            </span>
            {session.awaitingInput || (session.waitingCount ?? 0) > 0 ? (
              <span className="flex shrink-0 items-center">
                <span aria-hidden className="size-2 rounded-full bg-po-magenta" />
                <span className="sr-only">{t('templateDesktop.menu.waiting', 'Waiting for you')}</span>
              </span>
            ) : null}
          </>
        )}
      </button>
      {/* The session's own actions, as Elegant's card menu offers them. */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-md"
            aria-label={t('templateDesktop.menu.actionsFor', 'Actions for {name}', { name })}
            title={t('templateDesktop.menu.sessionActions', 'Session actions')}
            data-testid={`desktop-menu-session-actions-${session.id}`}
            className={cn(
              'absolute right-2 rounded-full text-po-dim hover:text-po-hi [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11',
              // A line shows its status here at rest, and its actions on hover, focus or touch.
              line
                ? 'top-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100'
                : 'top-1/2 -translate-y-1/2',
            )}
          >
            <KebabIcon aria-hidden className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" data-testid={`desktop-menu-session-actions-list-${session.id}`}>
          {actions.renderSessionMenuItems(session.id)}
          <DropdownMenuItem
            data-testid={`desktop-session-rename-${session.id}`}
            onSelect={() => onDialog({ mode: 'rename', sessionId: session.id, name })}
          >
            {t('templateDesktop.menu.rename', 'Rename')}
          </DropdownMenuItem>
          {roleItem}
          {actions.openMoveSession && session.move ? (
            <DropdownMenuItem
              disabled={session.restarting || session.move.blocked}
              onSelect={() => actions.openMoveSession?.(session.id)}
            >
              {t('templateDesktop.menu.move', 'Move to workspace…')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            disabled={session.restarting || session.restartBlocked === true}
            onSelect={() => actions.restartSession(session.id)}
          >
            {t('templateDesktop.menu.restart', 'Restart')}
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            data-testid={`desktop-session-remove-${session.id}`}
            onSelect={() => onDialog({ mode: 'remove', sessionId: session.id, name })}
          >
            {t('templateDesktop.menu.remove', 'Remove')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** A workspace's heading: its name opens it, plus starts a session, and the dots hold the rest. */
function WorkspaceHeading({
  workspace,
  actions,
  act,
  onDialog,
  onAddCoordinator,
}: {
  workspace: WebTemplateRailWorkspace;
  actions: WebTemplateRailActions;
  /** Runs an action and closes the menu. */
  act: (action: () => void) => void;
  onDialog: (dialog: MenuDialog) => void;
  onAddCoordinator: () => void;
}) {
  const t = useT();
  const { id, name, root, available, legacy } = workspace;
  return (
    <span className="flex min-w-0 items-center gap-0.5 pt-1 pr-2 pb-1 pl-3" title={root}>
      {!legacy && actions.openWorkspace ? (
        <button
          type="button"
          title={t('templateDesktop.menu.openWorkspace', 'Open {name} workspace', { name })}
          onClick={() => act(() => actions.openWorkspace?.(id))}
          className="min-w-0 flex-1 truncate rounded-sm text-left text-sm font-semibold text-po-dim hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
        >
          {name}
        </button>
      ) : (
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-dim">{name}</span>
      )}
      {legacy ? null : (
        <>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('templateDesktop.menu.newSessionIn', 'New session in {name}', { name })}
            title={t('templateDesktop.menu.newSessionIn', 'New session in {name}', { name })}
            disabled={!available}
            onClick={() => act(() => actions.createSession(id))}
            className="size-6 rounded-full text-po-dim"
          >
            <PlusIcon className="size-3.5" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('templateDesktop.menu.workspaceActionsFor', '{name} actions', { name })}
                title={t('templateDesktop.menu.workspaceActions', 'Workspace actions')}
                data-testid={`desktop-workspace-actions-${id}`}
                className="size-6 rounded-full text-po-dim"
              >
                <KebabIcon aria-hidden className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" data-testid={`desktop-workspace-actions-list-${id}`}>
              <DropdownMenuItem disabled={!available} onSelect={() => act(() => actions.resumeInWorkspace(id))}>
                {t('templateDesktop.menu.resume', 'Resume session')}
              </DropdownMenuItem>
              {actions.addCoordinator !== undefined ? (
                <DropdownMenuItem disabled={!available} onSelect={onAddCoordinator}>
                  {t('templateDesktop.menu.addBot', 'Add assistant')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem disabled={!available} onSelect={() => act(() => actions.openWorkspaceSettings(id))}>
                {t('templateDesktop.menu.workspaceSettings', 'Workspace settings')}
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                data-testid={`desktop-workspace-delete-${id}`}
                onSelect={() => onDialog({ mode: 'delete-workspace', workspaceId: id, name, root })}
              >
                {t('templateDesktop.menu.deleteWorkspace', 'Delete workspace')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
    </span>
  );
}

/**
 * The dialogs the menu asks for. Mounted by the desktop rather than the menu, because the menu closes
 * when a dialog takes the focus.
 */
export function DesktopSessionDialogs({ actions }: { actions: WebTemplateRailActions }) {
  const t = useT();
  const [dialog, setDialog] = useDashboardState<MenuDialog | null>(MENU_DIALOG_KEY, null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // A newly asked dialog starts from the session's current name and no error.
  const [shown, setShown] = useState<MenuDialog | null>(null);
  if (dialog !== shown) {
    setShown(dialog);
    setDraft(dialog?.mode === 'rename' ? dialog.name : '');
    setError('');
  }
  const close = (): void => {
    if (!busy) setDialog(null);
  };
  // Runs a confirmed action; a failure stays in the dialog, success closes it.
  const confirm = async (run: () => Promise<{ error: string } | undefined> | undefined): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError('');
    const result = await run();
    setBusy(false);
    if (result !== undefined) setError(result.error);
    else setDialog(null);
  };
  return (
    <>
      <Dialog open={dialog?.mode === 'rename'} onOpenChange={(next) => !next && close()}>
        <DialogContent width="sm" data-testid="desktop-session-rename-dialog" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('templateDesktop.menu.renameTitle', 'Rename session')}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (dialog?.mode !== 'rename' || draft.trim() === '') return;
                actions.renameSession(dialog.sessionId, draft);
                close();
              }}
            >
              <Input
                aria-label={t('templateDesktop.menu.sessionName', 'Session name')}
                data-testid="desktop-session-name-input"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
              <DialogFooter>
                <Button type="button" variant="outline" size="md" onClick={close}>
                  {t('templateDesktop.menu.cancel', 'Cancel')}
                </Button>
                <Button type="submit" variant="primary" size="md" disabled={draft.trim() === ''}>
                  {t('templateDesktop.menu.rename', 'Rename')}
                </Button>
              </DialogFooter>
            </form>
          </DialogBody>
        </DialogContent>
      </Dialog>
      <Dialog open={dialog?.mode === 'remove'} onOpenChange={(next) => !next && close()}>
        <DialogContent width="sm" data-testid="desktop-session-remove-dialog" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('templateDesktop.menu.removeTitle', 'Remove session')}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {richText(
                t(
                  'templateDesktop.menu.removeDescription',
                  'This stops {name} and removes it from the list. Anything it is running ends now. You can restore it for 7 days.',
                ),
                {
                  name: (
                    <span className="font-semibold text-po-hi">{dialog?.mode === 'remove' ? dialog.name : ''}</span>
                  ),
                },
              )}
            </DialogDescription>
            {error ? <p className="text-sm text-po-red">{error}</p> : null}
            <DialogFooter>
              <Button variant="outline" size="md" disabled={busy} onClick={close}>
                {t('templateDesktop.menu.cancel', 'Cancel')}
              </Button>
              <Button
                variant="danger"
                size="md"
                disabled={busy}
                data-testid="desktop-session-remove-confirm"
                onClick={() => dialog?.mode === 'remove' && void confirm(() => actions.removeSession(dialog.sessionId))}
              >
                {t('templateDesktop.menu.remove', 'Remove')}
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
      <Dialog open={dialog?.mode === 'promote' || dialog?.mode === 'demote'} onOpenChange={(next) => !next && close()}>
        <DialogContent
          width="sm"
          data-testid={dialog?.mode === 'demote' ? 'desktop-session-demote-dialog' : 'desktop-session-promote-dialog'}
          aria-describedby={undefined}
        >
          {dialog?.mode === 'promote' || dialog?.mode === 'demote' ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {dialog.mode === 'promote'
                    ? t('templateDesktop.menu.assignCoordinator', 'Assign {name} as coordinator', {
                        name: dialog.name,
                      })
                    : t('templateDesktop.menu.removeCoordinator', 'Remove {name} as coordinator', {
                        name: dialog.name,
                      })}
                </DialogTitle>
              </DialogHeader>
              <CoordinatorRoleReview
                sessionId={dialog.sessionId}
                name={dialog.name}
                workspaceName={dialog.coordinates}
                promote={dialog.mode === 'promote'}
                write={async (expected) =>
                  actions.setSessionRole?.(dialog.sessionId, dialog.mode === 'promote', expected)
                }
                close={close}
              />
            </>
          ) : null}
        </DialogContent>
      </Dialog>
      <Dialog open={dialog?.mode === 'delete-workspace'} onOpenChange={(next) => !next && close()}>
        <DialogContent width="sm" data-testid="desktop-workspace-delete-dialog" aria-describedby={undefined}>
          {dialog?.mode === 'delete-workspace' ? (
            <>
              <DialogHeader>
                <DialogTitle>{t('templateDesktop.menu.deleteWorkspace', 'Delete workspace')}</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <DialogDescription>
                  {richText(
                    t(
                      'templateDesktop.menu.deleteDescription',
                      'This removes {name} and all its sessions from Po. Running work will stop. Files at {root} stay on disk.',
                    ),
                    {
                      name: <span className="font-semibold text-po-hi">{dialog.name}</span>,
                      root: <code>{dialog.root}</code>,
                    },
                  )}
                </DialogDescription>
                {error ? <p className="text-sm text-po-red">{error}</p> : null}
                <DialogFooter>
                  <Button variant="outline" size="md" disabled={busy} onClick={close}>
                    {t('templateDesktop.menu.cancel', 'Cancel')}
                  </Button>
                  <Button
                    variant="danger"
                    size="md"
                    disabled={busy}
                    data-testid="desktop-workspace-delete-confirm"
                    onClick={() => void confirm(() => actions.deleteWorkspace(dialog.workspaceId))}
                  >
                    {busy
                      ? t('templateDesktop.menu.deleting', 'Deleting…')
                      : t('templateDesktop.menu.deleteConfirm', 'Delete')}
                  </Button>
                </DialogFooter>
              </DialogBody>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
      <Dialog open={dialog?.mode === 'error'} onOpenChange={(next) => !next && close()}>
        <DialogContent width="sm" data-testid="desktop-menu-error-dialog" aria-describedby={undefined}>
          {dialog?.mode === 'error' ? (
            <>
              <DialogHeader>
                <DialogTitle>{dialog.title}</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <p className="text-sm text-po-red">{dialog.message}</p>
                <DialogFooter>
                  <Button variant="outline" size="md" onClick={close}>
                    {t('templateDesktop.menu.close', 'Close')}
                  </Button>
                </DialogFooter>
              </DialogBody>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Search, every session by workspace, and the person's corner at the foot. */
export function DesktopMenu({
  rail,
  onHome,
  onClose,
}: {
  rail: WebTemplateRail;
  /** Sets the windows aside so the desktop shows Home. */
  onHome: () => void;
  onClose: () => void;
}) {
  const t = useT();
  // The scroll ref travels apart from the data, so reading the rail during render stays plain data.
  const { scrollRef, actions, pluginContent } = rail;
  const [query, setQuery] = useState('');
  const needle = normalizeSessionGroupName(query).toLowerCase();
  const { isOpen, toggle } = useRailWorkOpen();
  // A search opens the sessions it matched inside; closing one of those leaves the person's own choice alone.
  const [closedInSearch, setClosedInSearch] = useState<readonly string[]>([]);
  const all = rail.workspaces.flatMap((workspace) => workspace.sessions);
  const rows = railWork(all);
  const matches = new Set(
    all
      .filter(
        (session) =>
          session.name.toLowerCase().includes(needle) ||
          session.identity?.name.toLowerCase().includes(needle) ||
          session.identity?.role.toLowerCase().includes(needle) ||
          session.workflowStep?.workflow.toLowerCase().includes(needle) ||
          (session.groups ?? []).some((group) => normalizeSessionGroupName(group).toLowerCase().includes(needle)),
      )
      .map((s) => s.id),
  );
  const matchedInside = new Set([...matches].flatMap((id) => rows.ownerOf.get(id) ?? []));
  const shown = ({ id }: WebTemplateRailSession): boolean =>
    !rows.ownerOf.has(id) && (needle === '' || matches.has(id) || matchedInside.has(id));
  const pinnedEntries = needle === '' ? (rail.pinnedSessions ?? []) : [];
  const pinnedIds = new Set(pinnedEntries.map(({ session }) => session.id));
  const workspaces = rail.workspaces
    .map((workspace) => ({
      ...workspace,
      // Read before the search filters, so a hidden coordinator still asks before it is replaced.
      current: workspace.sessions.find((session) => session.coordinator),
      sessions: workspace.sessions.filter((session) => shown(session) && !pinnedIds.has(session.id)),
    }))
    .filter((workspace) => needle === '' || workspace.sessions.length > 0);
  const empty = rail.workspaces.length === 0;
  const createGeneral = actions.createGeneralSession;
  const coordinatorHosts = rail.coordinatorHosts ?? [];
  const homeAttentionCount = rail.homeAttentionCount ?? 0;
  const focused = all.find((session) => session.active);
  const profile = focused?.profile;
  const [view, setView] = useDashboardState<SessionView>('rail/session-view', storedView);
  const viewCopy = (value: SessionView) =>
    value === 'sessions'
      ? {
          title: t('templateDesktop.menu.viewSessions', 'Sessions'),
          description: t('templateDesktop.menu.viewSessionsDescription', 'Needs you first, then latest change'),
        }
      : {
          title: t('templateDesktop.menu.viewWorkspaces', 'Workspaces'),
          description: t('templateDesktop.menu.viewWorkspacesDescription', 'Sessions grouped by workspace'),
        };
  const currentView = viewCopy((VIEWS.find((entry) => entry.value === view) ?? VIEWS[0]).value);
  // A search drops empty workspaces already, so only the unfiltered list folds them away.
  const others = workspaces.filter(idle);
  const summaries = useStore(railSummaries, (state) => state);
  const homes = workspaces.filter((workspace) => workspace.kind === 'session');
  const workspaceGroups =
    homes.length > 1 && homes[0]
      ? [
          { ...homes[0], sessions: homes.flatMap((home) => home.sessions) },
          ...workspaces.filter((workspace) => workspace.kind !== 'session'),
        ]
      : workspaces;
  const [otherOpen, setOtherOpen] = useDashboardState('rail/other-workspaces-open', storedOtherOpen);
  const timeline =
    view === 'sessions'
      ? sessionTimeline(
          workspaces.flatMap((workspace) =>
            workspace.sessions.map((session) => ({
              session,
              workspace,
              workspaceName: workspace.kind === 'session' ? undefined : workspace.name,
            })),
          ),
          (id) => (rows.work.get(id)?.waiting ?? 0) + (rows.work.get(id)?.failed ?? 0) > 0,
        )
      : [];
  const [, setDialog] = useDashboardState<MenuDialog | null>(MENU_DIALOG_KEY, null);
  const act = (action: () => void): void => {
    action();
    onClose();
  };
  // Role changes and a new coordinator finish after the menu closes, so a failure opens a dialog.
  const report = (title: string, run: () => Promise<{ error: string } | undefined> | undefined): void =>
    act(() => {
      void Promise.resolve(run()).then((result) => {
        if (result !== undefined) setDialog({ mode: 'error', title, message: result.error });
      });
    });

  const row = (
    session: WebTemplateRailSession,
    workspace: Pick<WebTemplateRailWorkspace, 'kind' | 'name'>,
    workspaceName?: string,
  ) => {
    const rowProps = {
      actions,
      coordinates: workspace.kind === 'session' ? t('templateDesktop.menu.home', 'Home') : workspace.name,
      onDialog: (dialog: MenuDialog) => act(() => setDialog(dialog)),
    };
    const found = needle !== '' && matchedInside.has(session.id);
    const open = found ? !closedInSearch.includes(session.id) : isOpen(session.id);
    return (
      <Fragment key={session.id}>
        <SessionRow
          {...rowProps}
          session={session}
          workspaceName={workspaceName}
          onOpen={() => act(() => actions.openSession(session.id))}
        />
        <RailSessionWork
          session={session}
          work={rows.work.get(session.id)}
          open={open}
          onOpen={(id) => act(() => actions.openSession(id))}
          onToggle={(id) =>
            found
              ? setClosedInSearch((ids) => (ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id]))
              : toggle(id)
          }
          renderRow={(target, line) => (
            <SessionRow
              {...rowProps}
              session={target}
              onOpen={() => act(() => actions.openSession(target.id))}
              line={line}
            />
          )}
          className={cn('mr-3 mb-1 ml-3 rounded-xl', open && 'bg-po-rail/60 pb-2 ring-1 ring-po-border-soft')}
          toggleClassName="rounded-xl px-3"
          listClassName="pr-2 pl-8"
        />
      </Fragment>
    );
  };

  return (
    <>
      <label className="m-4 mb-2 flex items-center gap-2.5 rounded-xl bg-po-panel px-3.5 py-2.5 ring-1 ring-po-border-soft focus-within:ring-po-green">
        <SearchIcon aria-hidden className="size-4 text-po-dim" />
        <input
          aria-label={t('templateDesktop.menu.search', 'Search sessions or groups')}
          placeholder={t('templateDesktop.menu.search', 'Search sessions or groups')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="min-w-0 flex-1 bg-transparent text-lg text-po-text outline-none placeholder:text-po-dim"
        />
      </label>
      <section
        ref={scrollRef}
        data-po-region={PO_REGIONS.rail}
        aria-label={t('templateDesktop.menu.sessions', 'Sessions')}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-2"
      >
        <div className="flex items-center gap-1 pr-3">
          <button
            type="button"
            data-testid="desktop-menu-home"
            onClick={() => act(onHome)}
            className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-3 py-2 text-left text-base font-medium text-po-hi hover:bg-po-rail focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-po-rail text-po-dim">
              <HomeIcon aria-hidden className="size-4" />
            </span>
            {t('templateDesktop.menu.home', 'Home')}
            {homeAttentionCount > 0 ? (
              <>
                <NavTabBadge ask aria-hidden className="ml-auto">
                  {homeAttentionCount}
                </NavTabBadge>
                <span className="sr-only">
                  {`, ${t('templateDesktop.bar.waitingForYou', '{count} waiting for you', { count: homeAttentionCount })}`}
                </span>
              </>
            ) : null}
          </button>
        </div>
        {/* Plugin pages (Artifacts, Calendar) sit with Home and copy its row: icon tile, padding, text. */}
        <div data-rail="desktop" className="group/rail -mt-2.5 flex flex-col gap-0.5 pr-3 empty:hidden">
          {pluginContent}
        </div>
        <div className="flex items-center gap-0.5 pt-1 pr-2 pl-3">
          <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">
            {t('templateDesktop.menu.sessions', 'Sessions')}
          </h2>
          {/* The same two views as Advanced's Sessions section. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                data-testid="session-view-menu"
                title={t('templateDesktop.menu.viewLabel', 'View: {view}', { view: currentView.title })}
                aria-label={t('templateDesktop.menu.viewLabel', 'View: {view}', { view: currentView.title })}
                className="size-6 rounded-full text-po-dim"
              >
                <SlidersIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" aria-label={t('templateDesktop.menu.view', 'View')}>
              {VIEWS.map(({ value, Icon }) => (
                <DropdownMenuItem
                  key={value}
                  data-testid={`session-view-${value}`}
                  aria-checked={view === value}
                  role="menuitemradio"
                  onSelect={() => {
                    setView(value);
                    keepView(value);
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
          {/* Same creation choices as Elegant's "New session" menu. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('templateDesktop.menu.createMenu', 'Create workspace or session')}
                title={t('templateDesktop.menu.createMenu', 'Create workspace or session')}
                data-testid="session-create-menu"
                className="size-6 rounded-full text-po-dim"
              >
                <PlusIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              <DropdownMenuItem data-testid="add-workspace-open" onSelect={() => act(actions.openAddWorkspace)}>
                {t('templateDesktop.menu.createWorkspace', 'Create workspace')}
              </DropdownMenuItem>
              {actions.createGeneralSession ? (
                <DropdownMenuItem
                  data-testid="new-session-open"
                  onSelect={() => act(actions.createGeneralSession as () => void)}
                >
                  {t('templateDesktop.menu.createSession', 'Create session')}
                </DropdownMenuItem>
              ) : null}
              {actions.addCoordinator
                ? coordinatorHosts.map((host) => (
                    <DropdownMenuItem
                      key={host.hostId ?? 'local'}
                      data-testid={host.hostId ? `coordinator-create-${host.hostId}` : 'coordinator-create'}
                      onSelect={() =>
                        report(t('templateDesktop.menu.addBotFailed', 'Could not add an assistant'), () =>
                          actions.addCoordinator?.(undefined, host.hostId),
                        )
                      }
                    >
                      {coordinatorHosts.length > 1
                        ? t('templateDesktop.menu.createBotOn', 'Create assistant on {host}', { host: host.label })
                        : t('templateDesktop.menu.createBot', 'Create assistant')}
                    </DropdownMenuItem>
                  ))
                : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {needle === '' && (pinnedEntries.length > 0 || rail.pinError) ? (
          <div data-testid="pinned-sessions-section" className="flex flex-col">
            {pinnedEntries.length > 0 ? (
              <>
                <h3 className="pt-1 pr-2 pb-1 pl-3 text-sm font-semibold text-po-dim">
                  {t('templateDesktop.menu.pinned', 'Pinned')}
                </h3>
                {pinnedEntries.map(({ session, workspaceName }) => {
                  const source = rail.workspaces.find((workspace) =>
                    workspace.sessions.some((entry) => entry.id === session.id),
                  ) ?? {
                    id: '',
                    name: workspaceName ?? '',
                    root: '',
                    available: true,
                    legacy: false,
                    sessions: [],
                  };
                  return row(session, source, workspaceName);
                })}
              </>
            ) : null}
            {rail.pinError ? (
              <p role="alert" data-testid="pinned-sessions-error" className="px-3 text-sm text-po-red">
                {rail.pinError}
              </p>
            ) : null}
          </div>
        ) : null}
        {empty ? (
          <EmptyState
            icon={<FolderIcon />}
            title={t('templateDesktop.menu.emptyTitle', 'Nothing here yet')}
            description={t(
              'templateDesktop.dashboard.emptyDescription',
              'Add a folder for Po to work in. Each session opens in its own window.',
            )}
            action={{
              label: t('templateDesktop.dashboard.addWorkspace', 'Add workspace'),
              onAction: () => act(actions.openAddWorkspace),
            }}
            secondaryAction={
              createGeneral
                ? {
                    label: t('templateDesktop.menu.startWithoutFolder', 'Start a session without a folder'),
                    onAction: () => act(createGeneral),
                  }
                : undefined
            }
          />
        ) : view === 'sessions' ? (
          timeline.map((section) => (
            <div key={section.key} data-testid={`session-timeline-${section.key}`} className="flex flex-col">
              <h3 className="pt-1 pr-2 pb-1 pl-3 text-sm font-semibold text-po-dim">
                {section.key === 'needs'
                  ? t('templateDesktop.menu.needsYou', 'Needs you')
                  : t('templateDesktop.menu.recent', 'Recent')}
              </h3>
              {section.data.map(({ session, workspace, workspaceName }) => row(session, workspace, workspaceName))}
            </div>
          ))
        ) : (
          workspaceGroups
            .filter((workspace) => !idle(workspace))
            .map((workspace) => {
              const { data, headings } = groupRailSessions(workspace.sessions, summaries);
              return (
                <div key={workspace.id} className="flex flex-col">
                  {workspace.kind === 'session' ? null : (
                    <WorkspaceHeading
                      workspace={workspace}
                      actions={actions}
                      act={act}
                      onDialog={(dialog) => act(() => setDialog(dialog))}
                      onAddCoordinator={() =>
                        report(t('templateDesktop.menu.addBotFailed', 'Could not add an assistant'), () =>
                          actions.addCoordinator?.(workspace.id),
                        )
                      }
                    />
                  )}
                  {workspace.kind !== 'session' && !workspace.available ? (
                    <p className="px-3 pb-1 text-sm text-po-red">
                      {t('templateDesktop.menu.unavailable', 'Workspace unavailable')}
                    </p>
                  ) : null}
                  {data.map((session) => {
                    const heading = headings.get(session.id);
                    const Icon = heading === 'personal' ? LockIcon : UsersIcon;
                    return (
                      <Fragment key={session.id}>
                        {heading ? (
                          <h3 className="flex items-center gap-2 px-3 py-2 text-sm font-medium text-po-dim">
                            <Icon aria-hidden className="size-4" />
                            {heading === 'personal'
                              ? t('webDashboard.rail.personalGroup', 'Personal')
                              : t('webDashboard.rail.sharedGroup', 'Shared')}
                            <span className="flex-1 border-t border-po-border" />
                          </h3>
                        ) : null}
                        {row(session, workspace)}
                      </Fragment>
                    );
                  })}
                </div>
              );
            })
        )}
        {!empty && view === 'workspaces' && others.length > 0 ? (
          <div data-testid="other-workspaces" className="flex flex-col">
            <button
              type="button"
              data-testid="other-workspaces-toggle"
              aria-expanded={otherOpen}
              aria-label={t('templateDesktop.menu.otherWorkspacesLabel', 'Other workspaces, {count} without sessions', {
                count: String(others.length),
              })}
              onClick={() => {
                setOtherOpen(!otherOpen);
                keepOtherOpen(!otherOpen);
              }}
              className="flex items-center gap-1.5 rounded-sm pt-1 pr-3 pb-1 pl-3 text-left text-sm font-semibold text-po-dim hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
            >
              {otherOpen ? (
                <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
              ) : (
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
              )}
              <span className="flex-1">{t('templateDesktop.menu.otherWorkspaces', 'Other workspaces')}</span>
              {/* A neutral count, apart from the rose counts of things waiting on the person. */}
              <span className="min-w-5.5 rounded-full bg-po-rail px-1.5 text-center text-xs font-normal text-po-dim">
                {others.length}
              </span>
            </button>
            {otherOpen ? (
              <div className="flex flex-col pl-4">
                {others.map((workspace) => (
                  <div key={workspace.id} className="flex flex-col">
                    <WorkspaceHeading
                      workspace={workspace}
                      actions={actions}
                      act={act}
                      onDialog={(dialog) => act(() => setDialog(dialog))}
                      onAddCoordinator={() =>
                        report(t('templateDesktop.menu.addBotFailed', 'Could not add an assistant'), () =>
                          actions.addCoordinator?.(workspace.id),
                        )
                      }
                    />
                    {workspace.available ? null : (
                      <p className="px-3 pb-1 text-sm text-po-red">
                        {t('templateDesktop.menu.unavailable', 'Workspace unavailable')}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {needle === '' && !empty && all.length === 0 ? (
          <p className="px-3 py-1 text-sm text-po-dim">{t('templateDesktop.menu.noSessions', 'No sessions yet.')}</p>
        ) : null}
        {needle !== '' && workspaces.length === 0 ? (
          <EmptyState
            data-testid="desktop-menu-no-match"
            size="compact"
            surface="plain"
            icon={<SearchIcon />}
            title={t('templateDesktop.menu.noMatch', 'No session matches “{query}”', { query: query.trim() })}
            secondaryAction={{
              label: t('templateDesktop.menu.clearSearch', 'Clear search'),
              onAction: () => setQuery(''),
              testId: 'desktop-menu-clear-search',
            }}
            className="px-1"
          />
        ) : null}
      </section>
      <footer className="flex items-center gap-2 border-t border-po-border-soft bg-po-rail/50 px-4 py-3">
        <ProfileAvatar profile={profile} fallbackName={focused?.name} className="size-8" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-base font-semibold text-po-hi">
            {profile?.label ?? t('templateDesktop.menu.defaultProfile', 'Default profile')}
          </span>
          <span className="truncate text-sm text-po-dim">
            {focused
              ? t('templateDesktop.menu.workingIn', 'Working in {name}', { name: focused.name })
              : t('templateDesktop.menu.noFocus', 'No session focused')}
          </span>
        </span>
        {empty ? null : (
          <Button
            variant="ghost"
            size="icon-md"
            aria-label={t('templateDesktop.dashboard.addWorkspace', 'Add workspace')}
            title={t('templateDesktop.dashboard.addWorkspace', 'Add workspace')}
            onClick={() => act(actions.openAddWorkspace)}
            className="rounded-full text-po-dim"
          >
            <FolderIcon className="size-4" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-md"
          aria-label={t('templateDesktop.dashboard.settings', 'Settings')}
          title={t('templateDesktop.dashboard.settings', 'Settings')}
          data-testid="desktop-menu-settings"
          onClick={() => act(actions.openSettings)}
          className="rounded-full text-po-dim"
        >
          <GearIcon className="size-4" />
        </Button>
      </footer>
    </>
  );
}
