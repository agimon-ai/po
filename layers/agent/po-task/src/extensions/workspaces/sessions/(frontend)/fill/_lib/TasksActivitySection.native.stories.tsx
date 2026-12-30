import { PoNativeProvider } from '@agimon-ai/po-native-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The slot props come from the contracts package's own testing
 * fixture, and the rows come from the plugin's native session store seeded per
 * session id, which is exactly where the hub channel puts them.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { WebTask } from '../../../../../../types/webTasks';
import { markTaskPending } from '../../channel/_lib/tasksModel';
import { tasks } from '../../channel/_lib/tasksStore.native';
import { TaskJourneyMockup } from './TaskJourneyMockup.native.fixture';
import { TasksActivitySection } from './TasksActivitySection.native';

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

function Case({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.case}>
      <Text style={styles.label}>{label}</Text>
      {children}
    </View>
  );
}

const meta = {
  title: 'Task/TasksActivitySection (native)',
  component: TasksActivitySection,
  tags: ['style-system', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Case label="Active only">
          <TasksActivitySection {...slot('s-active')} />
        </Case>
        <Case label="Active, with the session history collapsed">
          <TasksActivitySection {...slot('s-mixed')} />
        </Case>
        <Case label="Empty graph showing inline guidance">
          <TasksActivitySection {...slot('s-empty')} />
        </Case>
      </ScrollView>
    </PoNativeProvider>
  ),
};

/** Step 7 target: an unreadable store says so instead of claiming there is no work. */
export const Unavailable = {
  tags: ['style-system', 'native'],
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Case label="Store could not be read">
          <TasksActivitySection {...slot('s-unavailable')} />
        </Case>
        <Case label="Empty graph, for comparison">
          <TasksActivitySection {...slot('s-empty')} />
        </Case>
      </ScrollView>
    </PoNativeProvider>
  ),
};
export const ActiveOnly = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TasksActivitySection {...slot('s-active')} />
      </View>
    </PoNativeProvider>
  ),
};

export const WithHistory = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TasksActivitySection {...slot('s-mixed')} />
      </View>
    </PoNativeProvider>
  ),
};

/** Step 8 target: rows say a cockpit request is on its way, or that it has not landed yet. */
export const PendingRequests = {
  tags: ['style-system', 'native'],
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TasksActivitySection {...slot('s-acks')} />
      </View>
    </PoNativeProvider>
  ),
};

export const NamedAssignees = {
  tags: ['style-system', 'native'],
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TasksActivitySection {...slot('s-named-assignees')} />
      </View>
    </PoNativeProvider>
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

function RoutinesBoard({ scheme }: { scheme: 'light' | 'dark' }) {
  useEffect(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(scheme);
  }, [scheme]);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Case label="One-off work with standing work below; the done count leaves standing work out">
          <TasksActivitySection {...slot('s-routines-mixed')} />
        </Case>
        <Case label="Standing work only, so there is no done count">
          <TasksActivitySection {...slot('s-routines-only')} />
        </Case>
      </ScrollView>
    </PoNativeProvider>
  );
}

export const Routines = {
  tags: ['style-system', 'native'],
  render: () => <RoutinesBoard scheme="light" />,
};

export const RoutinesDark = {
  tags: ['style-system', 'native'],
  render: () => <RoutinesBoard scheme="dark" />,
};

/*
 * Timeboxes, matching the web story: a one-off box that rolled past its end reads in magenta with its
 * counter, and one with time left stays dim. Anchors are relative to the render day in UTC.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.parse(`${TODAY}T00:00:00.000Z`) - days * DAY_MS).toISOString();
const TIMEBOXES: WebTask[] = [
  { ...ACTIVE[0]!, timebox: { window: '1d', anchor: daysAgo(3), zone: 'UTC' } },
  { ...ACTIVE[1]!, timebox: { window: '2099-06-12', anchor: daysAgo(0), zone: 'UTC' } },
  ROUTINES[1]!,
];
tasks.update('s-timeboxes', () => ({ tasks: TIMEBOXES, rev: 1 }));

function TimeboxesBoard() {
  useEffect(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('light');
  }, []);
  return (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <TasksActivitySection {...slot('s-timeboxes')} />
      </View>
    </PoNativeProvider>
  );
}

export const Timeboxes = {
  tags: ['style-system', 'native'],
  render: () => <TimeboxesBoard />,
};

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.bg,
  },
  stack: {
    gap: theme.spacing(6),
    padding: theme.spacing(4),
  },
  case: {
    gap: theme.spacing(2),
  },
  label: {
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));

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

  useEffect(() => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  }, [dark]);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        {section}
      </ScrollView>
    </PoNativeProvider>
  );
}
export const Paged = { tags: ['style-system', 'native'], render: () => <PagedActivity /> };
export const PagedDark = { tags: ['style-system', 'native'], render: () => <PagedActivity dark /> };
export const PagedLast = { tags: ['style-system', 'native'], render: () => <PagedActivity last /> };
export const PagedRefreshed = { tags: ['style-system', 'native'], render: () => <PagedActivity refreshed /> };

export const Compact = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="compact" />,
};

export const CompactDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="compact" dark />,
};

export const Finished = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="finished" />,
};

export const FinishedDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="finished" dark />,
};

export const FirstLoad = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="loading" />,
};

export const FirstLoadDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="loading" dark />,
};

export const ReadFailure = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="error" />,
};

export const ReadFailureDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="error" dark />,
};

export const FailedFirst = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="failedFirst" />,
};

export const FailedFirstDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="failedFirst" dark />,
};

export const UnknownTotals = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="unknown" />,
};

export const UnknownTotalsDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="unknown" dark />,
};

export const Refreshing = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="refreshing" />,
};

export const RefreshingDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="refreshing" dark />,
};

export const RefreshFailure = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="refreshFailure" />,
};

export const RefreshFailureDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="refreshFailure" dark />,
};

export const RecurringOnly = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="recurringOnly" />,
};

export const RecurringOnlyDark = {
  tags: ['style-system', 'native'],
  render: () => <TaskJourneyMockup scene="recurringOnly" dark />,
};
