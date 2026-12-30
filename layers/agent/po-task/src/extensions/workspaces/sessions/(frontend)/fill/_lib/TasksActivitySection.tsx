import { watchPanelReads, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Button } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState, useEffect, type ReactNode } from 'react';

import { TASKS_CHANNEL_TYPE } from '../../../../../../types/webTasks';
import { tasksTab } from '../../activity-group/_lib/tasksTab';
import { taskAckState, type TasksSession } from '../../channel/_lib/tasksModel';
import { loadTaskPreview, requestTaskRefresh, tasks } from '../../channel/_lib/tasksStore';
import { TaskListSheet } from './TaskListSheet';
import { useTaskNavigation } from './taskNavigation';
import { Completion, Loading, ReadError, RecurringEntry, TaskRow, Updating, visibleGroups } from './TaskRows';

export function TasksActivitySection(props: WebPluginSlotProps) {
  const t = useT();
  const {
    sessionId,
    openTransientTab,
    sendSessionFrame,
    sessionApiTransport,
    surfaceVisible,
    authGeneration,
    workspaceId,
    holdSessionChannelTypes,
    ownerLiveStatus,
  } = props;
  const state = useStore(tasks.store, (s) => tasks.select(s, sessionId));
  const nav = useTaskNavigation(sessionId);
  const [attempt, setAttempt] = useState(0);
  const denied = ownerLiveStatus?.authorization === 'denied';
  useEffect(() => {
    if (!sessionId) return;
    if (denied) return tasks.drop(sessionId);
    if (surfaceVisible === false || !sessionApiTransport) return;
    return watchPanelReads(
      sessionId,
      () => holdSessionChannelTypes?.(sessionId, [TASKS_CHANNEL_TYPE]),
      (signal, live) => void loadTaskPreview(sessionId, sessionApiTransport, signal, live),
    );
  }, [
    sessionId,
    workspaceId,
    denied,
    holdSessionChannelTypes,
    surfaceVisible,
    sessionApiTransport,
    authGeneration,
    attempt,
  ]);
  if (!sessionId || denied) return null;
  const retry = () => {
    if (sessionApiTransport) setAttempt((value) => value + 1);
    else requestTaskRefresh(sendSessionFrame, sessionId);
  };
  if (nav)
    return <TaskListSheet key={sessionId} host={props} state={state} sessionId={sessionId} nav={nav} retry={retry} />;
  if (state.readState === 'empty' && !state.refreshError) return null;
  return <TaskPreview t={t} state={state} retry={retry} open={(route) => openTransientTab(tasksTab(route))} />;
}

export function TaskPreview({
  state,
  retry,
  open,
  heading,
  t,
}: {
  state: TasksSession;
  retry: () => void;
  open: (route: Parameters<typeof tasksTab>[0]) => void;
  heading?: ReactNode;
  t: ReturnType<typeof useT>;
}) {
  const { summary, readState } = state;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!state.pending) return;
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, [state.pending]);
  const groups = visibleGroups(state);
  const preview = (state.preview ?? groups.active).slice(0, 3);
  const finished = summary && summary.total > 0 && summary.completed === summary.total;
  const recurringOnly = summary
    ? summary.total === 0
    : !state.paging && !preview.length && !groups.completed.length && groups.recurring.length > 0;
  const loading = readState === 'loading',
    unavailable = readState === 'unavailable';
  return (
    <div className="space-y-3 text-base text-po-text">
      {heading}
      {loading ? (
        <Loading />
      ) : unavailable ? (
        <ReadError retry={retry} />
      ) : (
        <>
          {readState === 'refreshing' && <Updating />}
          {!finished &&
            (recurringOnly ? (
              <RecurringEntry
                count={summary?.recurring ?? groups.recurring.length}
                open={() => open({ kind: 'recurring' })}
              />
            ) : (
              <>
                <Completion t={t} summary={summary} compact />
                <div>
                  {preview.map((task) => {
                    const ack = state.pending?.[task.id];
                    return (
                      <TaskRow
                        t={t}
                        key={task.id}
                        task={task}
                        open={(taskId) => open({ kind: 'detail', taskId })}
                        ack={
                          ack
                            ? taskAckState(ack, now) === 'sending'
                              ? t('task.ui.sentWaitingForPoToApplyIt', 'Sent. Waiting for Po to apply it.')
                              : t('task.ui.notAppliedYetOpenToResend', 'Not applied yet. Open to resend.')
                            : undefined
                        }
                      />
                    );
                  })}
                </div>
              </>
            ))}
          {state.refreshError && <ReadError retry={retry} stale />}
          {!recurringOnly && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {finished && <p className="text-sm text-po-dim">{t('task.ui.journey.allComplete', 'All complete')}</p>}
              <Button
                variant="link"
                size="sm"
                data-testid="activity-task-view-all"
                className="h-auto gap-1 px-0 text-sm text-po-green"
                onClick={() => open({ kind: finished ? 'history' : 'list' })}
              >
                {summary
                  ? t('task.ui.journey.viewAllCount', 'View all {total}', { total: summary.total })
                  : t('task.ui.journey.viewAll', 'View all')}
                <ArrowRightIcon aria-hidden className="size-3.5" />
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
