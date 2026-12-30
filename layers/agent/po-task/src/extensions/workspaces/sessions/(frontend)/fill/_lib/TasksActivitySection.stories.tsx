import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The slot props come from the contracts package's own testing
 * fixture, and the rows come from the plugin's own session store seeded per
 * session id, which is exactly where the hub channel puts them.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { type CSSProperties, useState } from 'react';

import type { WebTask } from '../../../../../../types/webTasks';
import { markTaskPending } from '../../channel/_lib/tasksModel';
import { tasks } from '../../channel/_lib/tasksStore';
import { TasksActivitySection } from './TasksActivitySection';
import { TaskStoryPreview } from './TaskStoryPreview.fixture';

const createStoryHost = (sessionId: string) => slotPropsFixture({ sessionId }).props;

const ACTIVE: WebTask[] = [
  {
    id: 1,
    subject: 'Render every plugin story and read the PNG',
    status: 'in_progress',
    activeForm: 'rendering stories',
    blockedBy: [],
    delegation: { agent: 'po-developer', state: 'running' },
  },
  {
    id: 2,
    subject: 'Report the tokens the worktrees panel names but the theme does not define',
    description: 'text-po-error and border-po-line resolve to nothing',
    status: 'pending',
    blockedBy: [1],
  },
];

const CLOSED: WebTask[] = [
  { id: 3, subject: 'Seed the plugin story files', status: 'completed', blockedBy: [], owner: 'main' },
  { id: 4, subject: 'Re-run the lint gate', status: 'failed', blockedBy: [] },
];

tasks.update('s-active', () => ({ tasks: ACTIVE, rev: 1 }));
tasks.update('s-mixed', () => ({ tasks: [...ACTIVE, ...CLOSED], rev: 2 }));
// The named runs keep their agent definition separate from their minted identity.
const NAMED_ASSIGNEES: WebTask[] = (
  [
    ['Nadia', 'Add supported native Po automation entrypoint'],
    ['Omar', 'Add session-owned native browser cleanup'],
    ['Petra', 'Port existing Agiflow adapter to current native Po contracts'],
    ['Quinn', 'Cut over workspace modes, hooks and launcher guardrails'],
  ] as const
).map(([name, subject], index) => ({
  id: index + 11,
  subject,
  status: 'in_progress',
  blockedBy: [],
  delegation: { agent: 'package-dev', identity: `${name.toLowerCase()}-package-dev-${index + 1}`, state: 'running' },
}));
tasks.update('s-named-assignees', () => ({ tasks: NAMED_ASSIGNEES, rev: 1 }));
// The channel's payload when the store file exists but cannot be read.
tasks.update('s-unavailable', () => ({ tasks: [], rev: 0, error: 'unavailable' }));

// One request still in flight and one that timed out without landing.
tasks.update('s-acks', () =>
  markTaskPending(
    markTaskPending({ tasks: [...ACTIVE, ...CLOSED], rev: 2 }, 2, 'edit', 'Update task #2.', Date.now()),
    4,
    'retry',
    'Retry failed task #4.',
    0,
  ),
);

const slot = (sessionId: string) => slotPropsFixture({ sessionId }).props;

const darkTheme = builtinTheme('po-nord-dark');
const darkStyle = darkTheme ? ({ ...themeCssVariables(darkTheme), colorScheme: 'dark' } as CSSProperties) : undefined;

const meta = {
  title: 'Task/TasksActivitySection',
  component: TasksActivitySection,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex w-80 flex-col gap-2">
        <span className="text-sm text-po-dim">Active only</span>
        <TasksActivitySection {...slot('s-active')} />
      </div>

      <div className="flex w-80 flex-col gap-2">
        <span className="text-sm text-po-dim">Active, finished and failed folded away by default</span>
        <TasksActivitySection {...slot('s-mixed')} />
      </div>

      <div className="flex w-80 flex-col gap-2">
        <span className="text-sm text-po-dim">Empty graph showing inline guidance</span>
        <TasksActivitySection {...slot('s-empty')} />
      </div>
    </div>
  ),
};

/** Step 7 target: an unreadable store says so instead of claiming there is no work. */
export const Unavailable = {
  tags: ['style-system'],
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex w-80 flex-col gap-2">
        <span className="text-sm text-po-dim">Store could not be read</span>
        <TasksActivitySection {...slot('s-unavailable')} />
      </div>
      <div className="flex w-80 flex-col gap-2">
        <span className="text-sm text-po-dim">Empty graph, for comparison</span>
        <TasksActivitySection {...slot('s-empty')} />
      </div>
    </div>
  ),
};
/** Step 8 target: rows say a cockpit request is on its way, or that it has not landed yet. */
export const PendingRequests = {
  tags: ['style-system'],
  render: () => (
    <div className="bg-po-bg p-6">
      <div className="w-80">
        <TasksActivitySection {...slot('s-acks')} />
      </div>
    </div>
  ),
};

export const NamedAssignees = {
  tags: ['style-system'],
  render: () => (
    <div className="bg-po-bg p-6">
      <div className="w-80">
        <TasksActivitySection {...slot('s-named-assignees')} />
      </div>
    </div>
  ),
};

/*
 * Routines (standing work): approved target (baselines under .tmp/design/po-task/TasksActivitySection/approved),
 * now rendered by the real section. Every daily window is anchored at the render day's UTC midnight, so
 * the picture stays the same whenever it is rendered.
 */
const TODAY = new Date().toISOString().slice(0, 10);
const daily = (target: number) => ({ window: '1d', target, anchor: `${TODAY}T00:00:00.000Z`, zone: 'UTC' });
/** `window` 1 is today's window; 0 is an earlier one, which reads as no runs yet this window. */
const runs = (total: number, window: number, count: number) => ({
  total,
  lastDoneAt: `${TODAY}T09:00:00.000Z`,
  window,
  count,
});

const ROUTINES: WebTask[] = [
  {
    id: 5,
    subject: 'Check the inbox and reply to warm leads',
    status: 'in_progress',
    activeForm: 'reading replies',
    blockedBy: [],
    timebox: daily(3),
    runs: runs(41, 1, 2),
  },
  {
    id: 6,
    subject: 'Prospect ten new agencies on LinkedIn',
    status: 'pending',
    blockedBy: [],
    timebox: daily(1),
    runs: runs(18, 1, 1),
  },
  {
    id: 7,
    subject: 'Post one useful thread from this week’s client questions',
    status: 'pending',
    blockedBy: [],
    timebox: daily(2),
    runs: runs(6, 0, 1),
  },
  {
    id: 8,
    subject: 'Review social mentions',
    status: 'failed',
    blockedBy: [],
    timebox: daily(1),
    runs: runs(3, 0, 1),
  },
  { id: 9, subject: 'Tidy the CRM', status: 'pending', blockedBy: [], timebox: daily(1) },
];

tasks.update('s-routines-mixed', () => ({
  tasks: [
    ...ACTIVE,
    ...CLOSED,
    { id: 10, subject: 'Send the Acme proposal', status: 'completed', blockedBy: [] },
    ...ROUTINES,
  ],
  rev: 3,
}));
tasks.update('s-routines-only', () => ({ tasks: ROUTINES.slice(0, 3), rev: 1 }));

function RoutinesBoard({ dark = false }: { dark?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
      className="flex min-h-screen w-screen flex-col gap-6 bg-po-bg p-6 text-po-text"
    >
      <div className="flex w-80 flex-col gap-2">
        <span className="text-sm text-po-dim">
          One-off work with standing work below; the done count leaves standing work out
        </span>
        <TasksActivitySection {...slot('s-routines-mixed')} />
      </div>

      <div className="flex w-80 flex-col gap-2">
        <span className="text-sm text-po-dim">Standing work only, so there is no done count</span>
        <TasksActivitySection {...slot('s-routines-only')} />
      </div>
    </div>
  );
}

export const Routines = {
  tags: ['style-system'],
  render: () => <RoutinesBoard />,
};

export const RoutinesDark = {
  tags: ['style-system'],
  render: () => <RoutinesBoard dark />,
};

/*
 * Timeboxes: a one-off box that rolled past its end reads in magenta with its counter (a gentle ask,
 * never red), and one with time left stays dim. Anchors are relative to the render day in UTC, so the
 * counter and text never drift: the overrun box started three days ago with a 1d window.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.parse(`${TODAY}T00:00:00.000Z`) - days * DAY_MS).toISOString();
const TIMEBOXES: WebTask[] = [
  { ...ACTIVE[0]!, timebox: { window: '1d', anchor: daysAgo(3), zone: 'UTC' } },
  { ...ACTIVE[1]!, timebox: { window: '2099-06-12', anchor: daysAgo(0), zone: 'UTC' } },
  ROUTINES[1]!,
];
tasks.update('s-timeboxes', () => ({ tasks: TIMEBOXES, rev: 1 }));

export const Timeboxes = {
  tags: ['style-system'],
  render: () => (
    <div className="bg-po-bg p-6">
      <div className="w-80">
        <TasksActivitySection {...slot('s-timeboxes')} />
      </div>
    </div>
  ),
};

// The summary covers the whole board, the existing section covers the visible page.
for (const key of ['s-inbox-first', 's-inbox-refreshed'])
  tasks.update(key, () => ({
    paging: {
      active: 6,
      blocked: 1,
      offPage: 3,
      page: 1,
      pages: 2,
      next: 'next',
      generation: key,
      sequence: 0,
      refreshed: key === 's-inbox-refreshed',
    },
    rev: 1,
    tasks: [
      { id: 11, subject: 'Classify new inbox requests', status: 'pending', blockedBy: [] },
      { id: 12, subject: 'Check the support handover', status: 'pending', blockedBy: [] },
      { id: 13, subject: 'Review returned mail', status: 'pending', blockedBy: [] },
    ],
  }));
tasks.update('s-inbox-last', () => ({
  paging: {
    active: 6,
    blocked: 1,
    offPage: 3,
    page: 2,
    pages: 2,
    previous: 'previous',
    generation: 's-inbox-last',
    sequence: 1,
  },
  rev: 1,
  tasks: [
    { id: 14, subject: 'Group duplicate requests', status: 'pending', blockedBy: [] },
    { id: 15, subject: 'Draft the handover notes', status: 'pending', blockedBy: [] },
    { id: 16, subject: 'Prepare the inbox report', status: 'pending', blockedBy: [15] },
  ],
}));
function PagedActivity({
  dark = false,
  last = false,
  refreshed = false,
}: {
  dark?: boolean;
  last?: boolean;
  refreshed?: boolean;
}) {
  const [second, setSecond] = useState(last);
  const section = (
    <TasksActivitySection
      {...slot(second ? 's-inbox-last' : refreshed ? 's-inbox-refreshed' : 's-inbox-first')}
      sendSessionFrame={(_, frame) => setSecond((frame['payload'] as { continuation: string }).continuation === 'next')}
    />
  );

  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
      className="min-h-screen bg-po-bg p-4 text-po-text"
    >
      {section}
    </div>
  );
}
export const Paged = { tags: ['style-system'], render: () => <PagedActivity /> };
export const PagedDark = { tags: ['style-system'], render: () => <PagedActivity dark /> };
export const PagedLast = { tags: ['style-system'], render: () => <PagedActivity last /> };
export const PagedRefreshed = { tags: ['style-system'], render: () => <PagedActivity refreshed /> };

export const Compact = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Compact" />,
};

export const Finished = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Finished" />,
};

export const Loading = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Loading" />,
};

export const ReadFailure = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="ReadFailure" />,
};

export const Updating = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="Updating" />,
};

export const RefreshFailure = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="RefreshFailure" />,
};

export const UnknownTotals = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="UnknownTotals" />,
};

export const FailedFirst = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="FailedFirst" />,
};

export const RecurringOnly = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="RecurringOnly" />,
};

export const LongTranslation = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} screen="LongTranslation" />,
};

export const CompactDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Compact" />,
};

export const FinishedDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Finished" />,
};

export const LoadingDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Loading" />,
};

export const ReadFailureDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="ReadFailure" />,
};

export const UpdatingDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="Updating" />,
};

export const RefreshFailureDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="RefreshFailure" />,
};

export const UnknownTotalsDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="UnknownTotals" />,
};

export const FailedFirstDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="FailedFirst" />,
};

export const RecurringOnlyDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="RecurringOnly" />,
};

export const LongTranslationDark = {
  tags: ['style-system'],
  render: () => <TaskStoryPreview createHost={createStoryHost} darkStyle={darkStyle} screen="LongTranslation" />,
};
