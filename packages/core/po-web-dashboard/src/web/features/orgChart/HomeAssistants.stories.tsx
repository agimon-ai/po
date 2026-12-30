import { useState } from 'react';

import { orgChartGraph } from '../../lib/orgChartGraph';
import { OrgChartCanvas, type OrgCanvasSelection } from './OrgChartCanvas';

const meta = { title: 'Web/HomeAssistants', tags: ['style-system', 'mockup'] };
export default meta;

const portrait = new URL('../onboarding/avatars/po.png', import.meta.url).href;
const graph = orgChartGraph([
  {
    id: 'local',
    name: 'Home',
    coverage: 'live',
    coordination: {
      revision: 1,
      homeSeat: { status: 'live', sessionId: 'po', name: 'Po' },
      workspaces: [
        {
          kind: 'session',
          id: 'home',
          name: 'Home',
          available: true,
          reporting: { status: 'implicit-home' },
          seat: { status: 'unassigned' },
        },
      ],
      reviews: [],
    },
    workspaces: [{ id: 'home', name: 'Home' }],
    sessions: [
      { id: 'po', workspaceId: 'home', name: 'Po' },
      { id: 'po-notes', workspaceId: 'home', name: 'Po Notes', assistant: true, dormant: true },
      { id: 'chat', workspaceId: 'home', name: 'Plan a quiet weekend' },
    ],
  },
]);

function HomeAssistants() {
  const [selection, setSelection] = useState<OrgCanvasSelection | null>(null);
  return (
    <section className="grid w-screen min-w-0 gap-2 text-po-hi">
      <OrgChartCanvas
        graph={graph}
        sessionIds={['po', 'po-notes']}
        imageFor={() => portrait}
        height={336}
        selection={selection ?? undefined}
        onSelect={setSelection}
      />
    </section>
  );
}

export const HomePair = { render: () => <HomeAssistants /> };
