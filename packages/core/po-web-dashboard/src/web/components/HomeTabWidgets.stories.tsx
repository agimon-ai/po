/* The shipped Home with assistant-filled tabs: the real page, strip and widgets over fixture data. */
import type { HomeTabView } from '@agimon-ai/po-core/sessionProtocol';
import { Tabs, TabsContent } from '@agimon-ai/po-web-components';

import { HOME_TODAY_TAB } from '../lib/homeTabs';
import { HomeActivity } from './HomeActivity.tsx';
import { HomeTabStrip } from './HomeTabStrip.tsx';
import { HomeTabWidgets } from './HomeTabWidgets.tsx';
import { StoryFrame, storyTheme } from './Story.fixture.tsx';

const noop = () => undefined;
const updatedAt = new Date(2026, 8, 7, 9, 55).getTime();
const launch: HomeTabView = {
  id: 'launch',
  title: 'Launch',
  requestedBy: 'person',
  widgets: [
    {
      id: 'left',
      title: 'Still to do',
      column: 'main',
      updatedAt,
      updatedBy: 'Polo',
      content: {
        type: 'list',
        rows: [
          { title: 'App Store screenshots', detail: 'Ponytail is on it', agent: 'Ponytail', at: '11:00' },
          { title: 'Release notes', detail: 'Needs a final read', agent: 'Polo' },
          { title: 'Support replies' },
        ],
      },
    },
    {
      id: 'note',
      title: 'Plan',
      column: 'main',
      updatedAt,
      content: { type: 'text', text: 'Ship on Thursday.\nHold if the iOS build fails.' },
    },
    {
      id: 'readiness',
      title: 'Launch readiness',
      column: 'side',
      updatedAt,
      updatedBy: 'Polo',
      content: { type: 'progress', label: '9 of 12 done', percent: 75 },
    },
    {
      id: 'numbers',
      title: 'Builds',
      column: 'side',
      updatedAt,
      updatedBy: 'Juniper',
      content: {
        type: 'stats',
        stats: [
          { label: 'Passed', value: '14' },
          { label: 'Failed', value: '1' },
        ],
      },
    },
  ],
};
const reading: HomeTabView = { id: 'reading', title: 'Reading', requestedBy: 'person', widgets: [] };
const tabs = [launch, reading].map((tab) => ({ key: tab.id, label: tab.title, tab }));

function HomeWithTabs({ scheme, initialTab = HOME_TODAY_TAB }: { scheme: 'light' | 'dark'; initialTab?: string }) {
  return (
    <div style={storyTheme(scheme)}>
      <StoryFrame className="flex min-h-screen w-screen flex-col bg-po-bg font-sans text-base text-po-text">
        <Tabs defaultValue={initialTab} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <HomeActivity
            tabs={{
              today: HOME_TODAY_TAB,
              strip: <HomeTabStrip tabs={tabs} waiting={1} onAsk={noop} />,
              panels: tabs.map(({ key, tab }) => (
                <TabsContent key={key} value={key}>
                  <HomeTabWidgets tab={tab} />
                </TabsContent>
              )),
            }}
            summary="Po finished 1 thing today. 1 thing would like your eye."
            coverage="Checked this computer."
            activity={[{ id: 'r', at: '09:58', name: 'ui-update', outcome: 'Ready when you are', tone: 'green' }]}
            waiting={[{ id: 'a', name: 'ios', detail: 'Waiting for your input', waited: '6m', onOpen: noop }]}
          />
        </Tabs>
      </StoryFrame>
    </div>
  );
}

const meta = { title: 'Web/Components/HomeTabWidgets', component: HomeWithTabs, tags: ['style-system'] };
export default meta;

const parameters = { viewport: { width: 1280, height: 800 } };
export const Playground = { parameters, render: () => <HomeWithTabs scheme="light" /> };
export const Filled = { parameters, render: () => <HomeWithTabs scheme="light" initialTab="launch" /> };
export const FilledDark = { parameters, render: () => <HomeWithTabs scheme="dark" initialTab="launch" /> };
export const Empty = { parameters, render: () => <HomeWithTabs scheme="dark" initialTab="reading" /> };
