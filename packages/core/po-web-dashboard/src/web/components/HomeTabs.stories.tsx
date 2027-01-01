/*
 * Design target for the cockpit's customizable Home: tabs the person asks for, filled by their assistant.
 * There is no edit mode: widgets are arranged by the assistant. Runtime code never imports this file.
 */
import {
  AgentAvatar,
  Button,
  CalendarIcon,
  EmptyState,
  NavTabBadge,
  Progress,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TaskIcon,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { DashboardTileGrid, type DashboardTileView } from './DashboardTileGrid.tsx';
import { StoryFrame, storyTheme } from './Story.fixture.tsx';

const noop = () => undefined;

interface HomeTab {
  key: string;
  label: string;
  waiting?: number;
  tiles: readonly DashboardTileView[];
}

function Rows({ rows }: { rows: readonly { title: string; detail: string; agent?: string; at?: string }[] }) {
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((row) => (
        <li key={row.title} className="flex min-w-0 items-center gap-3">
          {row.agent ? <AgentAvatar name={row.agent} size="sm" /> : null}
          <div className="min-w-0 flex-1">
            <p className="break-words font-medium text-po-hi">{row.title}</p>
            <p className="break-words text-sm text-po-dim">{row.detail}</p>
          </div>
          {row.at ? <span className="shrink-0 text-sm text-po-dim tabular-nums">{row.at}</span> : null}
        </li>
      ))}
    </ul>
  );
}

/** A widget an assistant filled says who wrote it and when, so stale content is visible. */
function Filled({ by, at, children }: { by: string; at: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      {children}
      <p className="text-sm text-po-dim">
        {by} updated this at {at}
      </p>
    </div>
  );
}

const home: HomeTab = {
  key: 'home',
  label: 'Today',
  waiting: 2,
  tiles: [
    {
      id: 'today',
      title: 'Today',
      icon: TaskIcon,
      column: 'main',
      body: (
        <Rows
          rows={[
            { title: 'ui-update', detail: 'Ready when you are', agent: 'Ponytail', at: '09:58' },
            { title: 'desktop', detail: 'Running · 8m', agent: 'Ponytail', at: '09:51' },
            { title: 'Update release notes', detail: 'Finished', agent: 'Polo', at: '09:40' },
            { title: 'Preview deploy', detail: 'Failed: the test step exited with code 1', agent: 'Polo', at: '09:30' },
          ]}
        />
      ),
    },
    {
      id: 'waiting',
      title: 'Waiting for you',
      column: 'side',
      body: (
        <Rows
          rows={[
            { title: 'ios', detail: 'Waiting for your input', agent: 'Ponytail', at: '6m' },
            { title: 'polo', detail: 'Waiting for your input', agent: 'Polo', at: '11m' },
          ]}
        />
      ),
    },
    {
      id: 'calendar',
      title: 'Coming up',
      icon: CalendarIcon,
      column: 'side',
      body: (
        <Rows
          rows={[
            { title: 'Review changes', detail: 'Today', at: '11:00' },
            { title: 'Ship release notes', detail: 'Thursday', at: '14:30' },
          ]}
        />
      ),
    },
  ],
};
const launch: HomeTab = {
  key: 'launch',
  label: 'Launch',
  tiles: [
    {
      id: 'left',
      title: 'Still to do',
      icon: TaskIcon,
      column: 'main',
      body: (
        <Filled by="Polo" at="09:55">
          <Rows
            rows={[
              { title: 'App Store screenshots', detail: 'Ponytail is on it', agent: 'Ponytail' },
              { title: 'Release notes', detail: 'Needs a final read', agent: 'Polo' },
              { title: 'Support replies', detail: 'Not started' },
            ]}
          />
        </Filled>
      ),
    },
    {
      id: 'readiness',
      title: 'Launch readiness',
      column: 'side',
      body: (
        <Filled by="Polo" at="09:55">
          <p className="text-xl font-semibold text-po-hi">9 of 12 done</p>
          <Progress aria-label="Launch readiness" value={75} />
        </Filled>
      ),
    },
    {
      id: 'builds',
      title: 'Builds',
      icon: WorkflowIcon,
      column: 'side',
      body: (
        <Filled by="Juniper" at="09:48">
          <Rows
            rows={[
              { title: 'iOS', detail: 'Passed', at: '09:46' },
              { title: 'Desktop', detail: 'Passed', at: '09:31' },
            ]}
          />
        </Filled>
      ),
    },
  ],
};
const team: HomeTab = {
  key: 'team',
  label: 'Team',
  tiles: [
    {
      id: 'org',
      title: 'Org chart',
      column: 'main',
      onOpen: noop,
      body: (
        <div className="flex flex-col items-center py-4">
          <div className="flex items-center gap-3 rounded-lg border border-po-border-soft px-4 py-3">
            <AgentAvatar name="Polo" coordinator />
            <div>
              <p className="font-semibold text-po-hi">Polo</p>
              <p className="text-sm text-po-dim">Coordinator</p>
            </div>
          </div>
          <div aria-hidden className="h-5 w-px bg-po-border" />
          <div className="grid w-full max-w-lg grid-cols-2 gap-4 border-t border-po-border pt-5">
            {[
              ['Ponytail', 'Product and UI'],
              ['Juniper', 'Release and QA'],
            ].map(([name, role]) => (
              <div key={name} className="flex items-center gap-3 rounded-lg border border-po-border-soft px-4 py-3">
                <AgentAvatar name={name!} />
                <div className="min-w-0">
                  <p className="font-semibold text-po-hi">{name}</p>
                  <p className="text-sm text-po-dim">{role}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      ),
    },
  ],
};
const custom: readonly HomeTab[] = [home, launch, team, { key: 'reading', label: 'Reading', tiles: [] }];

function HomeTabsPage({
  scheme,
  tabs = custom,
  initialTab = 'home',
}: {
  scheme: 'light' | 'dark';
  tabs?: readonly HomeTab[];
  initialTab?: string;
}) {
  return (
    <div style={storyTheme(scheme)}>
      <StoryFrame className="min-h-screen w-screen bg-po-bg font-sans text-base text-po-text">
        <Tabs
          defaultValue={initialTab}
          className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6 md:px-8 md:py-8"
        >
          <div>
            <h1 className="text-2xl font-semibold text-po-hi">Home</h1>
            <p className="mt-1 text-po-dim">
              Po finished 3 things today. 2 things would like your eye, whenever you are ready.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-po-border-soft pb-3">
            <TabsList aria-label="Home tabs" className="flex-wrap">
              {tabs.map((tab) => (
                <TabsTrigger key={tab.key} value={tab.key}>
                  {tab.label}
                  {tab.waiting ? <NavTabBadge ask>{tab.waiting}</NavTabBadge> : null}
                </TabsTrigger>
              ))}
            </TabsList>
            <Button variant="ghost" size="sm" onClick={noop}>
              Ask Po to change Home
            </Button>
          </div>
          {tabs.map((tab) => (
            <TabsContent key={tab.key} value={tab.key}>
              {tab.tiles.length > 0 ? (
                <DashboardTileGrid tiles={tab.tiles} />
              ) : (
                <EmptyState
                  title={'Nothing in ' + tab.label + ' yet'}
                  description="Tell Po what you want to see here and it will fill this tab."
                />
              )}
            </TabsContent>
          ))}
        </Tabs>
      </StoryFrame>
    </div>
  );
}

const meta = { title: 'Web/Components/HomeTabs', component: HomeTabsPage, tags: ['style-system', 'mockup'] };
export default meta;

const parameters = { viewport: { width: 1280, height: 800 } };
export const Playground = { parameters, render: () => <HomeTabsPage scheme="light" /> };
export const Dark = { parameters, render: () => <HomeTabsPage scheme="dark" /> };
export const Default = { parameters, render: () => <HomeTabsPage scheme="light" tabs={[home]} /> };
export const Launch = { parameters, render: () => <HomeTabsPage scheme="light" initialTab="launch" /> };
export const LaunchDark = { parameters, render: () => <HomeTabsPage scheme="dark" initialTab="launch" /> };
export const Team = { parameters, render: () => <HomeTabsPage scheme="light" initialTab="team" /> };
export const EmptyTab = { parameters, render: () => <HomeTabsPage scheme="dark" initialTab="reading" /> };
