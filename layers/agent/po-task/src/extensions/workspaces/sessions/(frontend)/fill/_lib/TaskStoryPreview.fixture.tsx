import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
/** Story-only canvas fixtures. Times are pinned to 12 June 2026, 09:30 Australia/Sydney (en-AU). */
import { Button } from '@agimon-ai/po-web-components';
import { type CSSProperties, useState, useSyncExternalStore } from 'react';

import type { WebTask, WebTaskSummary } from '../../../../../../types/webTasks';
import { tasksTab } from '../../activity-group/_lib/tasksTab';
import type { TasksSession } from '../../channel/_lib/tasksModel';
import { TaskListSheet } from './TaskListSheet';
import { createTaskNavigation, type TaskRoute } from './taskNavigation';
import type { Queries } from './TaskPages';
import { TaskPreview } from './TasksActivitySection';

const summary: WebTaskSummary = {
  total: 17,
  completed: 14,
  inProgress: 2,
  waiting: 1,
  pending: 0,
  failed: 0,
  recurring: 1,
  runningDelegations: 2,
};
const space: WebTask = {
  id: 6,
  subject: 'Space files and workflows',
  status: 'in_progress',
  blockedBy: [],
  owner: 'Workspace agent',
  activeForm: 'Testing files in a temporary Space. Po will remove the test files after verification.',
};
const calendar: WebTask = {
  id: 7,
  subject: 'Calendar and cleanup',
  status: 'in_progress',
  blockedBy: [],
  owner: 'Workspace agent',
  activeForm: 'Checking which services are still enabled.',
};
const retest: WebTask = { id: 13, subject: 'Hosted browser retest', status: 'pending', blockedBy: [7] };
const history: WebTask[] = (
  [
    [1, 'Check browser access'],
    [3, 'Check account access'],
    [2, 'Verify file permissions'],
    [4, 'Confirm service settings'],
    [5, 'Verify time zone'],
    [8, 'Inspect storage limits'],
    [9, 'Review file sharing'],
    [10, 'Check workflow access'],
    [11, 'Verify spreadsheet access'],
    [12, 'Check connection settings'],
    [14, 'Review calendar access'],
    [15, 'Confirm test account'],
    [16, 'Verify temporary Space'],
    [17, 'Check browser settings'],
  ] as const
).map(([id, subject]) => ({ id, subject, status: 'completed', blockedBy: [] }));
const subjects: Record<number, string> = {
  6: 'Verify disposable Space files, workflows and spreadsheets',
  7: 'Verify Calendar and enabled services, confirm cleanup',
  13: 'Retest hosted browser close and provider response after approval for one paid prompt',
};
type Screen =
  | 'Compact'
  | 'Finished'
  | 'Loading'
  | 'ReadFailure'
  | 'Updating'
  | 'RefreshFailure'
  | 'UnknownTotals'
  | 'FailedFirst'
  | 'RecurringOnly'
  | 'LongTranslation'
  | 'List'
  | 'Completed'
  | 'Empty'
  | 'Recurring'
  | 'Result'
  | 'Active'
  | 'Returned'
  | 'Waiting'
  | 'Dependency'
  | 'Failed'
  | 'InaccessibleRun';
type Route = 'List' | 'Completed' | 'Empty' | 'Recurring' | number;
const start: Partial<Record<Screen, Route>> = {
  List: 'List',
  Completed: 'Completed',
  Empty: 'Empty',
  Recurring: 'Recurring',
  Result: 2,
  Active: 6,
  Returned: 6,
  Waiting: 13,
  Dependency: 7,
  Failed: 7,
  InaccessibleRun: 7,
};

const sessionId = 'journey';
const clock = Date.parse('2026-06-12T09:30:00+10:00');
const recurring: WebTask = {
  id: 18,
  subject: 'Check service availability',
  blockedBy: [],
  status: 'pending',
  timebox: { window: '1d', zone: 'Australia/Sydney', anchor: '2026-06-12T00:00:00+10:00', target: 2 },
  runs: { count: 1, total: 42, window: 1, lastDoneAt: '2026-06-12T09:00:00+10:00', lastNote: 'All services available' },
  delegation: { runId: 'check' },
};
function fixture(screen: Screen, createHost: (sessionId: string) => WebPluginSlotProps) {
  const failed = ['FailedFirst', 'Failed', 'InaccessibleRun'].includes(screen);
  const finished = screen === 'Finished';
  const active: WebTask[] = failed
    ? [{ ...calendar, status: 'failed' }, space, retest]
    : [
        screen === 'LongTranslation'
          ? { ...space, subject: 'Dateiberechtigungen und Arbeitsabläufe im temporären Arbeitsbereich überprüfen' }
          : space,
        calendar,
        retest,
      ];
  const completed: WebTask[] = finished
    ? [...active.map((item) => ({ ...item, status: 'completed' as const, blockedBy: [] })), ...history]
    : history;
  const graph = { active: finished ? [] : active, completed, recurring: [recurring] };
  const tasks = [...graph.active, ...completed, recurring];
  const state: TasksSession = {
    rev: 1,
    tasks,
    preview: graph.active,
    readState:
      screen === 'Empty'
        ? 'empty'
        : screen === 'ReadFailure'
          ? 'unavailable'
          : screen === 'Updating'
            ? 'refreshing'
            : screen === 'Loading'
              ? 'loading'
              : 'ready',
    refreshError: screen === 'RefreshFailure' ? 'unavailable' : undefined,
    summary:
      screen === 'UnknownTotals'
        ? undefined
        : screen === 'RecurringOnly'
          ? { ...summary, total: 0, completed: 0, inProgress: 0, waiting: 0, runningDelegations: 0 }
          : finished
            ? { ...summary, completed: 17, inProgress: 0, waiting: 0, runningDelegations: 0 }
            : failed
              ? { ...summary, failed: 1, inProgress: 1, runningDelegations: 1 }
              : summary,
  };
  const revision = { rev: 1, generation: 'story' };
  const relations = (id: number, direction: string) =>
    tasks.filter((item) =>
      direction === 'blockers'
        ? tasks.find((task) => task.id === id)?.blockedBy.includes(item.id)
        : item.blockedBy.includes(id),
    );
  const queries: Queries = {
    async list(group, cursor, limit = 20) {
      const from = Number(cursor ?? 0),
        end = from + limit;
      return {
        ...revision,
        items: graph[group].slice(from, end),
        next: end < graph[group].length ? String(end) : undefined,
      };
    },
    async relations(id, direction) {
      return { ...revision, items: relations(id, direction) };
    },
    async detail(id) {
      const item = tasks.find((row) => row.id === id);
      if (!item) return { error: 'missing' };
      const task: WebTask = { ...item, subject: subjects[id] ?? item.subject };
      if (id === 13)
        task.description = 'Po will continue when cleanup is confirmed. This task does not authorize a paid prompt.';
      if (screen === 'Returned' && id === 6) {
        task.status = 'completed';
        delete task.owner;
      }
      if ([2, 6, 7].includes(id))
        task.delegation = {
          runId: 'run-' + id,
          agent: 'Workspace agent',
          state: task.status === 'in_progress' ? 'running' : task.status,
        };
      if (task.delegation && task.status === 'completed') {
        task.delegation.startedAt = '2026-06-12T09:12:00+10:00';
        task.delegation.endedAt = '2026-06-12T09:28:00+10:00';
        task.delegation.result = {
          status: 'completed',
          output:
            id === 2
              ? 'Po confirmed the test account could create, edit and remove a file. Test file removed. No changes remain.'
              : 'Files, workflows and spreadsheets passed verification. Po removed the temporary files.',
        };
      }
      return {
        ...revision,
        task,
        blockerCount: task.blockedBy.length,
        dependantCount: relations(id, 'dependants').length,
      };
    },
  };
  const host = createHost(sessionId);
  host.canInteract = true;
  host.handoffComposerDraft = host.appendComposerDraft;
  const action = {
    version: 1,
    createTab: () => undefined,
    resolveRun: async () =>
      screen === 'InaccessibleRun' ? { state: 'missing' } : { state: 'available', tab: tasksTab() },
  };
  host.slotData = (slot) => {
    const data = slot.parse?.(action);
    return data ? [{ id: 'run', pluginId: 'team', order: 1, data }] : [];
  };
  return { state, queries, host };
}
export function TaskStoryPreview({
  screen,
  darkStyle,
  createHost,
  viewer = false,
}: { viewer?: boolean; createHost: (sessionId: string) => WebPluginSlotProps } & {
  screen: Screen;
  darkStyle?: CSSProperties;
}) {
  const translate = useT();
  const t: typeof translate = (key, fallback, vars) => {
    if (screen === 'LongTranslation') {
      switch (key) {
        case 'task.ui.journey.viewAllCount':
          return 'Alle anzeigen ' + vars?.['total'];
        case 'task.ui.journey.progress':
          return vars?.['done'] + ' von ' + vars?.['total'] + ' abgeschlossen';
        case 'task.ui.journey.running':
          return vars?.['count'] + ' in Bearbeitung';
        case 'task.ui.journey.waiting':
          return 'Wartet auf Freigabe';
      }
    }
    return translate(key, fallback, vars);
  };
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [props] = useState(() => fixture(screen, createHost));
  const first = start[screen];
  const [shown, setShown] = useState(first !== undefined);
  const [navigation] = useState(() => {
    const initial: TaskRoute =
      typeof first === 'number'
        ? { kind: 'detail', taskId: first }
        : { kind: first === 'Completed' ? 'history' : first === 'Recurring' ? 'recurring' : 'list' };
    const controller = createTaskNavigation(
      sessionId,
      screen === 'Dependency' ? { kind: 'detail', taskId: 13 } : initial,
      tasksTab,
    );
    if (screen === 'Dependency') controller.push(initial);
    return controller;
  });
  const routes = useSyncExternalStore(
    (listener) => navigation.subscribe(listener),
    navigation.snapshot,
    navigation.snapshot,
  );
  const nav = { ...navigation, route: routes.at(-1)!, depth: routes.length };
  const host = {
    ...props.host,
    canInteract: !viewer && props.host.canInteract,
    closeTransientTab: () => setShown(false),
  };
  return (
    <div
      style={darkStyle}
      // Freeze each approved loading frame without changing the live pulse or reduced-motion behavior.
      className={`min-h-screen w-screen bg-po-bg p-3 text-base text-po-text [&_[data-slot=skeleton]]:[animation-play-state:paused] ${
        darkStyle
          ? '[&_[data-slot=skeleton]]:[animation-delay:-350ms]'
          : '[&_[data-slot=skeleton]]:[animation-delay:-267ms]'
      }`}
    >
      {first === undefined ? (
        <section className="mx-auto max-w-md rounded-xl border border-po-border bg-po-rail p-4">
          <TaskPreview
            t={t}
            state={props.state}
            heading={
              <h2 className="text-lg font-semibold text-po-hi">
                {screen === 'LongTranslation' ? 'Aufgaben' : 'Tasks'}
              </h2>
            }
            retry={() => {}}
            open={(route) => {
              if (route) nav.push(route);
              setShown(true);
            }}
          />
        </section>
      ) : (
        !shown && <Button onClick={() => setShown(true)}>Tasks</Button>
      )}
      <div ref={setContainer} />
      {shown && container && (
        <TaskListSheet
          {...props}
          sessionId={sessionId}
          host={host}
          nav={nav}
          retry={() => {}}
          clock={clock}
          dateLocale="en-AU"
          container={container}
        />
      )}
    </div>
  );
}
