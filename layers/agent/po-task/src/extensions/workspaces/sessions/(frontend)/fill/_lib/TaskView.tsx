import { useLocale, useT } from '@agimon-ai/po-core/web';
import { Button, Progress } from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import type { WebTask } from '../../../../../../types/webTasks';
import {
  runsThisWindow,
  taskFollowUpDraft,
  taskRunDraft,
  taskStatusLabel,
  timeboxWindow,
} from '../../channel/_lib/tasksModel';
import { useResolvedRun } from './subagentOpenRun';
import { canControlRun, subagentRunControl } from './subagentRunControl';
import { TaskDetailDialog } from './TaskDetailDialog';
import type { SheetProps } from './TaskListSheet';
import { TaskPages } from './TaskPages';
import { useDetailRead } from './taskRevalidation';
import { bucket, Loading, ReadError, TaskRow } from './TaskRows';

type ViewProps = SheetProps & { select: (id: number) => void; back: () => void };
function RunButton({ host, sessionId, nav, task, latest }: { task: WebTask; latest?: boolean } & SheetProps) {
  const t = useT();
  const tab = useResolvedRun(host, sessionId, nav.returnTab, task, taskRunDraft(task, t), latest);
  const failed = task.status === 'failed';
  return tab ? (
    <Button
      className="min-h-11 w-full"
      data-task-focus="run"
      onClick={(event) => {
        nav.update({ focus: 'run', offset: event.currentTarget.closest('[data-task-body]')?.scrollTop });
        host.openTransientTab(tab);
      }}
    >
      {latest
        ? t('task.ui.journey.latestRun', 'View latest run')
        : failed
          ? t('task.ui.journey.viewFailedRun', 'View failed run')
          : t('task.ui.journey.viewRun', 'View run')}{' '}
      ›
    </Button>
  ) : null;
}
export function TaskView(props: ViewProps & { id: number }) {
  const { id, queries, state, nav, host, sessionId, select, back } = props;
  const t = useT();
  const language = useLocale();
  const locale = props.dateLocale ?? language;
  const handedOff = useRef(false);
  const { detail, failed: readFailed, retry } = useDetailRead(queries, state.rev, id);
  if (readFailed && (!detail || detail === 'missing')) return <ReadError retry={retry} />;
  if (queries && !detail) return <Loading />;
  const task = queries
    ? detail && detail !== 'missing'
      ? detail.task
      : undefined
    : state.tasks.find((item) => item.id === id);
  if (!task) return <output>{t('task.ui.journey.missing', 'Task no longer available')}</output>;
  const run = task.delegation;
  const failed = task.status === 'failed',
    done = task.status === 'completed',
    waiting = bucket(task) === 'waiting';
  const blockers = state.tasks.filter((row) => task.blockedBy.includes(row.id));
  const dependants = state.tasks.filter((row) => row.blockedBy.includes(task.id));
  const owner = task.owner ?? run?.agent;
  const result = run?.result?.output?.trim();
  const start = run?.startedAt ?? task.startedAt ?? task.createdAt;
  const end = run?.endedAt ?? task.updatedAt;
  const timestamps = [start, end].filter((iso): iso is string => !!iso && Number.isFinite(Date.parse(iso)));
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long' });
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
  const zoned = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const times = timestamps.map((iso) => Date.parse(iso));
  const timing = times.map((at, index) => {
    const stamp = index === times.length - 1 ? zoned.format(at) : time.format(at);
    return index > 0 && date.format(at) === date.format(times[0]) ? stamp : date.format(at) + ' · ' + stamp;
  });
  const draft = taskFollowUpDraft(task, t);
  const handoff = host.handoffComposerDraft;
  const rows = (items: WebTask[]) => items.map((row) => <TaskRow t={t} task={row} key={row.id} open={select} />);
  const links = typeof detail === 'object' ? detail : undefined;
  const body = (
    <>
      {readFailed && <ReadError stale retry={retry} />}
      {failed ? (
        <p className="font-semibold text-po-red">{t('task.ui.journey.failed', 'Failed')}</p>
      ) : done ? (
        <p className="font-semibold text-po-green">✓ {t('task.ui.journey.completed', 'Completed')}</p>
      ) : (
        <p className="font-semibold">
          {waiting
            ? t('task.ui.journey.waitingForIds', 'Waiting for {tasks}', {
                tasks: task.blockedBy.map((n) => '#' + n).join(', '),
              })
            : task.status === 'in_progress'
              ? t('task.ui.journey.inProgress', 'In progress')
              : t('task.ui.journey.pending', 'Pending')}
        </p>
      )}
      <h3 data-task-heading="detail" tabIndex={-1} className="break-words text-xl font-semibold text-po-hi">
        {task.subject}
      </h3>
      {failed && (
        <p>
          {t(
            'task.ui.journey.failureHint',
            'Po couldn’t finish this task. Draft a follow-up to review what happened before trying again.',
          )}
        </p>
      )}
      {task.description && <p className="whitespace-pre-wrap break-words">{task.description}</p>}
      {!done && !failed && task.activeForm && <p className="break-words">{task.activeForm}</p>}
      {!done && !failed && (owner || run?.state) && (
        <div>
          <h4 className="font-semibold">{t('task.ui.journey.assignedTo', 'Assigned to')}</h4>
          <p>
            {[
              owner,
              run?.state === 'running'
                ? t('task.ui.journey.runActive', 'Running')
                : run?.state
                  ? taskStatusLabel(run.state, t)
                  : undefined,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      )}
      {result && (
        <div className="space-y-1">
          <h4 className="font-semibold">{t('task.ui.journey.result', 'Result')}</h4>
          <p className="whitespace-pre-wrap break-words">{result}</p>
        </div>
      )}
      {(done || failed) && timestamps.length > 0 && (
        <p className="text-sm text-po-dim">
          {timing.length > 1
            ? t('task.ui.journey.range', '{start} to {end}', { start: timing[0]!, end: timing[1]! })
            : timing[0]}
        </p>
      )}
      {(links?.blockerCount ?? task.blockedBy.length) > 0 && (
        <div>
          <h4 className="font-semibold">{t('task.ui.journey.waitingFor', 'Waiting for')}</h4>
          <TaskPages rev={state.rev} nav={nav} queries={queries} source="blockers" fallback={blockers}>
            {rows}
          </TaskPages>
          {!queries && task.blockedBy.filter((n) => !blockers.some((b) => b.id === n)).map((n) => <p key={n}>#{n}</p>)}
        </div>
      )}
      {(links?.dependantCount ?? dependants.length) > 0 && (
        <div>
          <h4 className="font-semibold">{t('task.ui.journey.blocking', 'Blocking')}</h4>
          <TaskPages rev={state.rev} nav={nav} queries={queries} source="dependants" fallback={dependants}>
            {rows}
          </TaskPages>
        </div>
      )}
      <div className="flex flex-col gap-2">
        {draft && host.canInteract && handoff && (
          <Button
            variant="primary"
            className="min-h-11"
            data-testid="task-detail-draft"
            onClick={(event) => {
              if (handedOff.current || host.sessionId !== sessionId || !host.canInteract) return;
              handedOff.current = true;
              event.currentTarget.disabled = true;
              handoff(draft);
            }}
          >
            {t('task.ui.journey.draftFollowUp', 'Draft follow-up')}
          </Button>
        )}
        <RunButton {...props} task={task} />
      </div>
    </>
  );
  if (!host.canInteract) return body;
  return (
    <TaskDetailDialog
      key={JSON.stringify([sessionId, task.id, host.authGeneration])}
      controlAllowed={canControlRun(host)}
      task={task}
      sessionId={sessionId}
      mode="view"
      send={host.sendSessionFrame}
      onClose={back}
      runControl={subagentRunControl(host)}
      embedded={body}
    />
  );
}

export function RecurringTask(props: ViewProps & { task: WebTask }) {
  const { task, select } = props;
  const t = useT();
  const language = useLocale();
  const locale = props.dateLocale ?? language;
  const [time, setNow] = useState(Date.now);
  const now = props.clock ?? time;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const box = task.timebox;
  if (!box?.target) return null;
  const range = timeboxWindow(box, now);
  const count = runsThisWindow(task, now);
  const format = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: box.zone });
  const daily = box.window === '1d' && (!box.shift || box.shift === '1d');
  const zone = box.zone.split('/').at(-1)?.replaceAll('_', ' ') ?? box.zone;
  const shortTime = new Intl.DateTimeFormat(locale, { timeZone: box.zone, timeStyle: 'short' });
  const label = daily
    ? t('task.ui.journey.today', '{count} of {target} complete today', { count, target: box.target })
    : t('task.ui.journey.thisWindow', '{count} of {target} complete this window', {
        count,
        target: box.target,
      });
  const last = task.runs?.lastDoneAt;
  return (
    <section className="space-y-5">
      <p className="text-po-dim">
        {daily
          ? t('task.ui.journey.daily', 'Daily · {zone} time', { zone })
          : format.formatRange(range.start, range.end) + ' · ' + box.zone}
      </p>
      <h3 className="text-xl font-semibold text-po-hi">
        <button
          type="button"
          data-task-focus={'row-' + task.id}
          onClick={() => select(task.id)}
          className="break-words text-left hover:underline"
        >
          {task.subject}
        </button>
      </h3>
      <div className="space-y-2">
        <p>{label}</p>
        <Progress
          value={Math.min(100, (count / box.target) * 100)}
          className="motion-reduce:[&>*]:transition-none [&>*]:bg-po-green"
          aria-label={label}
        />
      </div>
      {task.status === 'failed' && <p className="text-po-red">{t('task.ui.lastRunFailed', 'Last run failed')}</p>}
      {last && Number.isFinite(Date.parse(last)) ? (
        <p>
          {t('task.ui.lastRun', 'Last run')}:{' '}
          {daily && Date.parse(last) >= range.start && Date.parse(last) < range.end
            ? shortTime.format(Date.parse(last))
            : format.format(Date.parse(last))}
          {task.runs?.lastNote ? ' · ' + task.runs.lastNote : ''}
        </p>
      ) : (
        <p>{t('task.ui.notRunYet', 'Not run yet')}</p>
      )}
      <p>{t('task.ui.totalRuns', '{count} total', { count: task.runs?.total ?? 0 })}</p>
      <RunButton {...props} task={task} latest />
    </section>
  );
}
