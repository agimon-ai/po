import { useT, type WebTemplateRailActions, type WebTemplateRailSession } from '@agimon-ai/po-core/web';
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  BranchIcon,
  Button,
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
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Dot,
  Input,
  KebabIcon,
  LiveDuration,
  NavTabBadge,
  NetworkIcon,
  SparkleIcon,
} from '@agimon-ai/po-web-components';
import { useRailAudience } from '@agimon-ai/po-web-dashboard';
import { useDashboardState } from '@agimon-ai/po-web-dashboard';
import {
  avatarInitials,
  CoordinatorRoleReview,
  SessionGroupChips,
  VoicePresenceBadge,
} from '@agimon-ai/po-web-dashboard/views';
import { memo, useRef, useState, type ReactNode } from 'react';

import { richText } from '../_lib/richText';
import { ElegantCoordinatorRole } from './ElegantCoordinatorRole';
import { ElegantPendingSetup } from './ElegantPendingSetup';

type CardMode = 'view' | 'menu' | 'rename' | 'confirm' | 'role' | 'promote' | 'demote';
type Translate = ReturnType<typeof useT>;

// ponytail: read at render, so an idle row's age refreshes only when the rail rebuilds it; move to a shared
// minute clock if that drift ever shows.
function ago(at: number | undefined, t: Translate): string | undefined {
  if (at === undefined) return undefined;
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return t('templateElegant.card.ageNow', 'now');
  if (minutes < 60) return t('templateElegant.card.ageMinutes', '{count}m', { count: minutes });
  if (minutes < 1440) return t('templateElegant.card.ageHours', '{count}h', { count: Math.floor(minutes / 60) });
  return t('templateElegant.card.ageDays', '{count}d', { count: Math.floor(minutes / 1440) });
}

/** How often a dormant assistant wakes, for its avatar tooltip; undefined when unknown. */
function wakePeriodLabel(ms: number | undefined, t: Translate): string | undefined {
  if (ms === undefined || ms <= 0) return undefined;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60)
    return t('templateElegant.card.wakesMinutes', 'Wakes every {count}m', { count: Math.max(1, minutes) });
  if (minutes < 1440)
    return t('templateElegant.card.wakesHours', 'Wakes every {count}h', { count: Math.round(minutes / 60) });
  return t('templateElegant.card.wakesDays', 'Wakes every {count}d', { count: Math.round(minutes / 1440) });
}

/** A branch and its dirty mark; the workspace header reuses it when every card agrees. */
export function ElegantBranch({
  git,
  active = false,
  className,
}: {
  git: NonNullable<WebTemplateRailSession['git']>;
  active?: boolean;
  className?: string;
}) {
  const t = useT();
  return (
    <span
      data-testid="session-branch"
      className={cn('flex min-w-0 items-center gap-1.5 text-sm font-normal text-po-dim', className)}
    >
      <BranchIcon aria-hidden className={`size-3 shrink-0 ${active ? 'text-po-green' : ''}`} />
      <span className="truncate font-mono">{git.branch}</span>
      {git.dirty ? (
        <span className="shrink-0 text-po-yellow">{t('templateElegant.card.modified', 'modified')}</span>
      ) : null}
    </span>
  );
}

/**
 * A conversation with an agent, read like a chat list: who is on it, what they last said, whether they need you.
 * Memoized: the rail keeps an unchanged session's object, so another session's push skips this card.
 */
export const ElegantSessionCard = memo(function ElegantSessionCard({
  session,
  actions,
  coordinates,
  line,
  showPersona = true,
  showBranch = true,
}: {
  session: WebTemplateRailSession;
  actions: WebTemplateRailActions;
  /** The workspace name when this session may take the coordinator role; absent hides the role items. */
  coordinates?: string;
  /** Drawn in place of the card's own copy when it is one line of another session's work. */
  line?: ReactNode;
  /** False when the rail has one persona, so its name would repeat on every card. */
  showPersona?: boolean;
  /** False when the workspace header already shows this card's branch. */
  showBranch?: boolean;
}) {
  const t = useT();
  const audience = useRailAudience(session.id, false);
  const key = `rail/session/${session.id}`;
  const [mode, setMode] = useDashboardState<CardMode>(`${key}/mode`, 'view');
  const [draft, setDraft] = useDashboardState(`${key}/draft`, '');
  const [removeError, setRemoveError] = useDashboardState(`${key}/error`, '');
  const [, setRemoving, removingState] = useDashboardState(`${key}/removing`, false);
  // Written by the event that changes the mode, so the menu's close-focus handler
  // sees the new mode before React re-renders the card.
  const modeRef = useRef(mode);
  const enterMode = (next: CardMode): void => {
    modeRef.current = next;
    setMode(next);
  };
  const { active } = session;
  const error = removeError || session.error;
  const roleName = session.name || t('templateElegant.card.untitled', 'Untitled');
  const profileAvatarUrl = session.profile?.avatarUrl?.trim() || undefined;
  const who = session.identity;
  const avatarLabel = who?.name ?? (session.profile?.label || roleName);
  const avatarFallback = who
    ? who.initials
    : session.profile
      ? session.profile.initials?.trim() || avatarInitials(session.profile.label || session.profile.name)
      : avatarInitials(roleName);
  const canChangeRole =
    session.canInteract !== false &&
    actions.setSessionRole !== undefined &&
    session.coordinatorEligible === true &&
    coordinates !== undefined;
  const [selectedRole, setSelectedRole] = useState('session');
  const roleBlocked = session.restartBlocked === true || session.restarting;
  // The full-size portrait distinguishes assistants from regular sessions.
  const assistantKind = session.coordinator ? 'coordinator' : session.assistant ? 'assistant' : undefined;
  const assistantLabel = t('templateElegant.card.assistantBadge', 'Assistant');
  const coordinatorLabel = t('templateElegant.card.coordinatorBadge', 'Coordinator');
  const roleLabel = session.coordinator
    ? coordinatorLabel
    : session.assistant
      ? assistantLabel
      : t('templateElegant.card.sessionBadge', 'Session');
  const RoleIcon = assistantKind === 'coordinator' ? NetworkIcon : SparkleIcon;
  const roleColor = assistantKind === 'coordinator' ? 'text-po-green' : 'text-po-violet';
  const wakeTitle = wakePeriodLabel(session.wakePeriodMs, t);
  const tileClass = cn(
    'flex-row items-start rounded-xl',
    line ? 'px-2 py-1.5' : 'px-2.5 py-2.5',
    active ? 'bg-po-panel hover:bg-po-panel' : 'hover:bg-po-panel/50',
  );
  const paused = session.statusTone === 'paused';
  const failed =
    session.statusTone === 'failed' || session.status.startsWith('failed') || session.status.includes(' failed');
  // ponytail: the status fallback only covers older hosts and previews without `running`.
  const running = !paused && (session.running ?? session.status.startsWith('running'));
  // A host without the count still marks a waiting card as one.
  const waiting = session.waitingCount ?? (session.awaitingInput ? 1 : 0);
  const jobs = running ? undefined : session.backgroundJobs;
  const jobDetails = jobs?.length
    ? t('templateElegant.card.backgroundJobs', 'Background jobs ({count}): {names}', {
        count: jobs.length,
        names: jobs.join(', '),
      })
    : undefined;
  const statusTone = failed
    ? 'text-po-red'
    : waiting > 0
      ? 'text-po-magenta'
      : paused
        ? 'text-po-blue'
        : running
          ? 'text-po-green'
          : jobDetails
            ? 'text-po-yellow'
            : 'text-po-dim';
  // A running clock already says how long; a second age would repeat it.
  const time = (running || jobDetails) && session.clock ? undefined : ago(session.lastActivityAt, t);
  const commitRename = (): void => {
    actions.renameSession(session.id, draft);
    enterMode('view');
  };
  const remove = async (): Promise<void> => {
    if (removingState.state) return;
    setRemoving(true);
    enterMode('view');
    setRemoveError('');
    const result = await actions.removeSession(session.id);
    setRemoving(false);
    if (result !== undefined) setRemoveError(result.error);
  };

  const body = line ?? (
    <span className={cn('flex w-full min-w-0 items-start', 'gap-3')}>
      <span className="relative shrink-0">
        <Avatar
          key={profileAvatarUrl ?? 'initials'}
          data-testid="session-avatar"
          aria-label={assistantKind ? avatarLabel : roleName}
          title={jobDetails ?? (assistantKind ? (wakeTitle ?? session.profile?.label) : session.profile?.label)}
          className={'size-10 rounded-full'}
        >
          {assistantKind && profileAvatarUrl ? <AvatarImage src={profileAvatarUrl} alt="" /> : null}
          <AvatarFallback className="bg-po-tint-green text-xs font-semibold text-po-green">
            {assistantKind ? avatarFallback : avatarInitials(roleName)}
          </AvatarFallback>
        </Avatar>
        {running || failed || jobDetails ? (
          <Dot
            tone={failed ? 'red' : jobDetails ? 'yellow' : 'green'}
            size="lg"
            className="absolute -right-0.5 -bottom-0.5 ring-2 ring-po-rail"
          />
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2 pointer-coarse:pr-7">
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="min-w-0 truncate text-base font-semibold text-po-hi" title={who ? roleName : undefined}>
              {who?.name ?? roleName}
            </span>
            {assistantKind && !who ? <span className="sr-only">{roleLabel}</span> : null}
          </span>
          {time ? (
            <span
              className={cn(
                'shrink-0 whitespace-nowrap text-sm font-normal transition-opacity group-focus-within:opacity-0 group-hover:opacity-0 motion-reduce:transition-none',
                waiting > 0 ? 'text-po-magenta' : 'text-po-dim',
              )}
            >
              {time}
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 flex-nowrap items-center gap-2 text-sm leading-snug font-normal">
          <span
            data-testid="session-status"
            className={cn(
              'min-w-0 flex-1',
              session.clock ? 'truncate whitespace-nowrap' : active ? 'line-clamp-2' : 'truncate',
            )}
          >
            {who ? (
              <span
                data-testid="session-role"
                title={who.role}
                className="inline-block max-w-[60%] truncate align-bottom font-medium text-po-text"
              >
                {who.role}
              </span>
            ) : showPersona && session.profile ? (
              <Avatar aria-hidden="true" className="mr-1 inline-flex size-4 rounded-full align-middle">
                {profileAvatarUrl ? <AvatarImage src={profileAvatarUrl} alt="" /> : null}
                <AvatarFallback className="bg-po-rail text-2xs font-semibold text-po-hi">
                  {avatarFallback}
                </AvatarFallback>
              </Avatar>
            ) : null}
            {showPersona && !who ? (
              // no-untranslated-jsx: ignore - Po is the product name.
              <span className="font-medium text-po-text">{session.profile?.label ?? 'Po'}</span>
            ) : null}
            <span className={statusTone}>
              {showPersona || who ? ' · ' : null}
              {session.clock ? (
                <LiveDuration label={session.clock.label} since={session.clock.since} className="whitespace-nowrap" />
              ) : (
                session.status
              )}
            </span>
            {audience ? <span className="text-po-dim"> · {audience}</span> : null}
          </span>
          {waiting > 0 ? (
            <>
              <NavTabBadge ask aria-hidden data-testid="session-awaiting-input">
                {waiting}
              </NavTabBadge>
              <span className="sr-only">
                {t('templateElegant.card.waitingForYou', ', {count} waiting for you', { count: waiting })}
              </span>
            </>
          ) : null}
        </span>
        {session.assistantOff ? (
          <span className="self-start rounded-full border border-po-border px-2 py-1 text-xs text-po-dim">
            {t('templateElegant.card.assistantOff', 'Assistant off')}
          </span>
        ) : null}
        {session.git && showBranch ? <ElegantBranch git={session.git} active={active} className="pt-0.5" /> : null}
        {session.voicePresence !== undefined ? (
          <span className="self-start pt-0.5">
            <VoicePresenceBadge presence={session.voicePresence} />
          </span>
        ) : null}
        {session.groups !== undefined && session.groups.length > 0 ? (
          <SessionGroupChips groups={session.groups} />
        ) : null}
        {error ? (
          <span data-testid="session-error" className="line-clamp-3 text-sm font-normal break-words text-po-red">
            {error}
          </span>
        ) : null}
      </span>
    </span>
  );

  const menuOpen = mode === 'menu';
  return (
    <>
      <div
        className="group relative"
        data-testid={`session-card-${session.id}`}
        data-active={active}
        data-nested={session.nested}
      >
        <Button
          variant="ghost"
          size="card"
          data-testid={`session-open-${session.id}`}
          onClick={() => actions.openSession(session.id)}
          title={
            jobDetails ??
            (session.ordinal >= 1 && session.ordinal <= 9
              ? t('templateElegant.card.pressToFocus', 'Press {key} to focus', { key: session.ordinal })
              : undefined)
          }
          className={tileClass}
        >
          {body}
          {jobDetails ? <span className="sr-only">{jobDetails}</span> : null}
        </Button>
        {mode === 'view' || menuOpen ? (
          <div
            className={`absolute right-2 transition-opacity ${line ? 'top-1' : 'top-2'} ${
              menuOpen
                ? 'opacity-100'
                : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100'
            }`}
          >
            <DropdownMenu
              open={menuOpen}
              onOpenChange={(next) => {
                const current = modeRef.current;
                enterMode(next ? 'menu' : current === 'menu' ? 'view' : current);
              }}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  data-testid={`session-menu-${session.id}`}
                  title={t('templateElegant.card.actions', 'Session actions')}
                  aria-label={t('templateElegant.card.actionsFor', '{name} actions', {
                    name: session.name || t('templateElegant.card.untitled', 'Untitled'),
                  })}
                  className="text-po-dim hover:text-po-hi [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                >
                  <KebabIcon className="h-3 w-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                data-testid={`session-menu-list-${session.id}`}
                onCloseAutoFocus={(event) => {
                  if (modeRef.current !== 'view') event.preventDefault();
                }}
              >
                <div className="flex items-center justify-between gap-3">
                  <DropdownMenuLabel className="flex items-center gap-2 py-2 text-base font-semibold text-po-hi">
                    {assistantKind ? <RoleIcon aria-hidden="true" className={cn('size-4', roleColor)} /> : null}
                    {roleLabel}
                  </DropdownMenuLabel>
                  {canChangeRole ? (
                    <DropdownMenuItem
                      className="text-po-blue"
                      data-testid={`session-change-role-${session.id}`}
                      disabled={roleBlocked}
                      aria-haspopup="dialog"
                      onSelect={() => {
                        enterMode('role');
                      }}
                    >
                      {t('templateElegant.card.change', 'Change')}
                    </DropdownMenuItem>
                  ) : null}
                </div>
                <DropdownMenuSeparator />
                {actions.renderSessionMenuItems(session.id)}
                {session.canInteract !== false ? (
                  <>
                    <DropdownMenuItem
                      data-testid={`session-rename-${session.id}`}
                      onSelect={() => {
                        setDraft(session.name);
                        enterMode('rename');
                      }}
                    >
                      {t('templateElegant.card.rename', 'Rename')}
                    </DropdownMenuItem>
                    {actions.openMoveSession && session.move ? (
                      <DropdownMenuItem
                        data-testid={`session-move-${session.id}`}
                        disabled={session.restarting || session.move.blocked}
                        onSelect={() => actions.openMoveSession!(session.id)}
                      >
                        {t('templateElegant.card.move', 'Move to workspace…')}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem
                      data-testid={`session-restart-${session.id}`}
                      disabled={session.restarting || session.restartBlocked === true}
                      onSelect={() => actions.restartSession(session.id)}
                    >
                      {t('templateElegant.card.restart', 'Restart')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      data-testid={`session-stop-${session.id}`}
                      onSelect={() => enterMode('confirm')}
                    >
                      {t('templateElegant.card.remove', 'Remove')}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
        <Dialog
          open={session.canInteract !== false && mode === 'rename'}
          onOpenChange={(next) => !next && enterMode('view')}
        >
          <DialogContent width="sm" data-testid={`session-rename-dialog-${session.id}`} aria-describedby={undefined}>
            <DialogHeader>
              <DialogTitle>{t('templateElegant.card.renameTitle', 'Rename session')}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <form
                className="flex flex-col gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  commitRename();
                }}
              >
                <Input
                  data-testid={`session-name-input-${session.id}`}
                  aria-label={t('templateElegant.card.sessionName', 'Session name')}
                  value={draft}
                  autoFocus
                  onChange={(event) => setDraft(event.target.value)}
                />
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    data-testid={`session-rename-cancel-${session.id}`}
                    onClick={() => enterMode('view')}
                  >
                    {t('templateElegant.card.cancel', 'Cancel')}
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    data-testid={`session-rename-confirm-${session.id}`}
                    disabled={draft.trim() === ''}
                  >
                    {t('templateElegant.card.renameConfirm', 'Rename')}
                  </Button>
                </DialogFooter>
              </form>
            </DialogBody>
          </DialogContent>
        </Dialog>
        <Dialog
          open={session.canInteract !== false && mode === 'confirm'}
          onOpenChange={(next) => !next && enterMode('view')}
        >
          <DialogContent width="sm" data-testid={`session-stop-dialog-${session.id}`} aria-describedby={undefined}>
            <DialogHeader>
              <DialogTitle>{t('templateElegant.card.removeTitle', 'Remove session')}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {richText(
                  t(
                    'templateElegant.card.removeDescription',
                    'This stops {name} and removes it from the list. Anything it is running ends now. You can restore it for 7 days.',
                  ),
                  {
                    name: (
                      <span className="font-semibold text-po-hi">
                        {session.name || t('templateElegant.card.untitled', 'Untitled')}
                      </span>
                    ),
                  },
                )}
              </DialogDescription>
              <DialogFooter>
                <Button
                  variant="outline"
                  size="md"
                  data-testid={`session-stop-cancel-${session.id}`}
                  autoFocus
                  onClick={() => enterMode('view')}
                >
                  {t('templateElegant.card.cancel', 'Cancel')}
                </Button>
                <Button
                  variant="danger"
                  size="md"
                  data-testid={`session-stop-confirm-${session.id}`}
                  onClick={() => void remove()}
                >
                  {t('templateElegant.card.removeConfirm', 'Remove')}
                </Button>
              </DialogFooter>
            </DialogBody>
          </DialogContent>
        </Dialog>
        {canChangeRole && mode === 'role' ? (
          <ElegantCoordinatorRole
            name={roleName}
            coordinator={!!session.coordinator}
            assistant={!!session.assistant}
            blocked={roleBlocked}
            close={() => enterMode('view')}
            review={(role) => {
              setSelectedRole(role);
              enterMode(role === 'coordinator' ? 'promote' : 'demote');
            }}
          />
        ) : null}
        {canChangeRole && !roleBlocked && (mode === 'promote' || mode === 'demote') ? (
          <Dialog open onOpenChange={(next) => !next && enterMode('view')}>
            <DialogContent width="sm" data-testid={`session-${mode}-dialog-${session.id}`}>
              <DialogHeader>
                <DialogTitle>
                  {t('templateElegant.card.reviewRole', 'Review role change for {name}', { name: roleName })}
                </DialogTitle>
              </DialogHeader>
              <CoordinatorRoleReview
                sessionId={session.id}
                name={roleName}
                workspaceName={coordinates ?? ''}
                promote={mode === 'promote'}
                assistant={selectedRole !== 'session'}
                write={async (expected) =>
                  actions.setSessionRole?.(session.id, mode === 'promote', expected, selectedRole !== 'session')
                }
                close={() => enterMode('view')}
              />
            </DialogContent>
          </Dialog>
        ) : null}
      </div>
      {session.pendingSetups.map((setup) => (
        <ElegantPendingSetup key={`setup:${setup.id}`} sessionId={session.id} setup={setup} actions={actions} />
      ))}
    </>
  );
});
