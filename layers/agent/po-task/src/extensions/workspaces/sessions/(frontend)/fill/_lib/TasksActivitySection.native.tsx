import { useLocale, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
  ChevronLeftIcon,
  CloseIcon,
  EmptyState,
  fontOf,
  InfoStrip,
  ListRow,
  LoadingState,
  Progress,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetList,
  SheetTitle,
  TaskIcon,
} from '@agimon-ai/po-native-components';
import {
  type ReactNode,
  type ComponentRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AccessibilityInfo, findNodeHandle, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { WebTask, TaskReadGroup, TaskRelationDirection } from '../../../../../../types/webTasks';
import { tasksTab } from '../../activity-group/_lib/tasksTab.native';
import {
  groupTasks,
  requestActivityPage,
  runsThisWindow,
  taskAckState,
  taskAgentName,
  taskFollowUpDraft,
  taskRunDraft,
  timeboxWindow,
  type TasksSession,
  VISIBLE_ACTIVE_TASKS,
} from '../../channel/_lib/tasksModel';
import { requestTaskRefresh, tasks } from '../../channel/_lib/tasksStore.native';
import { useResolvedRun } from './subagentOpenRun';
import { canControlRun, subagentRunControl } from './subagentRunControl';
import { TaskDetailSheet } from './TaskDetailSheet.native';
import { useTaskNavigation, type TaskNavigation, type TaskRoute } from './taskNavigation';
import { useTaskPages } from './taskPages.native';

export function TasksActivitySection(props: WebPluginSlotProps) {
  const { sessionId } = props;
  const nav = useTaskNavigation(sessionId);
  const subscribe = useCallback((listener: () => void) => {
    const subscription = tasks.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const graph = useSyncExternalStore(subscribe, () => tasks.select(tasks.store.state, sessionId));
  return sessionId ? (
    <NativeTaskJourney
      key={JSON.stringify([sessionId, props.authGeneration, graph.generation, !!graph.capabilities])}
      sessionId={sessionId}
      host={props}
      graph={graph}
      nav={nav}
    />
  ) : null;
}

function LatestRun({
  task,
  host,
  nav,
  select,
}: {
  task: WebTask;
  host: WebPluginSlotProps;
  nav: TaskNavigation | null;
  select: () => void;
}) {
  const t = useT();
  const run = useResolvedRun(host, host.sessionId, nav?.returnTab, task, taskRunDraft(task, t), true);
  return (
    <Button variant="secondary" size="lg" onPress={() => (run ? host.openTransientTab(run) : select())}>
      {run ? t('task.ui.journey.latestRun', 'View latest run') : t('task.ui.journey.viewTask', 'View task')}
    </Button>
  );
}

export function NativeTaskJourney({
  graph,
  sessionId,
  nav,
  host,
  clock,
  renderPanel,
  openTasks = (next) => host.openTransientTab(tasksTab(next)),
  refresh = () => requestTaskRefresh(host.sendSessionFrame, sessionId),
}: {
  graph: TasksSession;
  sessionId: string;
  nav: TaskNavigation | null;
  host: WebPluginSlotProps;
  clock?: number;
  openTasks?: (route: TaskRoute) => void;
  refresh?: () => void;
  renderPanel?: (title: string, body: ReactNode, actions: ReactNode) => ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const route = nav?.route;
  const taskId = route && 'taskId' in route ? route.taskId : undefined;
  const history = route?.kind === 'history';
  const recurring = route?.kind === 'recurring';
  const { page, more, selected, detailFailed, retryDetail } = useTaskPages(sessionId, graph, nav, taskId);
  const local = groupTasks(graph.tasks);
  const task = graph.capabilities
    ? typeof selected === 'object'
      ? selected
      : undefined
    : graph.tasks.find((item) => item.id === taskId);
  const run = useResolvedRun(host, host.sessionId, nav?.returnTab, task, task ? taskRunDraft(task, t) : '');
  const [time, setTime] = useState(Date.now);
  const now = clock ?? time;
  const handedOff = useRef<number | null>(null);
  const scroll = useRef(0);
  const focus = useRef(new Map<string, ComponentRef<typeof View>>());
  const [limit, setLimit] = useState(6);
  const [footerHeight, setFooterHeight] = useState(0);
  const { summary, paging } = graph;
  const total = summary?.total;
  const done = summary?.completed;
  const finished = !!total && done === total;
  const count = summary?.recurring ?? local.standing.length;
  const close = () => host.closeTransientTab('po-task-list');
  const back = () => {
    if (!nav?.back()) close();
  };
  const key = String(taskId ?? route?.kind);
  useEffect(() => {
    if (clock !== undefined || (!graph.pending && !recurring)) return;
    const timer = setInterval(() => setTime(Date.now()), 60000);
    return () => clearInterval(timer);
  }, [clock, graph.pending, recurring]);
  useEffect(() => {
    scroll.current = route?.offset ?? 0;
    const target = route?.focus;
    if (!target) return;
    const timer = setTimeout(() => {
      const [control, group] = target.split(':');
      const view = focus.current.get(control!) ?? (group && focus.current.get(group)) ?? focus.current.get('heading');
      const handle = view && findNodeHandle(view);
      if (handle) AccessibilityInfo.setAccessibilityFocus(handle);
    }, 250);
    return () => clearTimeout(timer);
  }, [key, route?.focus, route?.offset]);
  function remember(id: string) {
    return (node: ComponentRef<typeof View> | null) => {
      if (node) focus.current.set(id, node);
      else focus.current.delete(id);
    };
  }
  function open(next: TaskRoute, target: string) {
    if (!nav) {
      openTasks(next);
      return;
    }
    nav.update({ offset: scroll.current, focus: target });
    nav.push(next);
  }
  const select = (id: number, group = 'heading') => open({ kind: 'detail', taskId: id }, String(id) + ':' + group);
  const labels = {
    failed: t('task.ui.journey.failed', 'Failed'),
    waiting: t('task.ui.journey.waiting', 'Waiting'),
    inProgress: t('task.ui.journey.inProgress', 'In progress'),
    pending: t('task.ui.journey.pending', 'Pending'),
    completed: t('task.ui.journey.completed', 'Completed'),
  };
  function bucket(item: WebTask) {
    return item.status === 'failed' || item.status === 'completed'
      ? item.status
      : item.blockedBy.length
        ? 'waiting'
        : item.status === 'in_progress'
          ? 'inProgress'
          : 'pending';
  }
  function row(item: WebTask) {
    const state = bucket(item);
    const ack = graph.pending?.[item.id];
    const status = ack
      ? taskAckState(ack, now) === 'sending'
        ? t('task.ui.sentWaitingForPoToApplyIt', 'Sent. Waiting for Po to apply it.')
        : t('task.ui.notAppliedYetOpenToResend', 'Not applied yet. Open to resend.')
      : !nav && (state === 'failed' || state === 'waiting')
        ? labels[state]
        : null;
    return (
      <Pressable
        key={item.id}
        ref={remember(String(item.id))}
        accessibilityRole="button"
        accessibilityLabel={t('task.ui.rowLabel', 'task #{id}, {subject}, {status}', {
          id: item.id,
          subject: item.subject,
          status: status ?? labels[state],
        })}
        testID={'activity-task-row-' + item.id}
        onPress={() => select(item.id, state === 'completed' ? 'history' : state)}
      >
        <ListRow
          disclosure
          style={styles.row}
          leading={
            history && state === 'completed' ? (
              <CheckIcon size={18} color="green" />
            ) : (
              <Text style={styles.id}>#{item.id}</Text>
            )
          }
          title={<Text style={styles.body}>{item.subject}</Text>}
          description={
            status ? <Text style={[styles.meta, state === 'failed' && styles.failed]}>{status}</Text> : undefined
          }
        />
      </Pressable>
    );
  }
  const loading = (
    <LoadingState
      testID="activity-task-loading"
      size="inline"
      rows={3}
      label={t('task.ui.journey.loading', 'Loading tasks…')}
    />
  );
  function continuation(group: TaskReadGroup | TaskRelationDirection) {
    const entry = page(group);
    if (entry?.busy) return entry.items ? null : loading;
    if (!entry?.failed && !entry?.next) return null;
    return (
      <Button variant="secondary" size="lg" onPress={() => more(group)}>
        {entry.failed ? t('task.ui.retry', 'Retry') : t('task.ui.journey.showMore', 'Show more')}
      </Button>
    );
  }
  const progress =
    total && done !== undefined ? (
      <>
        <Text style={finished ? styles.heading : styles.body}>
          {finished
            ? t('task.ui.journey.finished', 'All {total} tasks complete', { total })
            : t('task.ui.journey.progress', '{done} of {total} complete', { done, total })}
        </Text>
        <View testID="activity-task-progress">
          <Progress label={t('task.ui.journey.completedProgress', 'Tasks completed')} value={done} max={total} />
        </View>
      </>
    ) : null;
  const active = page('active')?.items ?? [
    ...local.history.filter((item) => item.status === 'failed'),
    ...local.active,
  ];
  const preview = graph.preview ?? active;
  const recurringTitle = t('task.ui.journey.recurring', 'Recurring tasks');
  const dailyOnly =
    !nav &&
    count === 1 &&
    local.standing[0]?.timebox?.window === '00:00' &&
    (!local.standing[0].timebox.shift || local.standing[0].timebox.shift === '1d');
  const recurringLink =
    count > 0 ? (
      <View ref={remember('recurring')}>
        <ListRow
          title={nav ? t('task.ui.journey.recurringEntry', 'Recurring') : recurringTitle}
          description={dailyOnly ? t('task.ui.journey.oneDaily', '1 daily check') : undefined}
          trailing={dailyOnly ? undefined : <Text style={styles.meta}>{count}</Text>}
          disclosure
          onPress={() => open({ kind: 'recurring' }, 'recurring')}
        />
      </View>
    ) : null;
  const empty = graph.readState === 'empty';
  const unavailable = graph.readState === 'unavailable' || graph.error === 'unavailable';
  const viewAll =
    !nav && !empty && !unavailable && graph.readState !== 'loading' && (total !== 0 || !count) ? (
      <Button testID="activity-task-view-all" size="lg" variant="ghost" onPress={() => open({ kind: 'list' }, 'list')}>
        {total === undefined
          ? t('task.ui.journey.viewAll', 'View all')
          : t('task.ui.journey.viewAllCount', 'View all {total}', { total })}
      </Button>
    ) : null;
  function list() {
    const focusedHistory = history && nav?.depth === 1;
    const previous = local.history.filter((item) => item.status === 'completed');
    const archive = page('completed')?.items ?? previous.slice(0, limit);
    const groups = ['failed', 'inProgress', 'waiting', 'pending'] as const;
    return (
      <>
        {!focusedHistory ? (
          <>
            {progress}
            {groups.map((group) => {
              const rows = active.filter((item) => bucket(item) === group);
              return rows.length ? (
                <View key={group}>
                  <Text
                    ref={remember(group)}
                    accessibilityRole="header"
                    style={[styles.label, group === 'failed' && styles.failed]}
                  >
                    {labels[group]} · {summary?.[group] ?? rows.length}
                  </Text>
                  {rows.map(row)}
                </View>
              ) : null;
            })}
            {continuation('active')}
          </>
        ) : null}
        {done || archive.length ? (
          <>
            <View style={styles.touch} ref={remember('history')}>
              <Button
                variant="secondary"
                size="lg"
                accessibilityLabel={done === undefined ? labels.completed : labels.completed + ' · ' + done}
                accessibilityState={{ expanded: history }}
                onPress={() => (history ? back() : open({ kind: 'history', offset: scroll.current }, 'history'))}
              >
                {done === undefined ? labels.completed : labels.completed + ' · '}
                {done} {history ? '⌃' : '⌄'}
              </Button>
            </View>
            {history ? (
              <>
                <View>{archive.map(row)}</View>
                {done !== undefined ? (
                  <Text style={styles.meta}>
                    {t('task.ui.journey.completedShown', '{shown} of {total} completed tasks shown', {
                      shown: archive.length,
                      total: done,
                    })}
                  </Text>
                ) : null}
                {continuation('completed')}
                {!graph.capabilities && archive.length < previous.length ? (
                  <Button variant="secondary" size="lg" onPress={() => setLimit(limit + 6)}>
                    {t('task.ui.journey.showMore', 'Show more')}
                  </Button>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
        {!focusedHistory ? recurringLink : null}
      </>
    );
  }
  function routines() {
    return (
      <>
        {(page('recurring')?.items ?? local.standing).map((item) => {
          const box = item.timebox;
          if (!box?.target) return null;
          const window = timeboxWindow(box, now);
          const runs = runsThisWindow(item, now);
          const daily = box.window === '00:00' && (!box.shift || box.shift === '1d');
          const dateLocale = locale === 'en' ? 'en-GB' : locale;
          const zone = box.zone.split('/').at(-1)?.replaceAll('_', ' ') ?? box.zone;
          const date = (value: number | string) =>
            new Date(value).toLocaleString(dateLocale, {
              timeZone: box.zone,
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              hour12: true,
              minute: '2-digit',
            });
          return (
            <View key={item.id} style={styles.group} ref={remember(String(item.id))}>
              <Text style={styles.meta}>
                {daily
                  ? t('task.ui.journey.dailyWindow', 'Daily · {date} · {zone} time', {
                      date: new Date(window.start).toLocaleDateString(dateLocale, {
                        timeZone: box.zone,
                        day: 'numeric',
                        month: 'short',
                        year: 'numeric',
                      }),
                      zone,
                    })
                  : [date(window.start), date(window.end)].join(' - ') + ' · ' + box.zone}
              </Text>
              <Pressable accessibilityRole="button" hitSlop={{ top: 12, bottom: 12 }} onPress={() => select(item.id)}>
                <Text style={styles.heading}>{item.subject}</Text>
              </Pressable>
              <Text style={styles.body}>
                {daily
                  ? t('task.ui.journey.dailyChecks', '{done} of {total} checks complete today', {
                      done: runs,
                      total: box.target,
                    })
                  : t('task.ui.standingProgress', '{done} of {total} in this window', {
                      done: runs,
                      total: box.target,
                    })}
              </Text>
              <Progress label={t('task.ui.runs', 'Runs')} value={Math.min(runs, box.target)} max={box.target} />
              <Text style={styles.label}>
                {item.status === 'failed'
                  ? t('task.ui.lastRunFailed', 'Last run failed')
                  : item.runs
                    ? t('task.ui.journey.latestCheck', 'Latest check')
                    : t('task.ui.notRunYet', 'Not run yet')}
                {item.runs ? ' · ' + date(item.runs.lastDoneAt) : ''}
              </Text>
              {item.runs?.lastNote ? <Text style={styles.body}>{item.runs.lastNote}</Text> : null}
              <Text style={styles.meta}>
                {t('task.ui.journey.lifetime', '{count} checks all time', { count: item.runs?.total ?? 0 })}
              </Text>
              <LatestRun task={item} host={host} nav={nav} select={() => select(item.id)} />
            </View>
          );
        })}
        {continuation('recurring')}
      </>
    );
  }
  function detail(item: WebTask) {
    const failure = item.status === 'failed';
    const complete = item.status === 'completed';
    const owner = taskAgentName(item.delegation) ?? item.owner;
    const result = item.delegation?.result?.output;
    const start = item.delegation?.startedAt ?? item.startedAt ?? item.createdAt;
    const end = item.delegation?.endedAt ?? item.updatedAt;
    const draft = taskFollowUpDraft(item, t);
    const dates = [start, end]
      .filter((value): value is string => !!value && Number.isFinite(Date.parse(value)))
      .map((value) => new Date(value));
    const dateLocale = locale === 'en' ? 'en-GB' : locale;
    const day = (value: Date) =>
      value.toLocaleDateString(dateLocale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const timestamps = dates.map((value, index) => {
      const time = value.toLocaleTimeString(dateLocale, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'UTC',
      });
      return index && day(value) === day(dates[0]!) ? time : day(value) + ' · ' + time;
    });
    const blockers =
      page('blockers')?.items ?? item.blockedBy.flatMap((id) => graph.tasks.filter((other) => other.id === id));
    const dependants = page('dependants')?.items ?? graph.tasks.filter((other) => other.blockedBy.includes(item.id));
    return (
      <>
        <Text style={[styles.label, failure && styles.failed, complete && styles.success]}>
          {bucket(item) === 'waiting'
            ? t('task.ui.journey.waitingForIds', 'Waiting for {tasks}', {
                tasks: item.blockedBy.map((id) => '#' + id).join(', '),
              })
            : labels[bucket(item)]}
        </Text>
        <Text style={styles.heading}>{item.subject}</Text>
        {failure ? (
          <Text style={styles.body}>
            {t(
              'task.ui.journey.failureHint',
              'Po couldn’t finish this task. Draft a follow-up to review what happened before trying again.',
            )}
          </Text>
        ) : item.description ? (
          <Text style={styles.body}>{item.description}</Text>
        ) : null}
        {!failure && !complete && owner ? (
          <Text style={styles.meta}>{t('task.ui.journey.assigned', 'Assigned to {owner}', { owner })}</Text>
        ) : null}
        {!failure && !complete && item.activeForm ? <Text style={styles.body}>{item.activeForm}</Text> : null}
        {result ? (
          <>
            <Text style={styles.label}>{t('task.ui.journey.result', 'Result')}</Text>
            <Text style={styles.body}>{result}</Text>
          </>
        ) : null}
        {complete && timestamps.length ? (
          <Text style={styles.meta}>
            {timestamps.length === 2
              ? t('task.ui.journey.durationRange', '{start} to {end} UTC', {
                  start: timestamps[0]!,
                  end: timestamps[1]!,
                })
              : t('task.ui.journey.timestampUtc', '{time} UTC', { time: timestamps[0]! })}
          </Text>
        ) : null}
        {blockers.length ? (
          <>
            <Text style={styles.label}>{t('task.ui.journey.waitingFor', 'Waiting for')}</Text>
            {blockers.map(row)}
          </>
        ) : null}
        {continuation('blockers')}
        {dependants.length ? (
          <>
            <Text style={styles.label}>
              {t('task.ui.journey.blocking', 'Blocking') + (dependants.length === 1 ? ' #' + dependants[0]!.id : '')}
            </Text>
            {dependants.map(row)}
          </>
        ) : null}
        {continuation('dependants')}
        {draft && host.canInteract && host.handoffComposerDraft ? (
          <Button
            testID="task-detail-follow-up"
            size="lg"
            variant="primary"
            onPress={() => {
              if (handedOff.current === item.id || host.sessionId !== sessionId || !host.canInteract) return;
              handedOff.current = item.id;
              host.handoffComposerDraft?.(draft);
            }}
          >
            {t('task.ui.journey.draftFollowUp', 'Draft follow-up')}
          </Button>
        ) : null}
        {run ? (
          <View style={styles.touch} ref={remember('run')}>
            <Button
              size="lg"
              variant="secondary"
              onPress={() => {
                nav?.update({ offset: scroll.current, focus: 'run' });
                host.openTransientTab(run);
              }}
            >
              {failure
                ? t('task.ui.journey.viewFailedRun', 'View failed run')
                : t('task.ui.journey.viewRun', 'View run')}
            </Button>
          </View>
        ) : null}
      </>
    );
  }
  const title = taskId
    ? t('task.ui.journey.taskNumber', 'Task #{id}', { id: taskId })
    : recurring
      ? recurringTitle
      : nav && !empty
        ? t('task.ui.journey.allTasks', 'All tasks')
        : t('task.activityGroup.label', 'Tasks');
  const banner =
    graph.refreshError || (task && detailFailed) ? (
      <InfoStrip
        message={t('task.ui.journey.stale', 'Couldn’t update tasks. Showing the last list.')}
        actionLabel={t('task.ui.retry', 'Retry')}
        onAction={graph.refreshError ? refresh : retryDetail}
      />
    ) : graph.readState === 'refreshing' ? (
      <Text style={styles.meta}>{t('task.ui.journey.updatingTasks', 'Updating tasks…')}</Text>
    ) : null;
  function frame(body: ReactNode, footer?: ReactNode, dirty = false) {
    if (renderPanel)
      return renderPanel(
        title,
        <>
          {banner}
          {body}
          {footer}
        </>,
        viewAll ?? (nav && !empty && total && !recurring && !taskId ? <Text style={styles.label}>{total}</Text> : null),
      );
    if (!nav)
      return (
        <View style={styles.group}>
          {banner}
          {body}
          {viewAll}
        </View>
      );
    return (
      <Sheet
        key={key}
        open
        onOpenChange={(visible) => {
          if (!visible) back();
        }}
      >
        <SheetContent
          keep={dirty}
          footer={
            footer ? (
              <View onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}>{footer}</View>
            ) : undefined
          }
          scrollable={false}
          snapPoints={['90%']}
        >
          <SheetHeader dismissible={false}>
            {nav.depth > 1 ? (
              <Button size="icon" variant="ghost" accessibilityLabel={t('task.ui.journey.back', 'Back')} onPress={back}>
                <ChevronLeftIcon size={20} />
              </Button>
            ) : null}
            <View ref={remember('heading')} accessible accessibilityRole="header" style={styles.title}>
              <SheetTitle>{title}</SheetTitle>
            </View>
            <Button size="icon" variant="ghost" accessibilityLabel={t('task.ui.close', 'Close')} onPress={close}>
              <CloseIcon size={18} />
            </Button>
          </SheetHeader>
          <SheetList
            embedded
            listKey={key}
            data={[]}
            renderItem={() => null}
            ListHeaderComponent={
              <SheetBody testID={taskId ? 'task-detail-dialog' : undefined}>
                {banner}
                {body}
              </SheetBody>
            }
            ListFooterComponent={footer ? <View style={{ height: footerHeight }} /> : undefined}
            contentOffset={{ x: 0, y: route?.offset ?? 0 }}
            onScroll={(event) => {
              scroll.current = event.nativeEvent.contentOffset.y;
            }}
            scrollEventThrottle={64}
          />
        </SheetContent>
      </Sheet>
    );
  }
  if (empty && !nav && !graph.refreshError) return null;
  if (task && !unavailable && !empty) {
    const control = subagentRunControl(host);
    return (
      <TaskDetailSheet
        key={JSON.stringify([sessionId, task.id, host.authGeneration])}
        controlAllowed={canControlRun(host)}
        task={task}
        tasks={graph.tasks}
        sessionId={sessionId}
        send={host.sendSessionFrame}
        mode="view"
        onClose={back}
        onSelectTask={select}
        {...(control ? { runControl: control } : {})}
        writable={host.canInteract === true}
        summary={detail(task)}
        renderBody={frame}
      />
    );
  }
  function content() {
    if (graph.readState === 'loading')
      return (
        <>
          <Text accessibilityLiveRegion="polite" accessibilityState={{ busy: true }} style={styles.body}>
            {t('task.ui.journey.loading', 'Loading tasks…')}
          </Text>
          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            {loading}
          </View>
        </>
      );
    if (unavailable || selected === 'unavailable')
      return (
        <EmptyState
          testID="activity-task-unavailable"
          tone="error"
          surface="plain"
          title={t('task.ui.journey.unavailable', 'Couldn’t load tasks')}
          description={t('task.ui.journey.unavailableHint', 'The task list is unavailable. Work may still be running.')}
          action={{ label: t('task.ui.retry', 'Retry'), onAction: unavailable ? refresh : retryDetail }}
        />
      );
    if (empty)
      return (
        <EmptyState
          testID="activity-task-empty"
          surface="plain"
          icon={<TaskIcon size={24} />}
          title={t('task.ui.noTasksYet', 'No tasks yet')}
          description={t('task.ui.journey.emptyHint', 'When Po starts a plan, its tasks will appear here.')}
        />
      );
    if (taskId)
      return selected === 'missing' || !graph.capabilities ? (
        <EmptyState
          title={t('task.ui.journey.missing', 'Task no longer available')}
          action={{ label: t('task.ui.journey.back', 'Back'), onAction: back }}
        />
      ) : (
        loading
      );
    if (!nav)
      return (
        <>
          {progress}
          {finished ? (
            <Text style={styles.body}>{t('task.ui.journey.noneWaiting', 'No tasks are waiting.')}</Text>
          ) : preview.length ? (
            <View>{preview.slice(0, VISIBLE_ACTIVE_TASKS).map(row)}</View>
          ) : null}
          {!preview.length && count && !total ? recurringLink : null}
        </>
      );
    return (
      <>
        {recurring ? routines() : list()}
        {!graph.capabilities && paging?.refreshed ? (
          <Text style={styles.meta}>{t('task.ui.pageRefreshed', 'Tasks changed. Showing page 1.')}</Text>
        ) : null}
        {!graph.capabilities && paging && paging.pages > 1 ? (
          <View style={styles.header}>
            {(['previous', 'next'] as const).map((direction) => (
              <Button
                key={direction}
                variant="secondary"
                disabled={!paging[direction]}
                onPress={() => requestActivityPage(host.sendSessionFrame, sessionId, paging, paging[direction])}
              >
                {direction === 'next' ? t('task.ui.next', 'Next') : t('task.ui.previous', 'Previous')}
              </Button>
            ))}
          </View>
        ) : null}
      </>
    );
  }
  return frame(content());
}
const styles = StyleSheet.create((theme) => ({
  title: { flex: 1 },
  // Button pads its visual box to a 44pt hit area. Avoid clipping it at the focus wrapper.
  touch: { paddingVertical: theme.spacing(1), marginVertical: -theme.spacing(1) },
  group: { gap: theme.spacing(3) },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), justifyContent: 'space-between' },
  row: { paddingHorizontal: 0, borderBottomWidth: 1, borderColor: theme.colors['border-soft'] },
  heading: {
    flexShrink: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  label: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  body: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  id: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    minWidth: theme.spacing(8),
  },
  failed: { color: theme.colors.red },
  success: { color: theme.colors.green },
}));
