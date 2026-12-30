import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, Sheet, SheetContent, SheetHeader, SheetTitle } from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState } from 'react';

import { requestActivityPage, type TasksSession } from '../../channel/_lib/tasksModel';
import { createTaskQueries } from '../../channel/_lib/tasksStore';
import { TaskPages, type Navigation, type Queries } from './TaskPages';
import { bucket, Completion, Loading, ReadError, RecurringEntry, TaskRow, Updating, visibleGroups } from './TaskRows';
import { TaskView, RecurringTask } from './TaskView';

export interface SheetProps {
  host: WebPluginSlotProps;
  sessionId: string;
  state: TasksSession;
  nav: Navigation;
  retry: () => void;
  container?: HTMLElement | null;
  queries?: Queries;
  clock?: number;
  dateLocale?: string;
}
export function TaskListSheet(props: SheetProps) {
  const { state, sessionId, host, nav, retry, container } = props;
  const t = useT();
  const { route } = nav;
  const [client, setClient] = useState<Queries>();
  const remote = !!state.capabilities && !props.queries;
  useEffect(() => {
    if (!remote) return;
    const queries = createTaskQueries(sessionId, host.sessionApiTransport);
    let live = true;
    // Don't publish the provisional client from a discarded Strict Mode mount.
    queueMicrotask(() => {
      if (live) setClient(queries);
    });
    return () => {
      live = false;
      queries.dispose();
      setClient(undefined);
    };
  }, [sessionId, host.authGeneration, remote, host.sessionApiTransport]);
  const queries = remote ? client : props.queries;
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches,
  );
  useEffect(() => {
    const media = window.matchMedia('(max-width: 639px)');
    const change = () => setNarrow(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  const close = () => host.closeTransientTab('po-task-list');
  function back() {
    if (!nav.back()) close();
  }
  const detail = 'taskId' in route ? route.taskId : undefined;
  const recurring = route.kind === 'recurring';
  const title =
    detail !== undefined
      ? t('task.ui.journey.taskTitle', 'Task #{id}', { id: detail })
      : recurring
        ? t('task.ui.journey.recurring', 'Recurring tasks')
        : state.readState === 'empty'
          ? t('task.activityGroup.label', 'Tasks')
          : t('task.ui.journey.allTasks', 'All tasks');
  const body = useRef<HTMLDivElement>(null);
  const routeKey = route.kind + String(detail);
  const swipeStart = useRef<number | null>(null);
  // Radix may mount its portal after the sheet's first effect. Attach restoration to the scroll node.
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      body.current = node;
      if (!node || (!route.focus && route.kind !== 'history' && route.offset === undefined)) return;
      const restore = () => {
        if (node.querySelector('[aria-busy=true]')) return;
        const [focus, group] = route.focus?.split(':') ?? [];
        const target = Array.from(node.querySelectorAll<HTMLElement>('[data-task-focus]')).find(
          (el) => el.dataset['taskFocus'] === focus,
        );
        const history = node.querySelector<HTMLElement>('[aria-expanded]');
        node.scrollTop = route.offset ?? (route.kind === 'history' ? (history?.offsetTop ?? 0) : 0);
        if (focus) {
          const headings = Array.from(node.querySelectorAll<HTMLElement>('[data-task-heading]'));
          const fallback = headings.find((el) => el.dataset['taskHeading'] === group) ?? headings[0] ?? node;
          (target ?? fallback).focus({ preventScroll: !!target });
        }
        observer.disconnect();
      };
      const observer = new MutationObserver(restore);
      observer.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy'] });
      restore();
      return () => {
        body.current = null;
        observer.disconnect();
      };
    },
    [route.focus, route.offset, route.kind],
  );
  function open(next: Parameters<Navigation['push']>[0]) {
    const focus = 'taskId' in next ? 'row-' + next.taskId : 'recurring';
    const control = body.current?.querySelector('[data-task-focus="' + focus + '"]');
    const group = control?.closest('[data-task-group]')?.getAttribute('data-task-group');
    nav.update({ offset: body.current?.scrollTop ?? 0, focus: group ? focus + ':' + group : focus });
    nav.push(next);
  }
  const select = (taskId: number) => open({ kind: 'detail', taskId });
  const data = { ...props, queries, select, back };
  const empty = state.readState === 'empty';
  return (
    <Sheet
      open={container !== null}
      onOpenChange={(value) => {
        if (!value) back();
      }}
    >
      <SheetContent
        container={container}
        onTouchStart={(event) => {
          const handle =
            event.target instanceof Element &&
            event.target.closest('[data-slot=sheet-handle],[data-slot=sheet-header]');
          swipeStart.current = narrow && handle && event.touches.length === 1 ? event.touches[0]!.clientY : null;
        }}
        onTouchEnd={(event) => {
          const start = swipeStart.current;
          swipeStart.current = null;
          if (start !== null && event.changedTouches[0] && event.changedTouches[0].clientY - start > 64) back();
        }}
        side={narrow ? 'bottom' : 'right'}
        aria-describedby={undefined}
        className="text-base text-po-text motion-reduce:animate-none"
      >
        <SheetHeader dismissible={false}>
          {nav.depth > 1 && (
            <Button variant="ghost" className="min-h-11" onClick={back}>
              ‹ {t('task.ui.journey.back', 'Back')}
            </Button>
          )}
          <SheetTitle>{title}</SheetTitle>
          <Button
            variant="ghost"
            aria-label={t('task.ui.close', 'Close')}
            className="ml-auto min-h-11 min-w-11 text-lg"
            onClick={close}
          >
            ×
          </Button>
        </SheetHeader>
        <div
          key={routeKey}
          ref={attach}
          data-task-body=""
          tabIndex={-1}
          className="relative flex-1 space-y-5 overflow-y-auto p-5"
        >
          {state.readState === 'refreshing' && <Updating />}
          {state.refreshError && <ReadError stale retry={retry} />}
          {state.readState === 'loading' || (remote && !queries) ? (
            <Loading />
          ) : state.readState === 'unavailable' ? (
            <ReadError retry={retry} />
          ) : empty ? (
            <p data-testid="activity-task-empty">
              {t('task.ui.journey.empty', 'No tasks yet. When Po starts a plan, its tasks will appear here.')}
            </p>
          ) : (
            <TaskContent
              key={JSON.stringify([sessionId, host.authGeneration, state.generation, !!state.capabilities])}
              {...data}
              detail={detail}
              openRecurring={() => open({ kind: 'recurring' })}
            />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function TaskContent(
  props: SheetProps & { select: (id: number) => void; back: () => void; detail?: number; openRecurring: () => void },
) {
  const t = useT();
  const { state, host, sessionId, nav, queries, select, detail, openRecurring } = props;
  const { summary, paging } = state;
  const { route } = nav;
  const groups = visibleGroups(state);
  if (detail !== undefined) return <TaskView {...props} id={detail} />;
  const pages = { queries, nav, rev: state.rev };
  const expanded =
    route.kind === 'history' ? !route.expanded?.includes('collapsed') : !!route.expanded?.includes('history');
  const completed = summary?.completed ?? groups.completed.length;
  const labels = {
    failed: t('task.ui.journey.failed', 'Failed'),
    inProgress: t('task.ui.journey.inProgress', 'In progress'),
    waiting: t('task.ui.journey.waiting', 'Waiting'),
    pending: t('task.ui.journey.pending', 'Pending'),
  };
  const load = (cursor?: string) => {
    if (paging && cursor) requestActivityPage(host.sendSessionFrame, sessionId, paging, cursor);
  };
  return (
    <>
      {route.kind === 'recurring' ? (
        <TaskPages {...pages} source="recurring" fallback={groups.recurring}>
          {(items) => items.map((task) => <RecurringTask {...props} key={task.id} task={task} />)}
        </TaskPages>
      ) : (
        <>
          <Completion t={t} summary={summary} />
          <TaskPages {...pages} source="active" fallback={groups.active}>
            {(items) =>
              (['failed', 'inProgress', 'waiting', 'pending'] as const).map((group) => {
                const rows = items.filter((task) => bucket(task) === group);
                return (
                  rows.length > 0 && (
                    <div key={group} data-task-group={group}>
                      <h3 data-task-heading={group} tabIndex={-1} className="font-semibold">
                        {labels[group]}
                        {summary ? ' · ' + summary[group] : ''}
                      </h3>
                      {rows.map((task) => (
                        <TaskRow t={t} key={task.id} task={task} open={select} />
                      ))}
                    </div>
                  )
                );
              })
            }
          </TaskPages>
          <div
            data-task-group="history"
            className={route.kind === 'history' && expanded ? 'min-h-full space-y-5' : 'space-y-5'}
          >
            {completed > 0 && (
              <Button
                variant="subtle"
                data-task-heading="history"
                data-task-focus="history"
                className="min-h-11 w-full text-po-green"
                aria-expanded={expanded}
                onClick={() => {
                  const flag = route.kind === 'history' ? 'collapsed' : 'history';
                  const flags = route.expanded ?? [];
                  nav.update({ expanded: flags.includes(flag) ? flags.filter((s) => s !== flag) : [...flags, flag] });
                }}
              >
                {t('task.ui.journey.completed', 'Completed')}
                {summary ? ' · ' + completed : ''} {expanded ? '⌃' : '⌄'}
              </Button>
            )}
            {expanded && completed > 0 && (
              <TaskPages {...pages} source="completed" fallback={groups.completed}>
                {(items) => (
                  <>
                    <div>
                      {items.map((task) => (
                        <TaskRow t={t} key={task.id} task={task} open={select} />
                      ))}
                    </div>
                    {summary && (
                      <p className="text-sm">
                        {t('task.ui.journey.shown', '{count} of {total} completed tasks shown', {
                          count: items.length,
                          total: completed,
                        })}
                      </p>
                    )}
                  </>
                )}
              </TaskPages>
            )}
            <RecurringEntry count={summary?.recurring ?? groups.recurring.length} open={openRecurring} />
          </div>
        </>
      )}
      {!queries && paging && (
        <div className="space-y-2">
          {paging.refreshed && <p>{t('task.ui.pageRefreshed', 'Tasks changed. Showing page 1.')}</p>}
          <p>{t('task.ui.pageCount', 'Page {page} of {pages}', { page: paging.page, pages: paging.pages })}</p>
          <div className="flex flex-wrap justify-between gap-2">
            <Button variant="outline" disabled={!paging.previous} onClick={() => load(paging.previous)}>
              {t('task.ui.previous', 'Previous')}
            </Button>
            <Button variant="outline" disabled={!paging.next} onClick={() => load(paging.next)}>
              {t('task.ui.next', 'Next')}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
