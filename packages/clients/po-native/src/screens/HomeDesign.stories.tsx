/*
 * Design target for the phone's Home: the cockpit's Home activity timeline (web story
 * `HomeActivity` in po-web-dashboard) on one column, rendered by the real HomeScreen.
 * Waiting on you comes first while something waits, as on the cockpit's narrow layout; then Coming up, then Today.
 * Approved baselines: .build/style-review/approved/native/home/. Runtime code never imports this file.
 */
import type { WebTemplateRailWorkspace } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  GearIcon,
  HomeIcon,
  MessageIcon,
  TaskIcon,
  WorkflowIcon,
} from '@agimon-ai/po-native-components';
import type {
  HomeActivityItem,
  HomeActivityModel,
  HomeTabEntry,
  HomeWaitingItem,
} from '@agimon-ai/po-web-dashboard/core';
import { defaultRailWorkspaces } from '@agimon-ai/po-web-dashboard/testing';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { DashboardTiles } from '../components/DashboardTiles';
import { HomeTabWidgets } from '../components/HomeTabWidgets';
import { TabBar, type TabBarItem } from '../components/TabBar';
import { PhoneFrame, type DesignScheme } from './designFrame';
import { HomeScreen } from './HomeScreen';

const noop = () => {};
// The model carries each host's own icon component; the phone's are native icons.
const icon = (glyph: typeof TaskIcon) => glyph as unknown as HomeActivityItem['icon'];
const ponytail = { name: 'Ponytail' };
const polo = { name: 'Polo' };

const today: HomeActivityItem[] = [
  {
    id: 'ui',
    at: '09:58',
    name: 'ui-update',
    outcome: 'Done · waiting for you',
    tone: 'green',
    actor: ponytail,
    branch: 'main',
    target: { sessionId: 'ui' },
  },
  {
    id: 'ios',
    at: '09:54',
    name: 'ios',
    outcome: 'Waiting for your input',
    tone: 'magenta',
    actor: ponytail,
    branch: 'main',
    target: { sessionId: 'ios' },
  },
  {
    id: 'desktop',
    at: '09:51',
    name: 'desktop',
    outcome: 'Running · 8m',
    tone: 'green',
    actor: ponytail,
    branch: 'main',
    target: { sessionId: 'desktop' },
  },
  {
    id: 'polo',
    at: '09:49',
    name: 'polo',
    outcome: 'Waiting for your input',
    tone: 'magenta',
    actor: polo,
    branch: 'main',
    target: { sessionId: 'polo' },
  },
  {
    id: 'notes',
    at: '09:40',
    name: 'Update release notes',
    outcome: 'Finished',
    tone: 'green',
    icon: icon(TaskIcon),
    source: 'Tasks',
    target: { sessionId: 'ios', destination: 'tasks' },
  },
  {
    id: 'deploy',
    at: '09:30',
    name: 'Preview deploy',
    outcome: 'Failed: the test step exited with code 1',
    tone: 'red',
    icon: icon(WorkflowIcon),
    source: 'Workflows',
    target: { sessionId: 'desktop', destination: 'workflows' },
  },
];

// Only what the person can answer: questions first, then a session that could not start.
const waiting: HomeWaitingItem[] = [
  {
    id: 'ios',
    name: 'ios',
    detail: 'Waiting for your input',
    waited: '6m',
    actor: ponytail,
    target: { sessionId: 'ios' },
  },
  {
    id: 'polo',
    name: 'polo',
    detail: 'Waiting for your input',
    waited: '11m',
    actor: polo,
    target: { sessionId: 'polo' },
  },
  {
    id: 'billing-fix',
    name: 'billing-fix',
    detail: 'Session setup failed',
    waited: '3h 00m',
    failed: true,
    target: { sessionId: 'ios' },
  },
];

/** Twelve agents asking at once: the list shows its first page of 5 and the pager. */
const manyWaiting: HomeWaitingItem[] = Array.from({ length: 12 }, (_, index) => ({
  id: `agent-${String(index)}`,
  name: `agent-${String(index + 1)}`,
  detail: 'Waiting for your input',
  waited: `${String(2 + index * 4)}m`,
  actor: index % 2 === 0 ? ponytail : polo,
  target: { sessionId: `agent-${String(index)}` },
}));

const upcoming = [
  { id: 'review', at: '11:00', title: 'Review changes' },
  { id: 'ship', at: 'Thu 14:30', title: 'Ship release notes' },
];

const CHECKED = 'Each item shows its latest state. Checked 3 of 3 sources on this computer at 09:59.';

function tabs(badge: number): TabBarItem[] {
  return [
    { key: 'home', label: 'Home', Icon: HomeIcon, badge },
    { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
    { key: 'settings', label: 'Settings', Icon: GearIcon },
  ];
}

/** Stands in for the Calendar plugin's body-only card, framed by Home's tile layout as in production. */
function ComingUp({ rows }: { rows: readonly { id: string; at: string; title: string }[] }) {
  return (
    <DashboardTiles
      tiles={[
        {
          key: 'calendar',
          title: 'Coming up',
          size: 'wide',
          body: (
            <View style={styles.upcoming}>
              {rows.length === 0 ? <Text style={styles.quietBase}>Nothing scheduled.</Text> : null}
              {rows.map((row) => (
                <View key={row.id} style={styles.event}>
                  <Text style={styles.eventTime}>{row.at}</Text>
                  <Text style={styles.eventTitle}>{row.title}</Text>
                </View>
              ))}
              <Button variant="ghost" size="sm" onPress={noop} style={styles.openCalendar}>
                Open Calendar
              </Button>
            </View>
          ),
        },
      ]}
    />
  );
}

function Home({
  scheme,
  activity,
  loading = false,
  events = upcoming,
  workspaces = defaultRailWorkspaces(),
  sentFromPhone = true,
  height,
  customTabs,
}: {
  scheme: DesignScheme;
  activity: HomeActivityModel;
  loading?: boolean;
  events?: readonly { id: string; at: string; title: string }[];
  workspaces?: WebTemplateRailWorkspace[];
  sentFromPhone?: boolean;
  /** A taller phone, so a story can show what sits below the fold. */
  height?: number;
  customTabs?: readonly HomeTabEntry[];
}) {
  return (
    <PhoneFrame scheme={scheme} {...(height === undefined ? {} : { height })}>
      <HomeScreen
        activity={activity}
        loading={loading}
        workspaces={workspaces}
        sentFromPhone={sentFromPhone}
        appsSlot={<ComingUp rows={events} />}
        onOpenSession={noop}
        onOpenTarget={noop}
        onShowEarlier={noop}
        {...(customTabs === undefined ? {} : { tabs: customTabs, onAskPo: noop })}
      />
      <TabBar items={tabs(activity.waiting.length)} activeKey="home" onSelect={noop} />
    </PhoneFrame>
  );
}

const populated: HomeActivityModel = {
  summary: 'Po finished 3 things today. 3 things would like your eye, whenever you are ready.',
  activity: today,
  earlier: true,
  waiting,
  coverage: CHECKED,
};

const tabsUpdatedAt = new Date(2026, 8, 7, 9, 55).getTime();
const launchTab: HomeTabEntry = {
  key: 'launch',
  label: 'Launch',
  tab: {
    id: 'launch',
    title: 'Launch',
    requestedBy: 'person',
    widgets: [
      {
        id: 'readiness',
        title: 'Launch readiness',
        column: 'side',
        updatedAt: tabsUpdatedAt,
        updatedBy: 'Polo',
        content: { type: 'progress', label: '9 of 12 done', percent: 75 },
      },
      {
        id: 'left',
        title: 'Still to do',
        column: 'main',
        updatedAt: tabsUpdatedAt,
        updatedBy: 'Polo',
        content: {
          type: 'list',
          rows: [
            { title: 'App Store screenshots', detail: 'Ponytail is on it', agent: 'Ponytail', at: '11:00' },
            { title: 'Support replies' },
          ],
        },
      },
      {
        id: 'builds',
        title: 'Builds',
        column: 'side',
        updatedAt: tabsUpdatedAt,
        content: {
          type: 'stats',
          stats: [
            { label: 'Passed', value: '14' },
            { label: 'Failed', value: '1' },
          ],
        },
      },
    ],
  },
};
const readingTab: HomeTabEntry = {
  key: 'reading',
  label: 'Reading',
  tab: { id: 'reading', title: 'Reading', requestedBy: 'person', widgets: [] },
};

export const meta = {
  title: 'Native/Design/Home',
  component: HomeScreen,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Home scheme="dark" activity={populated} /> };
export const Light = { render: () => <Home scheme="light" activity={populated} /> };
export const AllCaughtUp = {
  render: () => (
    <Home
      scheme="light"
      events={[]}
      activity={{
        summary: 'Po has things in hand. Nothing needs you right now.',
        activity: today
          .filter((row) => row.tone !== 'red' && !row.outcome.startsWith('Running'))
          .map((row) => ({
            ...row,
            tone: 'green' as const,
            outcome: row.actor ? 'Done · waiting for you' : 'Finished',
          })),
        earlier: false,
        waiting: [],
        coverage: CHECKED,
      }}
    />
  ),
};
export const FirstDay = {
  render: () => (
    <Home
      scheme="light"
      events={[]}
      workspaces={[]}
      sentFromPhone={false}
      activity={{
        summary: 'Start a session and Po will keep track of it here.',
        activity: [],
        earlier: false,
        waiting: [],
        coverage: CHECKED,
      }}
    />
  ),
};
export const PartialCoverage = {
  render: () => (
    <Home
      scheme="dark"
      activity={{
        summary: 'Po finished 3 things today. 2 things would like your eye, whenever you are ready.',
        activity: today.slice(0, 5),
        earlier: false,
        waiting: waiting.slice(0, 2),
        coverage:
          'Each item shows its latest state. Checked 2 of 3 sources on this computer at 09:59. Workflows could not be read, so its items may be missing.',
      }}
    />
  ),
};
export const Loading = {
  render: () => (
    <Home
      scheme="dark"
      loading
      activity={{ summary: '', activity: [], earlier: false, waiting: [], coverage: 'Checking sources.' }}
    />
  ),
};
/** A busy day: 19 rows and 12 asks, so each list shows its first page and the pager. */
export const BusyDay = {
  render: () => (
    <Home
      scheme="dark"
      height={1500}
      activity={{
        ...populated,
        summary: 'Po finished 19 things today. 12 things would like your eye, whenever you are ready.',
        activity: [
          today[0]!,
          ...Array.from({ length: 18 }, (_, index): HomeActivityItem => ({
            id: `review-${String(index)}`,
            at: `09:${String(50 - index * 2).padStart(2, '0')}`,
            name: 'You are a code reviewer. Review code against the provided rules and return violations as JSON',
            outcome: 'Finished',
            tone: 'green',
            source: 'Team',
            target: { sessionId: `review-${String(index)}` },
          })),
        ],
        waiting: manyWaiting,
      }}
    />
  ),
};

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeightRelaxed.sm };
  return {
    upcoming: { gap: theme.spacing(2) },
    event: { flexDirection: 'row', gap: theme.spacing(3) },
    eventTime: { ...text, width: 72, color: theme.colors.dim, fontVariant: ['tabular-nums'] },
    eventTitle: { ...text, flex: 1, fontSize: theme.fontSize.base, color: theme.colors.text },
    quietBase: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeightRelaxed.base,
      color: theme.colors.dim,
    },
    openCalendar: { alignSelf: 'flex-start', marginLeft: -theme.spacing(2.5) },
  };
});
/** Today with the assistant-filled tabs beside it. */
export const WithTabs = {
  render: () => <Home scheme="light" activity={populated} customTabs={[launchTab, readingTab]} />,
};
export const WithTabsDark = {
  render: () => <Home scheme="dark" activity={populated} customTabs={[launchTab, readingTab]} />,
};
/** One assistant-filled tab's page on its own. */
export const TabPage = {
  render: () => (
    <PhoneFrame scheme="light">
      <HomeTabWidgets tab={launchTab.tab} />
    </PhoneFrame>
  ),
};
export const TabPageEmpty = {
  render: () => (
    <PhoneFrame scheme="dark">
      <HomeTabWidgets tab={readingTab.tab} />
    </PhoneFrame>
  ),
};
