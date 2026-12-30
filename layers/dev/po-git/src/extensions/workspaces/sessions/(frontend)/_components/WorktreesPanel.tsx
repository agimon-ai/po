import { t, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  BranchIcon,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  EmptyState,
  Spinner,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { WorktreeView } from '../../../../../types/webWorktrees';
import { requestWorktreeClose, worktreeActivity } from '../_lib/worktreesActivityStore';
import { WorktreeCreateForm } from '../fill/_components/WorktreeCreateDialog';

export function worktreesTab(): TransientTab {
  return { id: 'git-worktrees', label: t('git.tab.worktrees', 'worktrees'), panel: WorktreesPanel };
}
export function WorktreesPanel(props: WebPluginSlotProps) {
  const session = useStore(worktreeActivity.store, (state) => worktreeActivity.select(state, props.sessionId));
  const [creating, setCreating] = useState(session.errorTarget?.action === 'create');
  const [requestedBranch, setRequestedBranch] = useState<string>();
  const sawPending = useRef(false);
  useEffect(() => {
    if (!requestedBranch) return;
    if (
      session.worktrees.some((w) => w.branch === requestedBranch) ||
      (sawPending.current && session.pending === undefined)
    ) {
      setRequestedBranch(undefined);
    } else if (session.pending !== undefined) {
      sawPending.current = true;
    }
  }, [requestedBranch, session.pending, session.worktrees]);
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <WorktreesPanelView
        worktrees={session.worktrees}
        pending={session.pending}
        startingBranch={
          session.pending === undefined || session.worktrees.some((w) => w.branch === requestedBranch)
            ? undefined
            : requestedBranch
        }
        error={session.errorTarget?.action === 'create' && creating ? undefined : session.error}
        closeErrorId={session.errorTarget?.action === 'close' ? session.errorTarget.id : undefined}
        onNew={() => setCreating(true)}
        onClose={props.sessionId === null ? undefined : (id) => requestWorktreeClose(props.sessionId!, id)}
        onOpen={props.openSession}
        form={
          creating ? (
            <WorktreeCreateForm
              {...props}
              onCancel={() => setCreating(false)}
              onCreated={() => setCreating(false)}
              onRequested={(branch) => {
                sawPending.current = false;
                setRequestedBranch(branch);
              }}
            />
          ) : undefined
        }
      />
    </div>
  );
}
export function WorktreesPanelView({
  worktrees,
  pending,
  error,
  closeErrorId,
  onNew,
  onClose,
  onOpen,
  form,
  startingIds = [],
  startingBranch,
  initialConfirmId,
}: {
  worktrees: WorktreeView[];
  pending?: string;
  error?: string;
  closeErrorId?: string;
  onNew?: () => void;
  onClose?: (id: string) => void;
  /** Opens a worktree's live session; rows without one never show it. */
  onOpen?: (sessionId: string) => void;
  form?: ReactNode;
  startingIds?: string[];
  startingBranch?: string;
  /** Opens the close confirmation for this worktree on first render; for previews. */
  initialConfirmId?: string;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState<WorktreeView | undefined>(() =>
    worktrees.find((w) => w.id === initialConfirmId),
  );
  const groups = [worktrees.filter((w) => !w.orphaned && !w.unowned), worktrees.filter((w) => w.orphaned || w.unowned)];
  const empty = worktrees.length === 0 && !startingBranch;
  return (
    <div data-testid="git-worktrees-panel" className="rounded-lg border border-po-border-soft bg-po-panel p-5">
      <header className="flex items-center justify-between gap-4 border-b border-po-border-soft pb-4">
        <h2 className="text-lg font-semibold text-po-hi">{t('git.ui.worktrees', 'Worktrees')}</h2>
        <span data-testid="git-worktrees-count" className="sr-only">
          {worktrees.length === 0
            ? t('git.ui.noneYet', 'none yet')
            : t('git.worktree.openCount', '{count} open', { count: worktrees.length })}
        </span>
        {/* While empty, the card below offers the one create step instead. */}
        {!empty && (
          <Button variant="outline" size="sm" onClick={onNew}>
            {t('git.ui.newWorktree', 'New worktree')}
          </Button>
        )}
      </header>
      {form}
      {/* The starting row already says it; the hub's label arrives lowercase, so raise its first letter. */}
      {pending && !startingBranch && (
        <p data-testid="git-worktree-pending" className="flex items-center gap-2 pt-3 text-sm text-po-dim">
          <Spinner className="size-3" label={pending} />
          <span className="inline-block first-letter:uppercase">{pending}</span>
        </p>
      )}
      {error && (!closeErrorId || !worktrees.some((w) => w.id === closeErrorId)) && (
        <p role="alert" data-testid="git-worktree-error" className="text-sm text-po-red">
          {error}
        </p>
      )}
      {empty ? (
        <EmptyState
          data-testid="git-worktrees-empty"
          surface="plain"
          className="py-10"
          icon={<BranchIcon />}
          title={t('git.ui.noWorktreesYet', 'No worktrees yet')}
          description={t(
            'git.ui.aWorktreeGivesABranchItsOwnCheckoutAndASessionNestedUnderThisOne',
            'A worktree gives a branch its own checkout and a session nested under this one.',
          )}
          action={onNew && !form ? { label: t('git.ui.newWorktree', 'New worktree'), onAction: onNew } : undefined}
        />
      ) : (
        <div data-testid="git-worktrees-list">
          {groups.map(
            (group, i) =>
              (group.length > 0 || (i === 0 && startingBranch)) && (
                <section key={i}>
                  <h3 className="flex items-center gap-2 pt-5 text-lg font-semibold text-po-hi">
                    {i === 0 ? t('git.ui.working', 'Working') : t('git.ui.needsALook', 'Needs a look')}{' '}
                    <span className="text-sm font-normal text-po-dim">
                      {group.length + (i === 0 && startingBranch ? 1 : 0)} {t('git.ui.open', 'open')}
                    </span>
                  </h3>
                  {i === 1 && (
                    <p className="pt-2 text-sm leading-relaxed text-po-dim">
                      {group.length === 1
                        ? t(
                            'git.worktree.needsCleanupOne',
                            'One worktree needs cleanup: its folder is missing or its session has ended.',
                          )
                        : t(
                            'git.worktree.needsCleanup',
                            '{count} worktrees need cleanup: their folder is missing or their session has ended.',
                            { count: group.length },
                          )}
                    </p>
                  )}
                  {i === 0 && startingBranch && (
                    <div
                      data-testid="git-worktree-starting"
                      className="flex min-w-0 flex-col gap-2 border-b border-po-border-soft py-4"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <Spinner
                          className="size-3 shrink-0 text-po-dim"
                          label={t('git.ui.startingSession', 'Starting session')}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-base font-medium text-po-hi">
                          {startingBranch}
                        </span>
                      </div>
                      <p className="pl-4 text-sm text-po-dim">
                        {t('git.ui.startingSessionPending', 'Starting session...')}
                      </p>
                    </div>
                  )}
                  {group.map((w) => (
                    <WorktreeRow
                      key={w.id}
                      worktree={w}
                      starting={
                        startingIds.includes(w.id) ||
                        (!!pending?.includes('starting') && w.sessionId === null && !w.orphaned && !w.unowned)
                      }
                      disabled={!!pending || !onClose}
                      onClose={() => setConfirming(w)}
                      onOpen={onOpen && w.sessionId !== null ? () => onOpen(w.sessionId!) : undefined}
                      error={closeErrorId === w.id ? error : undefined}
                    />
                  ))}
                </section>
              ),
          )}
        </div>
      )}
      <Dialog open={confirming !== undefined} onOpenChange={(open) => !open && setConfirming(undefined)}>
        <DialogContent width="sm" data-testid="git-worktree-close-dialog">
          <DialogHeader>
            <DialogTitle className="truncate font-mono text-lg">
              {t('git.worktree.closeTitle', 'Close {branch}?', { branch: confirming?.branch ?? '' })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t(
                'git.worktree.closeDetail',
                'Its session stops and the checkout at {path} is removed. The branch stays. Po will not close a checkout with uncommitted changes.',
                { path: confirming?.path ?? '' },
              )}
            </DialogDescription>
          </DialogBody>
          <DialogFooter variant="bar">
            <span />
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => setConfirming(undefined)}>
                {t('git.ui.cancel', 'Cancel')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                data-testid="git-worktree-close-confirm"
                onClick={() => {
                  if (confirming) onClose?.(confirming.id);
                  setConfirming(undefined);
                }}
              >
                {t('git.ui.closeWorktree', 'Close worktree')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
export function WorktreeBadge({ worktree }: { worktree: WorktreeView }) {
  const t = useT();
  if (worktree.orphaned)
    return (
      <Badge tone="yellow" size="xs">
        {t('git.ui.orphaned', 'Orphaned')}
      </Badge>
    );
  if (worktree.unowned)
    return (
      <StatusBadge tone="info" size="xs">
        {t('git.ui.unowned', 'Unowned')}
      </StatusBadge>
    );
  return null;
}

export function WorktreeRow({
  worktree,
  compact = false,
  starting = false,
  error,
  disabled = false,
  onClose,
  onOpen,
}: {
  worktree: WorktreeView;
  compact?: boolean;
  starting?: boolean;
  error?: string;
  disabled?: boolean;
  onClose?: () => void;
  onOpen?: () => void;
}) {
  const t = useT();
  return (
    <div
      data-testid={`git-worktree-${worktree.id}`}
      className={
        compact ? 'flex min-w-0 flex-col gap-1 py-2' : 'flex min-w-0 flex-col gap-2 border-b border-po-border-soft py-4'
      }
    >
      <div className="flex min-w-0 items-center gap-2">
        {starting ? (
          <Spinner className="size-3 shrink-0 text-po-dim" label={t('git.ui.startingSession', 'Starting session')} />
        ) : (
          <Dot size="md" tone={worktree.orphaned ? 'yellow' : worktree.unowned ? 'blue' : 'green'} />
        )}
        <span title={worktree.branch} className="min-w-0 flex-1 truncate font-mono text-base font-medium text-po-hi">
          {worktree.branch}
        </span>
        <WorktreeBadge worktree={worktree} />
        {!compact && onOpen && (
          <Button variant="ghost" size="sm" onClick={onOpen} data-testid={`git-worktree-open-${worktree.id}`}>
            {t('git.ui.openAction', 'Open')}
          </Button>
        )}
        {!compact && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            disabled={starting || disabled}
            data-testid={`git-worktree-close-${worktree.id}`}
            aria-label={t('git.worktree.closeBranch', 'Close {branch}', { branch: worktree.branch })}
          >
            {t('git.ui.close', 'Close')}
          </Button>
        )}
      </div>
      {!compact && (
        <p className="truncate pl-4 font-mono text-sm text-po-dim" title={worktree.path}>
          {worktree.path}
        </p>
      )}
      {starting && (
        <p className="pl-4 text-sm text-po-dim">{t('git.ui.startingSessionPending', 'Starting session...')}</p>
      )}
      {!compact && (worktree.orphaned || worktree.unowned) && (
        <p className="pl-4 text-sm text-po-dim first-letter:uppercase">
          {worktree.orphaned
            ? t('git.worktree.folderMissing', 'its folder is missing')
            : t('git.worktree.sessionEnded', 'its session has ended')}
        </p>
      )}
      {error && (
        <div className="flex flex-wrap items-center gap-2 pl-4">
          <p role="alert" data-testid="git-worktree-error" className="text-sm text-po-red">
            {error}
          </p>
          {/* A refused close usually means uncommitted work; its session is where to commit or discard it. */}
          {onOpen && (
            <Button variant="outline" size="sm" onClick={onOpen} data-testid={`git-worktree-error-open-${worktree.id}`}>
              {t('git.ui.openSession', 'Open session')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
