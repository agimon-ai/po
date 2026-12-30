import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { EmptyState } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { CALENDAR_FILTERS } from '../../../workspaces/sessions/(frontend)/_lib/calendarSearch';
import { GlobalCalendarView } from './GlobalCalendarView';

export const meta = {
  title: 'Calendar/GlobalCalendar',
  component: GlobalCalendarView,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;

const event = (
  id: string,
  time: string,
  title: string,
  schedule: string,
  target: string,
  owner: string,
  status = 'Scheduled',
  workflow?: string,
) => ({
  id,
  time,
  title,
  prompt: `${title}, then leave a short summary for me.`,
  schedule,
  target,
  owner,
  status,
  compact: { schedule, owner, target, ...(workflow ? { workflow } : {}) },
  ...(workflow ? { execution: `Workflow: automations/${workflow.toLowerCase().replace(/ /g, '-')}.workflow.yml` } : {}),
});
const days = [
  {
    label: 'Today',
    events: [
      {
        ...event(
          'triage',
          '09:00',
          'Triage inbox',
          'Weekdays at 9:00 am Ho Chi Minh City time',
          'New session',
          'Release planning · po-studio',
        ),
        profile: 'ponytail',
      },
      event(
        'reviews',
        '11:00',
        'Review pull requests and summarise anything that needs my eye',
        'Weekdays at 11:00 am Ho Chi Minh City time',
        'Bugs',
        'Bugs · po-studio',
      ),
      event(
        'deps',
        '16:00',
        'Nightly dependency check',
        'Every hour',
        'New session',
        'Host',
        'paused',
        'Dependency Check',
      ),
    ],
  },
  {
    label: 'Tomorrow',
    events: [
      {
        ...event('notes', '14:30', 'Ship release notes', 'Once', 'New session', 'atlas'),
        profile: 'po-writer',
      },
    ],
  },
  {
    label: 'Monday 26 October',
    events: [
      event(
        'sync',
        '15:00',
        'Weekly sync notes',
        'Weekly on Monday at 3:00 pm Ho Chi Minh City time',
        'New session',
        'Host',
        'Scheduled',
        'Sync Notes',
      ),
    ],
  },
];
const workspaces = [
  { id: 'atlas', name: 'atlas' },
  { id: 'po-studio', name: 'po-studio' },
];
const base = { days, total: 5, filters: CALENDAR_FILTERS, workspaces, timezone: 'Asia/Ho_Chi_Minh', onClose: () => {} };
const frame = (node: ReactNode) => <div className="h-[760px] w-full max-w-[960px]">{node}</div>;

export const Playground = { render: () => frame(<GlobalCalendarView {...base} />) };
/** Po Desktop signed in to Po Cloud: both Calendars on one page, each event naming where it lives. */
export const WithPoCloud = {
  render: () =>
    frame(
      <GlobalCalendarView
        {...base}
        total={3}
        days={[
          {
            label: 'Today',
            events: [
              event(
                'standup',
                '09:00',
                'Morning standup notes',
                'Weekdays at 9:00 am Ho Chi Minh City time',
                'New session',
                'Po Cloud · Host',
              ),
              event(
                'triage',
                '09:00',
                'Triage inbox',
                'Weekdays at 9:00 am Ho Chi Minh City time',
                'New session',
                'This computer · Release planning · po-studio',
              ),
              event('deps', '16:00', 'Nightly dependency check', 'Every hour', 'New session', 'This computer · Host'),
            ],
          },
        ]}
      />,
    ),
};
const runs = (eventId: string) => ({
  eventId,
  items: [
    { id: 'r3', dueAt: new Date(2026, 9, 21, 9).getTime(), state: 'succeeded' as const, skippedCount: 0 },
    { id: 'r2', dueAt: new Date(2026, 9, 20, 9).getTime(), state: 'succeeded' as const, skippedCount: 0 },
    {
      id: 'r1',
      dueAt: new Date(2026, 9, 19, 9).getTime(),
      state: 'skipped' as const,
      skippedCount: 0,
      summary: 'Session was busy',
    },
  ],
  more: () => {},
});
const ask = async () => {};
export const EventOpen = {
  render: () => frame(<GlobalCalendarView {...base} initialOpen="reviews" runs={runs('reviews')} onAsk={ask} />),
};
export const Searching = {
  render: () =>
    frame(
      <GlobalCalendarView
        {...base}
        days={[{ label: 'Today', events: [days[0]!.events[1]!] }]}
        filters={{ ...CALENDAR_FILTERS, query: 'review', workspace: 'po-studio' }}
      />,
    ),
};
export const NoMatches = {
  render: () => frame(<GlobalCalendarView {...base} days={[]} filters={{ ...CALENDAR_FILTERS, query: 'deploy' }} />),
};
export const OnlyFinished = { render: () => frame(<GlobalCalendarView {...base} days={[]} total={1} />) };
export const Empty = { render: () => frame(<GlobalCalendarView {...base} days={[]} total={0} />) };
export const Loading = { render: () => frame(<GlobalCalendarView {...base} days={[]} total={0} state="loading" />) };
export const Error = { render: () => frame(<GlobalCalendarView {...base} days={[]} total={0} state="error" />) };

// October 2026 from Monday 28 September, with today on Thursday 22 October.
const [triage, reviews, deps] = days[0]!.events;
const notes = days[1]!.events[0]!;
const sync = days[2]!.events[0]!;
const cells = Array.from({ length: 35 }, (_, index) => {
  const date = new Date(2026, 8, 28 + index);
  const weekday = index % 7;
  const runs = [
    ...(weekday === 3 || (weekday === 0 && index > 6) ? [triage!] : []),
    ...(weekday === 0 ? [sync] : []),
    ...(weekday === 3 || weekday === 1 ? [reviews!] : []),
    ...(weekday === 4 || index === 24 ? [deps!] : []),
    ...(index === 30 ? [notes] : []),
  ];
  return {
    key: String(index),
    isoDate: `2026-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
    day: date.getDate(),
    label: date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }),
    weekday: date.toLocaleDateString('en-GB', { weekday: 'short' }),
    outside: date.getMonth() !== 9,
    today: index === 24,
    events: runs,
  };
});
const wide = (node: ReactNode) => <div className="h-[800px] w-full max-w-[1280px]">{node}</div>;

export const Month = {
  render: () => wide(<GlobalCalendarView {...base} mode="month" period="October 2026" cells={cells} />),
};
export const MonthEventOpen = {
  render: () =>
    wide(
      <GlobalCalendarView
        {...base}
        mode="month"
        period="October 2026"
        cells={cells}
        initialOpen="triage"
        runs={runs('triage')}
        onAsk={ask}
      />,
    ),
};
export const Week = {
  render: () =>
    wide(
      <GlobalCalendarView {...base} total={4} mode="week" period="19 Oct to 25 Oct 2026" cells={cells.slice(21, 28)} />,
    ),
};

// Stub actions, so the grids show their create affordances.
const actions = {
  busy: false,
  scope: () => {},
  day: () => {},
  week: () => {},
  today: () => {},
  create: () => {},
  retry: () => {},
  event: () => {},
};
export const MonthWithActions = {
  render: () =>
    wide(<GlobalCalendarView {...base} mode="month" period="October 2026" cells={cells} actions={actions} />),
};
export const WeekWithActions = {
  render: () =>
    wide(
      <GlobalCalendarView
        {...base}
        total={4}
        mode="week"
        period="19 Oct to 25 Oct 2026"
        cells={cells.slice(21, 28)}
        actions={actions}
      />,
    ),
};
/** An agent's busy day: twenty runs, long titles and mixed states on today. */
const busy = Array.from({ length: 20 }, (_, index) => ({
  ...event(
    `busy-${index}`,
    `${String(6 + Math.floor(index / 2)).padStart(2, '0')}:${index % 2 ? '30' : '00'}`,
    index % 3
      ? `Check deploy health ${index + 1}`
      : `Summarise every open pull request that touches the billing service ${index + 1}`,
    'Every 30 minutes',
    'New session',
    'Bugs · po-studio',
    index % 7 === 3 ? 'paused' : index % 5 === 4 ? 'done' : 'Scheduled',
  ),
}));
const busyCells = cells.map((cell) => (cell.today ? { ...cell, events: busy } : cell));
export const MonthBusyDay = {
  render: () =>
    wide(
      <GlobalCalendarView
        {...base}
        total={25}
        mode="month"
        period="October 2026"
        cells={busyCells}
        actions={actions}
      />,
    ),
};
export const WeekBusyDay = {
  render: () =>
    wide(
      <GlobalCalendarView
        {...base}
        total={25}
        mode="week"
        period="19 Oct to 25 Oct 2026"
        cells={busyCells.slice(21, 28)}
        actions={actions}
      />,
    ),
};

// The renderer has no dark switch for this package, so dark targets carry the theme themselves.
const darkTheme = (node: ReactNode) => (
  <>
    <style>{themeCssText(builtinTheme('po-nord-dark')!)}</style>
    {node}
  </>
);
/** Phase 1 target: a first visit with nothing scheduled offers the one next step. */
const emptyWithActions = () => frame(<GlobalCalendarView {...base} days={[]} total={0} actions={actions} />);
export const EmptyWithActions = { render: emptyWithActions };
export const EmptyWithActionsDark = { render: () => darkTheme(emptyWithActions()) };
/**
 * Phase 1 target: Po Cloud is unreachable. Events on this computer stay listed and editable, New event waits
 * for Po Cloud instead of failing silently, and no raw error text reaches the page.
 */
const cloudUnavailable = () =>
  frame(
    <GlobalCalendarView {...base} actions={actions} creating={false}>
      <div className="px-4 pt-3">
        <EmptyState
          size="compact"
          tone="error"
          title="Po Cloud is not reachable"
          description="Events on this computer still work. New events save to Po Cloud, so try again when it is back."
          action={{ label: 'Try again', onAction: () => {} }}
        />
      </div>
    </GlobalCalendarView>,
  );
export const CloudUnavailable = { render: cloudUnavailable };
export const CloudUnavailableDark = { render: () => darkTheme(cloudUnavailable()) };
/** Phase 2 target: a phone-width page has no sideways scroll. */
const narrow = () => (
  <div className="h-[760px] w-[390px]">
    <GlobalCalendarView {...base} actions={actions} />
  </div>
);
export const Narrow = { render: narrow };
export const NarrowDark = { render: () => darkTheme(narrow()) };
/** Phase 2 target: Month chips name their status in words and the add button is visible without hover. */
const monthTarget = () =>
  wide(
    <GlobalCalendarView {...base} total={25} mode="month" period="October 2026" cells={busyCells} actions={actions} />,
  );
export const MonthTarget = { render: monthTarget };
export const MonthTargetDark = { render: () => darkTheme(monthTarget()) };
/** Phase 2 target: a full load failure says what is safe and offers Try again. */
const errorTarget = () => frame(<GlobalCalendarView {...base} days={[]} total={0} state="error" actions={actions} />);
export const ErrorTarget = { render: errorTarget };
export const ErrorTargetDark = { render: () => darkTheme(errorTarget()) };
