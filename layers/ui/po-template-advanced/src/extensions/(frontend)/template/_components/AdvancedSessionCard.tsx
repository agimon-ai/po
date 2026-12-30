import { useT, type WebTemplateRailActions, type WebTemplateRailSession } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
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
  DropdownMenuTrigger,
  FolderIcon,
  AgentAvatar,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  Input,
  KebabIcon,
  LiveDuration,
  NavTabBadge,
  NetworkIcon,
  SparkleIcon,
} from '@agimon-ai/po-web-components';
import { useDashboardState } from '@agimon-ai/po-web-dashboard';
import { CoordinatorRoleReview, SessionGroupChips, VoicePresenceBadge } from '@agimon-ai/po-web-dashboard/views';
import { memo, useRef, type ReactNode } from 'react';

import { richText } from '../_lib/richText';
import { AdvancedPendingSetup } from './AdvancedPendingSetup';

/**
 * What the card is doing besides showing its session: nothing, showing its
 * action menu, taking a new name, or asking before a remove.
 */
type CardMode = 'view' | 'menu' | 'rename' | 'confirm' | 'promote' | 'demote';

type CardProps = {
  session: WebTemplateRailSession;
  actions: WebTemplateRailActions;
  /** The Sessions view names the workspace on each card, since no heading does. */
  workspaceName?: string;
  /** Scope label; also present for a coordinator whose role cannot be changed. */
  coordinates?: string;
  coordinatorEligible?: boolean;
  /** The current coordinator replaced by a promotion. */
  coordinator?: string;
  /** No session menu: the host cannot rename, regroup, restart or remove its sessions. */
  readOnly?: boolean;
  /** Drawn in place of the card's own copy when it is one line of another session's work. */
  line?: ReactNode;
};

function sameCardProps(left: CardProps, right: CardProps): boolean {
  return (
    left.session === right.session &&
    left.actions === right.actions &&
    left.workspaceName === right.workspaceName &&
    left.coordinates === right.coordinates &&
    left.coordinatorEligible === right.coordinatorEligible &&
    left.coordinator === right.coordinator &&
    left.readOnly === right.readOnly &&
    left.line === right.line
  );
}

/** The rose count of things waiting on the person; a host without the count still marks a waiting card as one. */
function WaitingBadge({ session, className }: { session: WebTemplateRailSession; className: string }) {
  const t = useT();
  const count = session.waitingCount ?? (session.awaitingInput ? 1 : 0);
  if (count <= 0) return null;
  return (
    <>
      <NavTabBadge ask aria-hidden data-testid="session-awaiting-input" className={className}>
        {count}
      </NavTabBadge>
      <span className="sr-only">
        {t('templateAdvanced.card.waitingForYou', ', {count} waiting for you', { count })}
      </span>
    </>
  );
}
export const AdvancedSessionCard = memo(function AdvancedSessionCard({
  session,
  actions,
  workspaceName,
  coordinates,
  coordinatorEligible = false,
  readOnly = false,
  line,
}: CardProps) {
  const t = useT();
  const key = `rail/session/${session.id}`;
  const [mode, setMode] = useDashboardState<CardMode>(`${key}/mode`, 'view');
  const [draft, setDraft] = useDashboardState(`${key}/draft`, '');
  const [removeError, setRemoveError] = useDashboardState(`${key}/error`, '');
  const [, setRemoving, removingState] = useDashboardState(`${key}/removing`, false);
  // Read when the menu closes: a choice that moved the card into another mode
  // keeps the focus it took, rather than handing it back to the kebab. The
  // menu's close-focus handler runs before React re-renders the card, so the
  // ref is written by the event that changes the mode, never during render.
  const modeRef = useRef(mode);
  const enterMode = (next: CardMode): void => {
    modeRef.current = next;
    setMode(next);
  };
  const { active } = session;
  const error = removeError || session.error;
  const roleName = session.name || t('templateAdvanced.card.untitled', 'Untitled');
  const canChangeRole =
    session.canInteract !== false &&
    actions.setSessionRole !== undefined &&
    coordinatorEligible &&
    session.coordinatorEligible === true &&
    coordinates !== undefined;

  const cardClass = cn(
    'rounded-lg border',
    line ? 'px-2 py-1' : 'px-3 py-3',
    active ? 'border-po-edge-green bg-po-tint-green hover:bg-po-tint-green' : 'border-transparent hover:bg-po-panel',
  );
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

  const failed = session.status.startsWith('failed') || session.status.includes(' failed');
  const running = session.status.startsWith('running');
  const status = (
    <span
      className={`flex min-w-0 items-start gap-1.5 text-sm leading-snug ${
        failed ? 'text-po-red' : running ? 'text-po-yellow' : active ? 'text-po-text' : 'text-po-dim'
      }`}
    >
      {running ? (
        // A static dot, not a spinner: an endless spin per running session keeps the page repainting.
        <span aria-hidden className="mx-0.5 mt-1 size-2 shrink-0 rounded-full bg-current" />
      ) : failed ? (
        <AlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      ) : null}
      {session.clock ? (
        <LiveDuration
          data-testid="session-status"
          className={active ? 'line-clamp-2' : 'truncate'}
          label={session.clock.label}
          since={session.clock.since}
        />
      ) : (
        <span data-testid="session-status" className={active ? 'line-clamp-2' : 'truncate'}>
          {session.status}
        </span>
      )}
    </span>
  );

  const heading = (
    <span className="flex min-w-0 items-start gap-2">
      <span
        className="min-w-0 flex-1 text-base font-semibold break-words text-po-hi"
        title={session.identity ? roleName : undefined}
      >
        {session.identity?.name ?? roleName}
      </span>
      {(session.waitingCount ?? (session.awaitingInput ? 1 : 0)) > 0 ? (
        // The count takes the shortcut chip's place and hides for the menu the same way.
        <WaitingBadge
          session={session}
          className="mt-0.5 shrink-0 transition-opacity group-focus-within:opacity-0 group-hover:opacity-0"
        />
      ) : session.ordinal >= 1 && session.ordinal <= 9 ? (
        <span
          title={t('templateAdvanced.card.pressToFocus', 'press {key} to focus', { key: session.ordinal })}
          className="grid size-5 shrink-0 place-items-center rounded-full bg-po-panel text-2xs text-po-dim transition-opacity group-focus-within:opacity-0 group-hover:opacity-0"
        >
          {session.ordinal}
        </span>
      ) : null}
    </span>
  );

  const body = line ?? (
    <>
      {heading}
      {/* The avatar trails the detail lines, so every card keeps one text edge with or without it. */}
      <span className="flex w-full min-w-0 items-end gap-2">
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          {session.identity ? (
            <span data-testid="session-role" title={session.identity.role} className="truncate text-sm text-po-text">
              {session.identity.role}
            </span>
          ) : null}
          {status}
          {workspaceName ? (
            <span data-testid="session-workspace" className="flex min-w-0 items-center gap-1.5 text-sm text-po-dim">
              <FolderIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">{workspaceName}</span>
            </span>
          ) : null}
          {session.git ? (
            <span data-testid="session-branch" className="flex min-w-0 items-center gap-1.5 text-sm text-po-dim">
              <BranchIcon className={`size-3.5 shrink-0 ${active ? 'text-po-green' : ''}`} />
              <span className="truncate font-mono">{session.git.branch}</span>
              {session.git.dirty ? (
                <span className="shrink-0 text-po-yellow">{t('templateAdvanced.card.modified', 'modified')}</span>
              ) : null}
            </span>
          ) : null}
        </span>
        {session.assistant === true || session.coordinator === true ? (
          <span
            data-testid="session-avatar"
            title={session.identity?.name ?? session.profile?.label ?? roleName}
            className="shrink-0"
          >
            <AgentAvatar
              name={session.identity?.name ?? session.profile?.label ?? roleName}
              {...(session.profile?.avatarUrl ? { image: session.profile.avatarUrl } : {})}
              assistant={session.assistant === true}
              coordinator={session.coordinator === true}
              dormant={session.dormant === true}
            />
          </span>
        ) : session.profile ? (
          <Avatar
            data-testid="session-avatar"
            aria-label={session.profile.label}
            title={session.profile.label}
            className="size-8 shrink-0 rounded-full"
          >
            {session.profile.avatarUrl ? <AvatarImage src={session.profile.avatarUrl} alt="" /> : null}
            <AvatarFallback className="bg-po-tint-green text-xs font-semibold text-po-green">
              {session.profile.initials}
            </AvatarFallback>
          </Avatar>
        ) : null}
      </span>
      {session.voicePresence !== undefined ? (
        <span className="flex items-center justify-end">
          <VoicePresenceBadge presence={session.voicePresence} />
        </span>
      ) : null}
      {session.groups !== undefined && session.groups.length > 0 ? <SessionGroupChips groups={session.groups} /> : null}
      {error ? (
        <span data-testid="session-error" className="line-clamp-3 text-sm break-words text-po-red">
          {error}
        </span>
      ) : null}
    </>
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
          className={cardClass}
        >
          {body}
        </Button>
        {!readOnly && (mode === 'view' || menuOpen) ? (
          <div
            className={`absolute right-2 transition-opacity ${line ? 'top-0.5' : 'top-2'} ${
              menuOpen
                ? 'opacity-100'
                : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100'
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
                  title={t('templateAdvanced.card.actions', 'session actions')}
                  className={
                    active
                      ? 'text-po-dim hover:bg-po-tint-green hover:text-po-hi data-[state=open]:bg-po-tint-green data-[state=open]:text-po-hi [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11'
                      : 'text-po-faint hover:bg-po-deep hover:text-po-hi data-[state=open]:bg-po-deep data-[state=open]:text-po-hi [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11'
                  }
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
                {session.coordinator || session.assistant || canChangeRole ? (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <DropdownMenuLabel className="flex items-center gap-2 py-2 text-base font-semibold text-po-hi">
                        {session.coordinator ? (
                          <NetworkIcon aria-hidden className="size-4 text-po-green" />
                        ) : session.assistant ? (
                          <SparkleIcon aria-hidden className="size-4 text-po-violet" />
                        ) : null}
                        {session.coordinator
                          ? t('templateAdvanced.card.coordinatorBadge', 'Coordinator')
                          : session.assistant
                            ? t('templateAdvanced.card.assistantBadge', 'Assistant')
                            : t('templateAdvanced.card.sessionBadge', 'Session')}
                      </DropdownMenuLabel>
                      {canChangeRole ? (
                        <DropdownMenuItem
                          className="text-po-blue"
                          data-testid={`session-make-${session.coordinator ? 'regular' : 'coordinator'}-${session.id}`}
                          disabled={session.restartBlocked === true || session.restarting}
                          aria-haspopup="dialog"
                          onSelect={() => enterMode(session.coordinator ? 'demote' : 'promote')}
                        >
                          {t('templateAdvanced.card.change', 'Change')}
                        </DropdownMenuItem>
                      ) : null}
                    </div>
                    {session.coordinator && coordinates ? (
                      <DropdownMenuLabel className="text-sm text-po-dim">
                        {t('templateAdvanced.card.coordinates', 'Coordinates {workspace}', { workspace: coordinates })}
                      </DropdownMenuLabel>
                    ) : null}
                    <DropdownMenuSeparator />
                  </>
                ) : null}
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
                      {t('templateAdvanced.card.rename', 'Rename')}
                    </DropdownMenuItem>
                    {actions.openMoveSession && session.move ? (
                      <DropdownMenuItem
                        data-testid={`session-move-${session.id}`}
                        disabled={session.restarting || session.move.blocked}
                        onSelect={() => actions.openMoveSession!(session.id)}
                      >
                        {t('templateAdvanced.card.move', 'Move to workspace…')}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem
                      data-testid={`session-restart-${session.id}`}
                      disabled={session.restarting || session.restartBlocked === true}
                      onSelect={() => actions.restartSession(session.id)}
                    >
                      {t('templateAdvanced.card.restart', 'Restart')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      data-testid={`session-stop-${session.id}`}
                      onSelect={() => enterMode('confirm')}
                    >
                      {t('templateAdvanced.card.remove', 'Remove')}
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
              <DialogTitle>{t('templateAdvanced.card.renameTitle', 'rename session')}</DialogTitle>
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
                  aria-label={t('templateAdvanced.card.sessionName', 'session name')}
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
                    {t('templateAdvanced.card.cancelLower', 'cancel')}
                  </Button>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    data-testid={`session-rename-confirm-${session.id}`}
                    disabled={draft.trim() === ''}
                  >
                    {t('templateAdvanced.card.renameConfirm', 'rename')}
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
              <DialogTitle>{t('templateAdvanced.card.removeTitle', 'remove session')}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {richText(
                  t(
                    'templateAdvanced.card.removeDescription',
                    'this stops {name} and removes it from the rail. anything it is running ends now. you can restore it for 7 days.',
                  ),
                  {
                    name: (
                      <span className="font-semibold text-po-hi">
                        {session.name || t('templateAdvanced.card.untitledLower', 'untitled')}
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
                  {t('templateAdvanced.card.cancelLower', 'cancel')}
                </Button>
                <Button
                  variant="danger"
                  size="md"
                  data-testid={`session-stop-confirm-${session.id}`}
                  onClick={() => void remove()}
                >
                  {t('templateAdvanced.card.removeConfirm', 'remove')}
                </Button>
              </DialogFooter>
            </DialogBody>
          </DialogContent>
        </Dialog>
        {mode === 'promote' || mode === 'demote' ? (
          <Dialog open={session.canInteract !== false} onOpenChange={(next) => !next && enterMode('view')}>
            <DialogContent width="sm" data-testid={`session-${mode}-dialog-${session.id}`}>
              <DialogHeader>
                <DialogTitle>
                  {mode === 'promote'
                    ? t('templateAdvanced.card.assignCoordinator', 'Assign {name} as coordinator', { name: roleName })
                    : t('templateAdvanced.card.removeCoordinator', 'Remove {name} as coordinator', { name: roleName })}
                </DialogTitle>
              </DialogHeader>
              <CoordinatorRoleReview
                sessionId={session.id}
                name={roleName}
                workspaceName={coordinates ?? ''}
                promote={mode === 'promote'}
                write={async (expected) => actions.setSessionRole?.(session.id, mode === 'promote', expected)}
                close={() => enterMode('view')}
              />
            </DialogContent>
          </Dialog>
        ) : null}
      </div>
      {session.pendingSetups.map((setup) => (
        <AdvancedPendingSetup key={`setup:${setup.id}`} sessionId={session.id} setup={setup} actions={actions} />
      ))}
    </>
  );
}, sameCardProps);
