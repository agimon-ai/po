import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { MessageItem, MessageItemHeader } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { CalendarCardEvent, CalendarCardSummary } from '../_lib/calendarToolView';
import { CalendarToolCardView } from './CalendarToolCardView';

const morningReview: CalendarCardEvent = {
  title: 'Morning review',
  when: 'Fri 6 Nov 2026, 9:00 am',
  zone: 'Australia/Sydney',
  runs: 'Prompt in this session',
  prompt: 'Summarise what changed overnight in po-studio and list anything that needs my decision today.',
};

const weekdayStandup: CalendarCardEvent = {
  title: 'Weekday stand-up notes',
  when: 'Every weekday at 09:00',
  zone: 'Australia/Sydney',
  next: 'Fri 6 Nov, 9:00 am',
  runs: 'New session in po-studio',
  prompt: 'Draft my stand-up notes from yesterday’s commits and open pull requests.',
};

const inboxCheck: CalendarCardEvent = {
  title: 'Inbox check',
  when: 'Every 15 minutes',
  next: 'Today, 3:45 pm',
  runs: 'Prompt in this session',
  prompt: 'Check the support inbox and flag anything urgent.',
};

const details = (value: unknown) => JSON.stringify(value, null, 2);

const fixtures = {
  scheduled: {
    tone: 'ok',
    outcome: 'Scheduled',
    summary: morningReview.title,
    event: morningReview,
    details: details({
      id: '83a326cf',
      title: 'Morning review',
      schedule: { kind: 'once', at: 1793916000000, tz: 'Australia/Sydney' },
      target: { kind: 'existingSession' },
      status: 'active',
    }),
  },
  recurring: {
    tone: 'ok',
    outcome: 'Scheduled',
    summary: weekdayStandup.title,
    event: weekdayStandup,
    details: details({ schedule: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'Australia/Sydney' }, status: 'active' }),
  },
  interval: {
    tone: 'ok',
    outcome: 'Scheduled',
    summary: inboxCheck.title,
    event: inboxCheck,
    details: details({ schedule: { kind: 'interval', seconds: 900 }, status: 'active' }),
  },
  updated: {
    tone: 'ok',
    outcome: 'Updated',
    summary: morningReview.title,
    event: { ...morningReview, when: 'Fri 6 Nov 2026, 8:30 am' },
    note: 'Moved from 9:00 am.',
    details: details({ revision: 2, schedule: { kind: 'once', at: 1793914200000, tz: 'Australia/Sydney' } }),
  },
  cancelled: {
    tone: 'neutral',
    outcome: 'Cancelled',
    summary: morningReview.title,
    event: { ...morningReview, prompt: undefined },
    note: 'It will not run. Past runs stay in its history.',
    details: details({ id: '83a326cf', status: 'cancelled', nextDueAt: null }),
  },
  paused: {
    tone: 'neutral',
    outcome: 'Paused',
    summary: weekdayStandup.title,
    event: { ...weekdayStandup, next: undefined, prompt: undefined },
    note: 'Nothing runs until it is resumed.',
    details: details({ status: 'paused', nextDueAt: null }),
  },
  list: {
    tone: 'ok',
    summary: '3 events',
    events: [
      morningReview,
      weekdayStandup,
      { ...inboxCheck, next: undefined, status: { label: 'Paused', tone: 'neutral' } },
    ],
    details: details([{ title: 'Morning review' }, { title: 'Weekday stand-up notes' }, { title: 'Inbox check' }]),
  },
  empty: {
    tone: 'ok',
    summary: 'No events',
    empty: 'Nothing scheduled in this session yet.',
    details: '[]',
  },
  history: {
    tone: 'ok',
    summary: 'Weekday stand-up notes · 4 runs',
    runs: [
      {
        when: 'Thu 5 Nov, 9:00 am',
        label: 'Done',
        tone: 'ok',
        note: 'Notes drafted from 6 commits and 2 pull requests.',
      },
      {
        when: 'Wed 4 Nov, 9:00 am',
        label: 'Failed',
        tone: 'error',
        note: 'Could not reach GitHub. The next run is unchanged.',
      },
      {
        when: 'Tue 3 Nov, 9:00 am',
        label: 'Skipped',
        tone: 'neutral',
        note: 'Po was offline. Missed runs are not caught up.',
      },
      {
        when: 'Mon 2 Nov, 9:00 am',
        label: 'Needs a session',
        tone: 'accent',
        note: 'Choose a session whenever you are ready.',
      },
    ],
    details: details({
      occurrences: [{ state: 'succeeded' }, { state: 'failed' }, { state: 'skipped' }, { state: 'blocked' }],
    }),
  },
  running: {
    tone: 'running',
    summary: morningReview.title,
    details: '',
  },
  failed: {
    tone: 'error',
    summary: morningReview.title,
    failure: {
      heading: 'Not scheduled',
      detail: 'Po does not know your timezone yet, so it will ask you before setting a time.',
    },
    note: 'Nothing was saved.',
    details: details({
      error:
        'The timezone is not known yet. Ask the person for it, then pass schedule.tz as an IANA zone such as Australia/Sydney.',
    }),
  },
} satisfies Record<string, CalendarCardSummary>;

type FixtureName = keyof typeof fixtures;

const TOOL: Record<FixtureName, string> = {
  scheduled: 'calendar_schedule',
  recurring: 'calendar_schedule',
  interval: 'calendar_schedule',
  updated: 'calendar_update',
  cancelled: 'calendar_cancel',
  paused: 'calendar_pause',
  list: 'calendar_list',
  empty: 'calendar_list',
  history: 'calendar_history',
  running: 'calendar_schedule',
  failed: 'calendar_schedule',
};

function Card({ name, expanded = false }: { name: FixtureName; expanded?: boolean }) {
  return <CalendarToolCardView toolName={TOOL[name]} fixture={fixtures[name]} defaultExpanded={expanded} />;
}

function Frame({ children }: { children: ReactNode }) {
  return <div className="flex w-2xl max-w-full flex-col gap-6 bg-po-bg p-6">{children}</div>;
}

const ALL: FixtureName[] = [
  'scheduled',
  'recurring',
  'interval',
  'updated',
  'cancelled',
  'paused',
  'list',
  'empty',
  'history',
  'running',
  'failed',
];

/** How agents usually call Calendar: inside one code-mode script, each call drawn as its own nested card. */
function InScript() {
  return (
    <MessageItem tone="ok">
      <MessageItemHeader title="exec">
        <span className="min-w-0 truncate text-po-text">Schedule the morning review, then list events</span>
      </MessageItemHeader>
      <ol className="mx-4 mb-3 flex flex-col gap-2 border-l border-po-border-soft pl-4">
        <li>
          <Card name="scheduled" />
        </li>
        <li>
          <Card name="list" />
        </li>
      </ol>
    </MessageItem>
  );
}

const dark = () => <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>;

export const meta = {
  title: 'Calendar/ToolCard',
  component: CalendarToolCardView,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;

export const Playground = {
  render: () => (
    <Frame>
      {ALL.map((name) => (
        <Card key={name} name={name} />
      ))}
    </Frame>
  ),
};

export const Scheduled = {
  render: () => (
    <Frame>
      <Card name="scheduled" />
    </Frame>
  ),
};
export const Recurring = {
  render: () => (
    <Frame>
      <Card name="recurring" />
    </Frame>
  ),
};
export const Interval = {
  render: () => (
    <Frame>
      <Card name="interval" />
    </Frame>
  ),
};
export const Updated = {
  render: () => (
    <Frame>
      <Card name="updated" />
    </Frame>
  ),
};
export const Cancelled = {
  render: () => (
    <Frame>
      <Card name="cancelled" />
    </Frame>
  ),
};
export const Paused = {
  render: () => (
    <Frame>
      <Card name="paused" />
    </Frame>
  ),
};
export const List = {
  render: () => (
    <Frame>
      <Card name="list" />
    </Frame>
  ),
};
export const Empty = {
  render: () => (
    <Frame>
      <Card name="empty" />
    </Frame>
  ),
};
export const History = {
  render: () => (
    <Frame>
      <Card name="history" />
    </Frame>
  ),
};
export const Running = {
  render: () => (
    <Frame>
      <Card name="running" />
    </Frame>
  ),
};
export const Failed = {
  render: () => (
    <Frame>
      <Card name="failed" />
    </Frame>
  ),
};
export const Expanded = {
  render: () => (
    <Frame>
      <Card name="scheduled" expanded />
    </Frame>
  ),
};
export const InCodeMode = {
  render: () => (
    <Frame>
      <InScript />
    </Frame>
  ),
};

export const Narrow = {
  render: () => (
    <div className="w-90">
      <Playground.render />
    </div>
  ),
};

export const Dark = {
  render: () => (
    <>
      {dark()}
      <Playground.render />
    </>
  ),
};

export const InCodeModeDark = {
  render: () => (
    <>
      {dark()}
      <InCodeMode.render />
    </>
  ),
};
