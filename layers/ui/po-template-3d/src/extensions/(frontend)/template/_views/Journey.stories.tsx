import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useState, useRef, type ComponentProps } from 'react';

import { JourneyDashboard as Dashboard } from './JourneyDashboard.fixture';
import { JourneyTheme, JourneyAttentionProvider } from './JourneyGlobal.fixture';
import type { Navigation } from './JourneyNavigation.fixture';
function JourneyDashboard(props: ComponentProps<typeof Dashboard>) {
  return (
    <JourneyTheme.Provider value={storyTheme}>
      <JourneyAttentionProvider>
        <Dashboard {...props} />
      </JourneyAttentionProvider>
    </JourneyTheme.Provider>
  );
}
export const meta = {
  title: 'Studio/Outback/Journey',
  component: JourneyDashboard,
  tags: ['style-system', 'mockup'],
  parameters: { layout: 'fullscreen' },
};
export default meta;

export const Camp = { render: () => <JourneyDashboard /> };
export const Empty = { render: () => <JourneyDashboard count={0} /> };
export const Solo = { render: () => <JourneyDashboard count={1} /> };
export const FullCamp = { render: () => <JourneyDashboard count={8} /> };
export const Visitor = { render: () => <JourneyDashboard count={9} chat="visitor-9" /> };
export const Overflow = { render: () => <JourneyDashboard count={10} chat="visitor-10" /> };
export const LargeRoster = { render: () => <JourneyDashboard count={100} sheet="sessions" /> };
export const ReducedMotion = { render: () => <JourneyDashboard reduced /> };
export const InterruptedTravel = {
  render: () => <JourneyDashboard chat="po" delay={1400} draft="Keep this with Po" />,
};
export const Appearance = { render: () => <JourneyDashboard sheet="settings" /> };
export const Home = { render: () => <JourneyDashboard sheet="home" /> };
export const Sessions = { render: () => <JourneyDashboard sheet="sessions" /> };
export const Create = { render: () => <JourneyDashboard sheet="create" /> };
export const Stream = { render: () => <JourneyDashboard chat="mira" /> };
export const Play = { render: () => <JourneyDashboard chat="tuck" draft="Check the build" /> };
export const Tools = { render: () => <JourneyDashboard chat="mira" sheet="tools" /> };
export const Worktrees = { render: () => <JourneyDashboard chat="mira" sheet="git" /> };
export const Activity = { render: () => <JourneyDashboard chat="mira" sheet="activity" /> };
export const Requests = { render: () => <JourneyDashboard sheet="requests" /> };
export const PreferencesOverChat = {
  render: () => <JourneyDashboard chat="po" sheet="settings" draft="Review later" />,
};
export const Recovery = { render: () => <JourneyDashboard chat="mira" draft="Review later" lost /> };
export const Monitor = { render: () => <JourneyDashboard sheet="monitor" /> };
export const Queue = { render: () => <JourneyDashboard chat="tuck" sheet="queue" /> };
export const GlobalCalendar = { render: () => <JourneyDashboard sheet="calendar" /> };
export const Metrics = { render: () => <JourneyDashboard sheet="metrics" via={['settings']} /> };
export const Actions = { render: () => <JourneyDashboard chat="po" initialActions draft="Review the camp" /> };
export const CustomAndAnonymous = { render: () => <JourneyDashboard mixed /> };
export const GitFromTools = { render: () => <JourneyDashboard chat="mira" via={['activity', 'tools']} sheet="git" /> };
export const QueueFromRoster = { render: () => <JourneyDashboard chat="tuck" via={['sessions']} sheet="queue" /> };
export const QueueFromMonitor = { render: () => <JourneyDashboard chat="mira" via={['monitor']} sheet="queue" /> };
export const SessionCalendar = { render: () => <JourneyDashboard chat="tuck" sheet="sessionCalendar" /> };
export const Document = { render: () => <JourneyDashboard chat="po" sheet="document" /> };
export const ImagePreview = { render: () => <JourneyDashboard chat="mira" sheet="image" /> };
export const Tasks = { render: () => <JourneyDashboard chat="mira" sheet="tasks" /> };
export const Author = { render: () => <JourneyDashboard chat="mira" sheet="author" /> };

function OwnerSwitch() {
  const [{ owner, restored }, change] = useState<{ owner: string; restored?: Navigation }>({ owner: 'Ari' });
  const saved = useRef(new Map<string, Navigation>());
  return (
    <>
      <JourneyDashboard
        key={owner}
        restored={restored}
        checkpoint={(state) => saved.current.set(owner, state)}
        chat="po"
        draft={owner === 'Ari' ? 'Private notes' : ''}
      />
      <select
        style={{ position: 'fixed', left: 6, top: 8, zIndex: 45, maxWidth: 92, minHeight: 44 }}
        aria-label="Preview owner"
        value={owner}
        onChange={(event) => change({ owner: event.target.value, restored: saved.current.get(event.target.value) })}
      >
        <option>Ari</option>
        <option>Lee</option>
      </select>
    </>
  );
}
export const OwnerChange = { render: () => <OwnerSwitch /> };
