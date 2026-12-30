import { Button, CalendarIcon, Panel, TaskIcon } from '@agimon-ai/po-web-components';
import { useRef, useState } from 'react';

import type { DashboardTileView } from './DashboardTileGrid.tsx';
import { StoryFrame } from './Story.fixture.tsx';
import { WorkspaceView, type WorkspaceViewProps } from './WorkspacePage.tsx';

const meta = { title: 'Web/Components/WorkspacePage', component: WorkspaceView, tags: ['style-system', 'mockup'] };
export default meta;

const tiles: DashboardTileView[] = [
  {
    id: 'calendar',
    title: 'Calendar',
    icon: CalendarIcon,
    size: 'wide',
    column: 'side',
    body: <p>11:00 · Review the Acme release</p>,
  },
  {
    id: 'acme',
    title: 'Acme',
    icon: TaskIcon,
    column: 'main',
    size: 'small',
    body: <p>Two workflows ready for a look.</p>,
  },
  {
    id: 'search',
    title: 'Search Console',
    size: 'large',
    column: 'main',
    body: <p>Search performance for example.com is up to date.</p>,
  },
];

function Preview(props: Partial<WorkspaceViewProps>) {
  return (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <WorkspaceView title="Acme" tiles={tiles} {...props} />
    </StoryFrame>
  );
}

export const Playground = { render: () => <Preview /> };
export const Empty = { render: () => <Preview tiles={[]} /> };
export const Loading = { render: () => <Preview state="loading" /> };
export const Missing = { render: () => <Preview state="missing" /> };
export const Offline = { render: () => <Preview state="unavailable" /> };
export const Error = {
  render: () => <Preview state="error" error="The workspace composition could not be verified." />,
};
export const Narrow = {
  parameters: { viewport: { width: 390, height: 844 } },
  render: () => <Preview onShowSessions={() => undefined} />,
};

function ReportingJourney({ owner = true }: { owner?: boolean }) {
  const [chart, setChart] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const reporting = <p>Coordinator seat: Rowan (Dormant). Reporting is paused. Home has not taken over.</p>;
  return (
    <main className="min-h-screen bg-po-bg p-4">
      <section hidden={chart}>
        <WorkspaceView
          title="Build"
          tiles={[
            {
              id: 'reporting',
              title: 'Organization and reporting',
              size: 'wide',
              icon: TaskIcon,
              body: (
                <>
                  {reporting}
                  <p>{owner ? 'Repository declaration could not be read.' : 'Repository reporting needs attention.'}</p>
                  <Button className="min-h-11" ref={trigger} onClick={() => setChart(true)}>
                    Show in chart
                  </Button>
                </>
              ),
            },
          ]}
        />
      </section>
      {chart ? (
        <Panel className="grid gap-3 p-4">
          <h2>Studio Mac / Build</h2>
          {reporting}
          <Button
            className="min-h-11"
            onClick={() => {
              setChart(false);
              requestAnimationFrame(() => trigger.current?.focus());
            }}
          >
            Back to Build
          </Button>
        </Panel>
      ) : null}
    </main>
  );
}

export const ReportingTile = { render: () => <ReportingJourney /> };
export const ReportingTileRestricted = { render: () => <ReportingJourney owner={false} /> };
