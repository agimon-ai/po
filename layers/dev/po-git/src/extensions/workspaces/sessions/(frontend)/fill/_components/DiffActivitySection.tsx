import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
/**
 * The '# git' group's branch row: this session's code change against its base.
 *
 * DESIGN PATTERNS:
 * - One lane, branch and `+A -R`, straight on the group body like every other
 *   activity group: the dock already draws the card, so no inner card or heading.
 *   Files, base, upstream and a paused rebase live in the review tab's header,
 *   which this lane opens.
 * - Stays clickable at zero, because the review tab is also where pull, push
 *   and rebase live.
 * - Reads the focused session's checkout, whether it is a worktree or not.
 *
 * AVOID:
 * - Doing work here. This section reports and opens the tab.
 */
import { Badge, Button, ChevronRightIcon, Spinner } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { reviewTab } from '../../_components/GitReviewPanel';
import { gitChanges } from '../../_lib/gitChangesStore';

export function DiffActivitySection({ sessionId, openTransientTab }: WebPluginSlotProps) {
  const session = useStore(gitChanges.store, (state) => gitChanges.select(state, sessionId));
  const changes = session.changes;

  if (sessionId === null || changes === undefined) return null;

  return (
    <DiffActivityView changes={changes} pending={session.pending} onReview={() => openTransientTab(reviewTab())} />
  );
}
export function DiffActivityView({
  changes,
  pending,
  onReview,
  branch,
}: {
  branch?: string;
  changes?: {
    branch?: string;
    base?: string;
    added: number;
    removed: number;
    files: number;
    rebase?: { conflicts: string[] };
  };
  pending?: string;
  onReview?: () => void;
}) {
  const t = useT();
  const zero = changes?.added === 0 && changes?.removed === 0;
  const against =
    changes?.base === undefined
      ? t('git.review.uncommitted', 'uncommitted')
      : t('git.review.versus', 'vs {base}', { base: changes.base });
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Button
        variant="ghost"
        size="card"
        data-testid="activity-diff-changes"
        className="min-w-0 flex-row items-center gap-2 rounded-md px-1 py-1 font-normal hover:bg-po-panel"
        aria-label={
          changes
            ? t('git.review.changesLabel', 'review {branch} changes: {added} added, {removed} removed {against}', {
                branch: changes.branch ?? t('git.review.detachedHeadLower', 'detached HEAD'),
                added: changes.added,
                removed: changes.removed,
                against,
              })
            : t('git.ui.changesNotReportedYet', 'Changes not reported yet')
        }
        title={
          changes
            ? changes.files === 1
              ? t('git.review.filesAgainstOne', '{count} file {against}', { count: changes.files, against })
              : t('git.review.filesAgainst', '{count} files {against}', { count: changes.files, against })
            : undefined
        }
        onClick={onReview}
      >
        <span className="min-w-0 flex-1 truncate text-left font-mono text-sm text-po-hi">
          {changes?.branch ?? branch ?? t('git.review.detachedHeadLower', 'detached HEAD')}
        </span>
        {!changes || zero ? (
          <span className="shrink-0 text-sm text-po-dim">
            {zero ? t('git.ui.noChangesYet', 'No changes yet') : t('git.ui.notReportedYet', 'Not reported yet')}
          </span>
        ) : (
          <span className="flex shrink-0 gap-2 text-sm">
            <span className="text-po-green">+{changes.added}</span>
            <span className="text-po-red">-{changes.removed}</span>
          </span>
        )}
        {changes?.rebase ? (
          <Badge tone="yellow" data-testid="activity-diff-rebase" className="shrink-0">
            {t('git.ui.rebasePaused', 'Rebase paused')}
          </Badge>
        ) : null}
        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-faint" />
      </Button>
      {pending && (
        <p className="flex items-center gap-2 px-1 text-sm text-po-dim">
          <Spinner className="size-3" label={pending} />
          <span className="inline-block first-letter:uppercase">{pending}</span>
        </p>
      )}
    </div>
  );
}
