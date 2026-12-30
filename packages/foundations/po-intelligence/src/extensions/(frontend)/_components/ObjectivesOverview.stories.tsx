import { Panel, PanelBody, PanelHeader } from '@agimon-ai/po-web-components';

import { overview, report, reportRows } from './objectives.fixtures';
import { ObjectivesRows, ReportCard } from './ObjectivesSurfaces';

/** Waits for the owner's approval: alerts, reports and decisions by team. */
const meta = { title: 'Web/Objectives overview', tags: ['style-system', 'mockup'] };
export default meta;

export const Overview = {
  render: () => (
    <main className="min-h-screen w-screen bg-po-bg p-6 text-po-text">
      <div className="mx-auto grid max-w-3xl items-start gap-6 sm:grid-cols-2">
        <Panel>
          <PanelHeader>
            <span className="flex-1 text-base font-semibold text-po-hi">Objectives</span>
          </PanelHeader>
          <PanelBody>
            <ObjectivesRows list={overview} onOpen={() => undefined} />
          </PanelBody>
        </Panel>
        <ReportCard report={report} rows={reportRows} positions={overview.positions} />
      </div>
    </main>
  ),
};
