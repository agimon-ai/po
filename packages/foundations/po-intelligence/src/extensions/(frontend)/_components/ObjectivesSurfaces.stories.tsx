import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Panel, PanelBody, PanelHeader } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { decisionItem, reportItem, viewItem } from '../_lib/objectivesModel';
import { useObjectivesClient } from '../_lib/useObjectivesClient';
import { Corrections as CorrectionsSheet } from './Corrections';
import {
  corrections,
  objectivesRequest,
  overview,
  positions,
  report,
  reportRows,
  type Scenario,
} from './objectives.fixtures';
import { ObjectivesPage, ObjectivesTile } from './ObjectivesSurfaces';

const meta = { title: 'Web/Objectives', tags: ['style-system'] };
export default meta;

function overviewRequest(scenario: Scenario): (input: string, init?: RequestInit) => Promise<Response> {
  const base = objectivesRequest(scenario);
  return async (input, init) => {
    const path = input.split('?')[0]!;
    if (scenario === 'filled' && path.endsWith('/overview'))
      return Response.json({
        alerts: overview.alerts ?? [],
        reports: overview.reports ?? [],
        positions: overview.positions,
      });
    if (scenario === 'filled' && path.endsWith('/decisions'))
      return Response.json({ decisions: overview.decisions, positions: overview.positions });
    if (scenario === 'filled' && path.endsWith('/views'))
      return Response.json({ views: overview.views, positions: overview.positions });
    if (scenario === 'filled' && path.includes('/reports/'))
      return Response.json({ report, rows: reportRows, positions: overview.positions });
    return base(input, init);
  };
}

const slotProps = (scenario: Scenario, withOverview = false): WebPluginSlotProps =>
  ({
    dashboardApi: {
      key: 'story',
      request: withOverview ? overviewRequest(scenario) : objectivesRequest(scenario),
    },
    openSession: () => undefined,
  }) as unknown as WebPluginSlotProps;

function TileStory({ scenario }: { scenario: Scenario }) {
  const [props] = useState(() => slotProps(scenario));
  return (
    <Panel>
      <PanelHeader>
        <span className="flex-1 text-base font-semibold text-po-hi">Objectives</span>
      </PanelHeader>
      <PanelBody>
        <ObjectivesTile {...props} openPage={() => undefined} />
      </PanelBody>
    </Panel>
  );
}

const Tiles = ({ scenarios }: { scenarios: readonly Scenario[] }) => (
  <main className="min-h-screen w-screen bg-po-bg p-6 text-po-text">
    <div className="mx-auto grid max-w-md gap-4">
      {scenarios.map((scenario) => (
        <TileStory key={scenario} scenario={scenario} />
      ))}
    </div>
  </main>
);

function PageStory({
  scenario = 'filled',
  start,
  withOverview = false,
}: {
  scenario?: Scenario;
  start?: string;
  withOverview?: boolean;
}) {
  const [props] = useState(() => slotProps(scenario, withOverview));
  const [item, setItem] = useState(start);
  return (
    <main className="min-h-screen w-screen bg-po-bg text-po-text">
      <ObjectivesPage
        {...props}
        {...(item === undefined ? {} : { pageItemId: item })}
        openPage={(_page: string, next?: string) => setItem(next)}
      />
    </main>
  );
}

function CorrectionsStory() {
  const [request] = useState(() => objectivesRequest('filled'));
  const client = useObjectivesClient(request);
  const page = { positionId: 'director', tenure: 1, viewId: 'week', title: 'Sales this week', createdAt: 0 };
  return (
    <main className="min-h-screen w-screen bg-po-bg p-6">
      <CorrectionsSheet
        client={client}
        page={{ ...page, version: 3, document: '', corrections, positions }}
        defaultOpen
      />
    </main>
  );
}

export const Tile = { render: () => <Tiles scenarios={['filled']} /> };
export const TileStates = {
  render: () => <Tiles scenarios={['empty', 'offline', 'failed', 'owner-only', 'loading']} />,
};
export const List = { render: () => <PageStory /> };
export const Overview = { render: () => <PageStory withOverview /> };
export const Report = { render: () => <PageStory start={reportItem(report)} withOverview /> };
export const AssistantPage = { render: () => <PageStory start={viewItem('director', 'week')} /> };
export const SecondAssistantPage = { render: () => <PageStory start={viewItem('support', 'kept')} /> };
export const Corrections = { render: () => <CorrectionsStory /> };
export const Decision = { render: () => <PageStory start={decisionItem('raise')} /> };
export const LostReply = { render: () => <PageStory scenario="lost-reply" start={decisionItem('raise')} /> };
