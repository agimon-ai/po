import type { ProgressProps } from '../../../types/assistantProgress';

type Translate = (key: string, fallback: string, vars?: Record<string, number>) => string;

export function profileProgressModel({ progress, openActionTarget }: ProgressProps, weekly: boolean, t: Translate) {
  const { coverage, today, thisWeek, outstanding } = progress;
  const { actionRefs, inProgress, awaitingReturn, delegationSummaries } = outstanding;
  const waiting = actionRefs.filter((ref) => 'expectedRevision' in ref);
  /* canResolve is false while an assistant sleeps. Its approvals and questions still wait on the person, and opening only reads. */
  const count = waiting.filter((ref) => ref.kind !== 'blocker' || ref.canResolve).length;
  const requests = waiting.map((ref) => ({
    key: [ref.kind, ref.id, ref.expectedRevision].join(':'),
    title: ref.title,
    detail: [
      ...(ref.details ?? []).map(({ label, value }) => `${label}: ${value}`),
      t('profile.progress.revision', 'Revision {revision}', { revision: ref.expectedRevision }),
    ].join(' · '),
    label: t('profile.progress.review', 'Review request'),
    open: openActionTarget ? () => openActionTarget(ref) : undefined,
  }));
  for (const ref of actionRefs) {
    if (ref.kind !== 'delegation') continue;
    const task = delegationSummaries.find((entry) => entry.taskId === ref.taskId);
    if (task)
      requests.push({
        key: 'delegation:' + ref.taskId,
        title: task.title,
        detail: '',
        label: t('profile.progress.task', 'Open task'),
        open: openActionTarget ? () => openActionTarget(ref) : undefined,
      });
  }
  return {
    requests,
    attention:
      count === 1
        ? t('profile.progress.one', '1 needs you')
        : count
          ? t('profile.progress.many', '{count} need you', { count })
          : null,
    summary:
      coverage === 'complete'
        ? t('profile.progress.summary', '{completed} completed today · {waiting} waiting', {
            completed: today.completedTasks,
            waiting: awaitingReturn,
          })
        : coverage === 'partial'
          ? t('profile.progress.partial', 'Progress data is partial')
          : t('profile.progress.unavailable', 'Progress data is unavailable'),
    objective: actionRefs.some((ref) => ref.kind === 'measurement_unavailable')
      ? t('profile.progress.number', 'Needs a number')
      : null,
    counts: coverage === 'complete' ? (weekly ? thisWeek : today) : null,
    work: t('profile.progress.work', '{active} in progress · {returning} awaiting return', {
      active: inProgress,
      returning: awaitingReturn,
    }),
    periods: [
      { value: 'today', label: t('profile.progress.today', 'Today') },
      { value: 'week', label: t('profile.progress.week', 'This week') },
    ],
    period: t('profile.progress.period', 'Progress period'),
    completed: t('profile.progress.completed', 'Completed tasks'),
    credits: t('profile.progress.credits', 'Routine credits'),
    objectiveTitle: t('profile.progress.objective', 'Objective'),
  };
}
