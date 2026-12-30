import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Button, Spinner } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import type { WorktreeView } from '../../../../../../types/webWorktrees';
import { WorktreeRow, worktreesTab } from '../../_components/WorktreesPanel';
import { worktreeActivity, worktreeCreateDialog } from '../../_lib/worktreesActivityStore';
import { DiffActivitySection } from './DiffActivitySection';

export function WorktreesActivitySection(props: WebPluginSlotProps) {
  const session = useStore(worktreeActivity.store, (state) => worktreeActivity.select(state, props.sessionId));
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <DiffActivitySection {...props} />
      <WorktreesActivityView
        worktrees={session.worktrees.filter((w) => w.sessionId !== props.sessionId)}
        pending={session.pending}
        onOpen={(w) =>
          // A live child opens straight into its session; anything else needs the panel's recovery actions.
          w.sessionId !== null && !w.orphaned && !w.unowned && props.openSession
            ? props.openSession(w.sessionId)
            : props.openTransientTab(worktreesTab())
        }
        onCreate={
          props.sessionId === null
            ? undefined
            : () =>
                worktreeCreateDialog.update(() => ({
                  sessionId: props.sessionId!,
                  ...(props.sessionReservationId === undefined ? {} : { reservationId: props.sessionReservationId }),
                }))
        }
      />
    </div>
  );
}
export function WorktreesActivityView({
  worktrees,
  pending,
  onOpen,
  onCreate,
  startingIds = [],
}: {
  worktrees: WorktreeView[];
  pending?: string;
  onOpen?: (worktree: WorktreeView) => void;
  onCreate?: () => void;
  startingIds?: string[];
}) {
  const t = useT();
  // The dock draws the group card and heading; this body sits straight on it, as Runners does.
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {pending && (
        <p className="flex items-center gap-2 px-1 text-sm text-po-dim">
          <Spinner className="size-3" label={pending} />
          {/* The hub's progress label arrives lowercase. */}
          <span className="inline-block first-letter:uppercase">{pending}</span>
        </p>
      )}
      {worktrees.length === 0 ? (
        onCreate ? (
          <Button
            variant="link"
            size="sm"
            data-testid="activity-git-create"
            className="h-auto self-start gap-1 px-1 text-po-green"
            onClick={onCreate}
          >
            {t('git.ui.createAWorktreeLabel', 'Create a worktree')}
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Button>
        ) : (
          <span data-testid="activity-summary-git" className="px-1 text-sm text-po-dim">
            {t('git.ui.idle', 'Idle')}
          </span>
        )
      ) : (
        <div data-testid="activity-git-worktrees">
          {worktrees.map((w) => (
            <Button
              key={w.id}
              variant="ghost"
              size="card"
              className="block w-full min-w-0 p-0 text-left font-normal"
              data-testid={`activity-git-worktree-${w.id}`}
              onClick={() => onOpen?.(w)}
            >
              <WorktreeRow
                compact
                worktree={w}
                starting={
                  startingIds.includes(w.id) ||
                  (!!pending?.includes('starting') && w.sessionId === null && !w.orphaned && !w.unowned)
                }
              />
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
