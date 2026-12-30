import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
/*
 * Home: what Po is doing, newest first, beside what waits on the person. Fixtures are shaped like
 * the rail's session copy and the host Home read. Each row is the latest state of one session,
 * task or run; there is no event history.
 */
import { AgentAvatar, Badge, Button, CalendarIcon, TaskIcon, WorkflowIcon } from '@agimon-ai/po-web-components';
import type { CSSProperties, ReactNode } from 'react';

import { DashboardTileGrid } from './DashboardTileGrid.tsx';
import { HomeActivity, type HomeActivityProps, type HomeActivityRow, type HomeWaitingRow } from './HomeActivity.tsx';
import { SetupChecklistView } from './SetupChecklist.tsx';
import { StoryFrame } from './Story.fixture.tsx';

const meta = { title: 'Web/Components/HomeActivity', component: HomeActivity, tags: ['style-system', 'mockup'] };
export default meta;

const noop = () => undefined;
const ponytail = { name: 'Ponytail' };
const polo = { name: 'Polo' };

const today: HomeActivityRow[] = [
  {
    id: 'ui-update',
    at: '09:58',
    name: 'ui-update',
    outcome: 'Ready when you are',
    tone: 'neutral',
    actor: ponytail,
    branch: 'main',
    onOpen: noop,
  },
  {
    id: 'ios',
    at: '09:54',
    name: 'ios',
    outcome: 'Waiting for your input',
    tone: 'magenta',
    actor: ponytail,
    branch: 'main',
    onOpen: noop,
  },
  {
    id: 'desktop',
    at: '09:51',
    name: 'desktop',
    outcome: 'Running · 8m',
    tone: 'green',
    actor: ponytail,
    branch: 'main',
    onOpen: noop,
  },
  {
    id: 'polo',
    at: '09:49',
    name: 'polo',
    outcome: 'Waiting for your input',
    tone: 'magenta',
    actor: polo,
    branch: 'main',
    onOpen: noop,
  },
  {
    id: 'release-notes',
    at: '09:40',
    name: 'Update release notes',
    outcome: 'Finished',
    tone: 'green',
    icon: TaskIcon,
    source: 'Tasks',
    onOpen: noop,
  },
  {
    id: 'deploy',
    at: '09:30',
    name: 'Preview deploy',
    outcome: 'Failed: the test step exited with code 1',
    tone: 'red',
    icon: WorkflowIcon,
    source: 'Workflows',
    onOpen: noop,
  },
];

// Only what the person can answer: questions first, then a session that could not start.
const waiting: HomeWaitingRow[] = [
  { id: 'ios', name: 'ios', detail: 'Waiting for your input', waited: '6m', actor: ponytail, onOpen: noop },
  { id: 'polo', name: 'polo', detail: 'Waiting for your input', waited: '11m', actor: polo, onOpen: noop },
  {
    id: 'billing-fix',
    name: 'billing-fix',
    detail: 'Session setup failed',
    waited: '3h 00m',
    failed: true,
    onOpen: noop,
  },
];

/** Twelve agents asking at once: the list shows its first page of 5 and the pager. */
const manyWaiting: HomeWaitingRow[] = Array.from({ length: 12 }, (_, index) => ({
  id: `agent-${String(index)}`,
  name: `agent-${String(index + 1)}`,
  detail: 'Waiting for your input',
  waited: `${String(2 + index * 4)}m`,
  actor: index % 2 === 0 ? ponytail : polo,
  onOpen: noop,
}));

const coverage = 'Each item shows its latest state. Checked 3 of 3 sources on this host at 09:59.';

/**
 * Stands in for the Calendar plugin's body-only tile, framed by Home's tile grid as in production.
 * The real body is `CalendarHomeCardView bodyOnly` in po-calendar, which a core story cannot import.
 */
function ComingUp({
  rows,
  agents = false,
}: {
  rows: readonly { id: string; at: string; title: string }[];
  agents?: boolean;
}) {
  return (
    <DashboardTileGrid
      tiles={[
        {
          id: 'calendar',
          title: 'Coming up',
          icon: CalendarIcon,
          size: 'wide',
          column: 'side',
          body: (
            <div className="flex flex-col gap-2">
              {rows.length === 0 ? <p className="text-base text-po-dim">Nothing scheduled.</p> : null}
              {rows.length > 0 ? (
                <ul className="space-y-2">
                  {rows.map((row) => (
                    <li key={row.id} className="flex gap-3 text-base">
                      <span className="w-16 shrink-0 text-sm text-po-dim tabular-nums">{row.at}</span>
                      <span className="min-w-0 break-words text-po-text">{row.title}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <Button variant="ghost" size="sm" className="-ml-2.5 self-start">
                Open Calendar
              </Button>
            </div>
          ),
        },
        ...(agents
          ? [
              {
                id: 'agents',
                title: 'Your agents',
                column: 'side' as const,
                body: (
                  <div className="flex flex-col gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <AgentAvatar name="Polo" />
                      <div className="min-w-0 flex-1">
                        <p className="break-words font-semibold text-po-hi">Polo</p>
                        <p className="text-po-dim">Coordinator</p>
                      </div>
                      <Badge>Personal</Badge>
                    </div>
                    <Button variant="outline" size="sm" className="self-start">
                      View profiles
                    </Button>
                  </div>
                ),
              },
            ]
          : []),
      ]}
    />
  );
}

const upcoming = (
  <ComingUp
    rows={[
      { id: 'review', at: '11:00', title: 'Review changes' },
      { id: 'ship', at: 'Thu 14:30', title: 'Ship release notes' },
    ]}
  />
);

const populated: HomeActivityProps = {
  summary: 'Po finished 3 things today. 3 things would like your eye, whenever you are ready.',
  activity: today,
  waiting,
  coverage,
  onShowEarlier: noop,
  aside: upcoming,
};

const frame = 'min-h-screen w-screen bg-po-bg';

function Themed({ dark, children }: { dark: boolean; children: ReactNode }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  return (
    <div style={{ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties}>
      <StoryFrame className={frame}>{children}</StoryFrame>
    </div>
  );
}

function Preview({ dark = false, ...props }: HomeActivityProps & { dark?: boolean }) {
  return (
    <Themed dark={dark}>
      <HomeActivity {...props} />
    </Themed>
  );
}

export const Playground = { render: () => <Preview {...populated} /> };
export const Dark = { render: () => <Preview {...populated} dark /> };
export const AllCaughtUp = {
  render: () => (
    <Preview
      summary="Po has things in hand. Nothing needs you right now."
      activity={today
        .filter((row) => row.tone !== 'red')
        .map((row) => ({ ...row, tone: 'green' as const, outcome: row.actor ? 'Done · waiting for you' : 'Finished' }))}
      waiting={[]}
      coverage={coverage}
      aside={<ComingUp rows={[]} />}
    />
  ),
};
export const FirstDay = {
  render: () => (
    <Preview
      summary="Start a session and Po will keep track of it here."
      activity={[]}
      waiting={[]}
      coverage="Each item shows its latest state. Nothing from Tasks, Workflows and Team yet."
      aside={<ComingUp rows={[]} />}
    />
  ),
};
export const PartialCoverage = {
  render: () => (
    <Preview
      {...populated}
      dark
      summary="Po finished 3 things today. 2 things would like your eye, whenever you are ready."
      activity={today.filter((row) => row.source !== 'Workflows')}
      waiting={waiting.filter((row) => !row.failed)}
      coverage="Each item shows its latest state. Checked 2 of 3 sources on this host at 09:59. Workflows could not be read."
    />
  ),
};
export const Loading = { render: () => <Preview {...populated} loading dark /> };
export const Narrow = {
  parameters: { viewport: { width: 390, height: 844 } },
  render: () => <Preview {...populated} dark />,
};
export const AgentsBelowComingUp = {
  parameters: { viewport: { width: 1400, height: 900 } },
  render: () => <Preview {...populated} aside={<ComingUp rows={[]} agents />} dark />,
};
/** A busy day: 19 rows and 12 asks, so each list shows its first page and the pager. */
export const BusyDay = {
  render: () => (
    <Preview
      {...populated}
      dark
      summary="Po finished 19 things today. 12 things would like your eye, whenever you are ready."
      waiting={manyWaiting}
      activity={[
        today[0]!,
        ...Array.from({ length: 18 }, (_, index): HomeActivityRow => ({
          id: `review-${String(index)}`,
          at: `09:${String(50 - index * 2).padStart(2, '0')}`,
          name: 'You are a code reviewer. Review code against the provided rules and return violations as JSON',
          outcome: 'Finished',
          tone: 'green',
          source: 'Team',
          onOpen: noop,
        })),
      ]}
    />
  ),
};

/** Just after first run with the model skipped: the checklist leads Home until it is done or three days pass. */
const justStarted: HomeActivityProps = {
  summary: 'Po has things in hand. Nothing needs you right now.',
  activity: [{ ...today[0]!, outcome: 'Ready when you are', actor: polo }],
  waiting: [],
  coverage,
  aside: <ComingUp rows={[]} agents />,
  lead: (
    <SetupChecklistView
      status={{ model: 'missing', person: { name: '', synced: false } }}
      className="w-full"
      onConnect={noop}
      onSaveName={async () => true}
    />
  ),
};
export const GettingStarted = { render: () => <Preview {...justStarted} /> };
export const GettingStartedDark = { render: () => <Preview {...justStarted} dark /> };
export const GettingStartedNarrow = {
  parameters: { viewport: { width: 390, height: 844 } },
  render: () => <Preview {...justStarted} dark />,
};
export const OperationalHealthy = {
  render: () => (
    <Preview
      summary="1 completed · 0 blocked · 0 need you · 0 objectives at risk"
      coverage={coverage}
      waiting={[]}
      activity={[{ ...today[0]!, outcome: 'Completed' }]}
    />
  ),
};
