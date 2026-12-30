import { useT } from '@agimon-ai/po-core/web';
import {
  BranchIcon,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  RefreshIcon,
  Spinner,
  StatusBadge,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { GitChangesView, GitSyncAction, GitSyncErrorTarget } from '../../../../../types/gitReview';
import { suggestedSyncAction, upstreamSummary } from '../_lib/gitReviewView';

export interface GitSyncBarProps {
  /** Use an outline suggestion when review sending owns the primary action. */
  secondary?: boolean;
  /** Absent until the hub has reported this session's checkout. */
  changes?: GitChangesView;
  /** Short sha the review diff starts from. */
  mergeBase?: string;
  /** Label of the command the hub is running. */
  pending?: string;
  error?: string;
  errorTarget?: GitSyncErrorTarget;
  onSync: (action: GitSyncAction) => void;
  onForcePush: () => void;
  onAskAgent: () => void;
  onDismissError: () => void;
  /** Opens a conflicted file's diff; without it the paths are plain text. */
  onPickConflict?: (path: string) => void;
  /** Asks Po to commit or stash when uncommitted changes refused a pull or rebase. */
  onAskToCommit?: () => void;
  /** Opens the workspace's Git remote settings; absent when the host has no settings route. */
  onOpenSettings?: () => void;
  /** Rereads the changes on demand. */
  onRefresh?: () => void;
}

export function GitSyncBar({ secondary = false, ...props }: GitSyncBarProps) {
  const t = useT();
  const [confirmAbort, setConfirmAbort] = useState(false);
  const c = props.changes;
  const paused = c?.rebase !== undefined;
  const busy = props.pending !== undefined;
  const rejected = props.errorTarget?.action === 'push' && props.errorTarget.forceRequired;
  const code = props.errorTarget?.code;
  const suggested = suggestedSyncAction(c);
  const upstream = upstreamSummary(t, c?.upstream);
  const baseLabel =
    c?.base === undefined ? (
      t('git.ui.uncommittedChanges', 'Uncommitted changes')
    ) : (
      <>
        {t('git.ui.vs', 'vs')} <span className="font-mono">{c.base}</span>
      </>
    );
  return (
    <div data-testid="git-sync-bar" className="flex flex-col gap-3 border-b border-po-border-soft p-4">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <BranchIcon className="h-4 w-4 text-po-dim" />
        <span data-testid="git-review-branch" className="font-mono text-base font-semibold text-po-hi">
          {c?.branch ??
            (c?.rebase?.branch === undefined
              ? t('git.ui.detachedHEAD', 'Detached HEAD')
              : t('git.ui.rebasingBranch', 'Rebasing {branch}', { branch: c.rebase.branch }))}
        </span>
        {props.mergeBase ? (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger data-testid="git-review-base" className="cursor-help text-po-dim">
                {baseLabel}
              </TooltipTrigger>
              <TooltipContent>
                {t('git.ui.fromLabel', 'from')} <span className="font-mono">{props.mergeBase}</span>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          <span className="text-po-dim">{baseLabel}</span>
        )}
        {c === undefined ? null : (
          <span data-testid="git-review-totals" className="contents">
            <span className="text-po-green">+{c?.added}</span>
            <span className="text-po-red">-{c?.removed}</span>
            <span className="text-po-dim">
              {c?.files}
              {c?.truncated ? '+' : ''} {c?.files === 1 ? t('git.ui.file', 'file') : t('git.ui.files', 'files')}
            </span>
          </span>
        )}
        <span className="flex-1" />
        <span className="text-po-dim">
          {c?.rebase?.branch !== undefined && c.branch === undefined ? null : c?.branch === undefined ? (
            t('git.ui.noBranchCheckedOut', 'No branch checked out')
          ) : c.upstream === undefined || !upstream.endsWith(c.upstream.ref) ? (
            upstream
          ) : (
            <>
              {upstream.slice(0, -c.upstream.ref.length)}
              <span className="font-mono">{c.upstream.ref}</span>
            </>
          )}
        </span>
        <div className="flex gap-1.5">
          {props.onRefresh ? (
            <Button
              size="icon"
              className="h-7 w-7"
              variant="ghost"
              data-testid="git-sync-refresh"
              aria-label={t('git.ui.refreshChanges', 'Refresh changes')}
              title={t('git.ui.refreshChanges', 'Refresh changes')}
              disabled={busy}
              onClick={props.onRefresh}
            >
              <RefreshIcon className="size-4" />
            </Button>
          ) : null}
          {(['pull', 'push', 'rebase'] as const).map((action) => (
            <Button
              key={action}
              data-testid={`git-sync-${action}`}
              size="sm"
              variant={
                !busy && !paused && !rejected && !props.error && c?.branch !== undefined && suggested === action
                  ? secondary
                    ? 'outline'
                    : 'primary'
                  : 'ghost'
              }
              disabled={
                busy ||
                paused ||
                c?.branch === undefined ||
                (action === 'pull' && c?.upstream === undefined) ||
                (action === 'rebase' && c?.base === undefined)
              }
              onClick={() => props.onSync(action)}
            >
              {action === 'pull'
                ? t('git.ui.pull', 'Pull')
                : action === 'push'
                  ? t('git.ui.push', 'Push')
                  : t('git.ui.rebase', 'Rebase')}
            </Button>
          ))}
        </div>
      </div>
      {busy && (
        <div data-testid="git-sync-pending" className="flex items-center gap-2 text-sm text-po-dim">
          <Spinner className="h-4 w-4 text-po-dim" label={props.pending} />
          {props.pending}
        </div>
      )}
      {rejected ? (
        <div
          role="alert"
          data-testid="git-push-force-confirm"
          className="flex flex-wrap items-center gap-3 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3"
        >
          <span className="flex-1 text-base text-po-text">
            {t('git.ui.originHasCommitsYouHaveNotPulledYet', 'origin has commits you have not pulled yet.')}
          </span>
          {c?.upstream === undefined ? null : (
            <Button
              size="sm"
              variant={secondary ? 'outline' : 'primary'}
              data-testid="git-push-rejected-pull"
              disabled={busy}
              onClick={() => {
                props.onDismissError();
                props.onSync('pull');
              }}
            >
              {t('git.ui.pullFirst', 'Pull first')}
            </Button>
          )}
          <Button
            size="sm"
            variant="danger-outline"
            data-testid="git-push-force"
            disabled={busy}
            onClick={props.onForcePush}
          >
            {t('git.ui.forcePushWithLease', 'Force push with lease')}
          </Button>
          <Button size="sm" variant="ghost" data-testid="git-push-force-cancel" onClick={props.onDismissError}>
            {t('git.ui.notNow', 'Not now')}
          </Button>
        </div>
      ) : (
        props.error && (
          <div
            role="alert"
            data-testid="git-sync-error"
            className="flex flex-wrap items-center gap-3 rounded-md border border-po-edge-red bg-po-tint-red p-3 text-base text-po-red"
          >
            <span className="flex-1">{props.error}</span>
            {code === 'worktree_dirty' && props.onAskToCommit ? (
              <Button size="sm" variant="outline" data-testid="git-sync-ask-commit" onClick={props.onAskToCommit}>
                {t('git.ui.askPoToStashOrCommit', 'Ask Po to stash or commit')}
              </Button>
            ) : null}
            {code === 'auth_failed' && props.onOpenSettings ? (
              <Button size="sm" variant="outline" data-testid="git-sync-open-settings" onClick={props.onOpenSettings}>
                {t('git.ui.openGitRemoteSettings', 'Open Git remote settings')}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={props.onDismissError}>
              {t('git.ui.dismiss', 'Dismiss')}
            </Button>
          </div>
        )
      )}
      {paused && (
        <div
          data-testid="git-rebase-banner"
          className="flex flex-col gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3"
        >
          <div>
            <StatusBadge tone="running" size="xs">
              {t('git.ui.rebasePaused', 'Rebase paused')}
            </StatusBadge>
            <span className="ml-2 text-base text-po-text">
              {t('git.ui.conflictsIn', 'Conflicts in')} {c.rebase?.conflicts.length}{' '}
              {c.rebase?.conflicts.length === 1 ? t('git.ui.file', 'file') : t('git.ui.files', 'files')}
            </span>
          </div>
          {c.rebase?.conflicts.map((path) =>
            props.onPickConflict ? (
              <button
                key={path}
                type="button"
                data-testid="git-rebase-conflict"
                className="self-start font-mono text-sm text-po-dim underline-offset-2 hover:text-po-text hover:underline"
                onClick={() => props.onPickConflict?.(path)}
              >
                {path}
              </button>
            ) : (
              <p key={path} className="font-mono text-sm text-po-dim">
                {path}
              </p>
            ),
          )}
          <div className="flex items-center gap-2">
            <Button
              variant={secondary ? 'outline' : 'primary'}
              size="sm"
              data-testid="git-rebase-ask-agent"
              disabled={busy}
              onClick={props.onAskAgent}
            >
              {t('git.ui.askPoToResolve', 'Ask Po to resolve')}
            </Button>
            <Button
              variant="danger-outline"
              size="sm"
              data-testid="git-rebase-abort"
              disabled={busy}
              onClick={() => setConfirmAbort(true)}
            >
              {t('git.ui.abortRebase', 'Abort rebase')}
            </Button>
            <span className="text-sm text-po-dim">
              {t('git.ui.abortDiscardsConflictResolutionInProgress', 'Abort discards conflict resolution in progress.')}
            </span>
          </div>
        </div>
      )}
      <Dialog open={confirmAbort} onOpenChange={setConfirmAbort}>
        <DialogContent data-testid="git-rebase-abort-dialog">
          <DialogHeader>
            <DialogTitle>{t('git.ui.abortRebaseTitle', 'Abort rebase?')}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t(
                'git.ui.abortRebaseDetail',
                'The branch goes back to where it was before the rebase. Conflict resolutions made so far are lost.',
              )}
            </DialogDescription>
          </DialogBody>
          <DialogFooter variant="bar">
            <span />
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => setConfirmAbort(false)}>
                {t('git.ui.keepRebasing', 'Keep rebasing')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                data-testid="git-rebase-abort-confirm"
                onClick={() => {
                  setConfirmAbort(false);
                  props.onSync('abort-rebase');
                }}
              >
                {t('git.ui.abortRebase', 'Abort rebase')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
