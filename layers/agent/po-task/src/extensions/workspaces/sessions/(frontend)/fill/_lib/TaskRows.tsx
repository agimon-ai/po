import { useT } from '@agimon-ai/po-core/web';
import { Button, Progress, Skeleton } from '@agimon-ai/po-web-components';

import type { WebTask, WebTaskSummary } from '../../../../../../types/webTasks';
import { groupTasks, type TasksSession } from '../../channel/_lib/tasksModel';

export function bucket(task: WebTask) {
  if (task.status === 'completed' || task.status === 'failed') return task.status;
  return task.blockedBy.length ? 'waiting' : task.status === 'in_progress' ? 'inProgress' : 'pending';
}
export function visibleGroups(state: TasksSession) {
  const groups = groupTasks(state.tasks);
  const failed = groups.history.filter((task) => task.status === 'failed');
  return {
    active: [...failed, ...groups.active],
    completed: groups.history.filter((task) => task.status === 'completed'),
    recurring: groups.standing,
  };
}
export function TaskRow({
  task,
  open,
  ack,
  t,
}: {
  t: ReturnType<typeof useT>;
  task: WebTask;
  open: (id: number) => void;
  ack?: string;
}) {
  return (
    <Button
      variant="ghost"
      data-testid={'activity-task-row-' + task.id}
      data-task-focus={'row-' + task.id}
      className="h-auto min-h-12 w-full justify-start gap-2 whitespace-normal rounded-none border-b border-po-border px-1 py-2 text-left text-po-hi"
      onClick={() => open(task.id)}
    >
      <span className="min-w-6 shrink-0 text-po-dim">
        {task.status === 'completed' ? (
          <span className="text-po-green" aria-label={t('task.ui.journey.completed', 'Completed')}>
            ✓<span className="sr-only">#{task.id}</span>
          </span>
        ) : (
          '#' + task.id
        )}
      </span>
      <span className="min-w-0 flex-1 break-words font-normal">
        {task.subject}
        {task.status === 'failed' && (
          <span className="block font-semibold text-po-red">{t('task.ui.journey.failed', 'Failed')}</span>
        )}
        {bucket(task) === 'waiting' && (
          <span className="block text-sm text-po-dim">{t('task.ui.journey.waiting', 'Waiting')}</span>
        )}
        {ack && <output className="block text-sm text-po-dim">{ack}</output>}
      </span>
      <span aria-hidden="true">›</span>
    </Button>
  );
}
export function Completion({
  summary,
  compact,
  t,
}: {
  t: ReturnType<typeof useT>;
  summary?: WebTaskSummary;
  compact?: boolean;
}) {
  if (!summary?.total) return null;
  const label = t('task.ui.journey.progress', '{done} of {total} complete', {
    done: summary.completed,
    total: summary.total,
  });
  return (
    <div data-testid="activity-task-progress" className="space-y-2">
      <p>
        {label}
        {compact && summary.runningDelegations > 0 && (
          <span className="text-po-dim">
            {' '}
            · {t('task.ui.journey.running', '{count} running', { count: summary.runningDelegations })}
          </span>
        )}
      </p>
      <Progress
        aria-label={label}
        value={Math.round((summary.completed / summary.total) * 100)}
        className="motion-reduce:[&>*]:transition-none [&>*]:bg-po-green"
      />
    </div>
  );
}
export function Loading() {
  const t = useT();
  return (
    <div className="space-y-3" aria-busy="true" data-testid="activity-task-loading">
      <output className="block">{t('task.ui.journey.loading', 'Loading tasks…')}</output>
      {[1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-4" />
      ))}
    </div>
  );
}
export function ReadError({ retry, stale }: { retry: () => void; stale?: boolean }) {
  const t = useT();
  return (
    <>
      <div role="alert" data-testid="activity-task-unavailable" className="space-y-3">
        {stale ? (
          <p>{t('task.ui.journey.refreshFailed', 'Couldn’t refresh. Showing the last available tasks.')}</p>
        ) : (
          <>
            <h3 className="font-semibold text-po-hi">{t('task.ui.journey.unavailable', 'Couldn’t load tasks')}</h3>
            <p>{t('task.ui.journey.unavailableHint', 'The task list is unavailable. Work may still be running.')}</p>
          </>
        )}
      </div>
      <Button data-testid="activity-task-retry" className="min-h-11 w-full" onClick={retry}>
        {t('task.ui.retry', 'Retry')}
      </Button>
    </>
  );
}
export function Updating() {
  const t = useT();
  return <output className="block">{t('task.ui.journey.updating', 'Updating…')}</output>;
}
export function RecurringEntry({ count, open }: { count: number; open: () => void }) {
  const t = useT();
  return count > 0 ? (
    <Button data-task-focus="recurring" className="min-h-11 w-full" onClick={open}>
      {t('task.ui.journey.recurring', 'Recurring tasks')} · {count} ›
    </Button>
  ) : null;
}
