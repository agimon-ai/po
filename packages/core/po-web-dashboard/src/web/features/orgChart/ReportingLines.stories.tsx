import { useT } from '@agimon-ai/po-core/web';
import { applyTheme, builtinTheme, THEME_ATTRIBUTE } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect, useState } from 'react';

import { orgChartGraph } from '../../lib/orgChartGraph';
import type { OrgChartHost } from '../../lib/orgChartModel';
import { reportingTree } from '../../lib/reportingTree';
import { AssistantDecisionInspector } from './AssistantDecisionInspector';
import type { OrgCanvasSelection } from './OrgChartCanvas';
import { inspectorModel, parsePeerId, peerId } from './orgChartInspectorModel';
import { OrgChartWorkbench } from './OrgChartWorkbench';
import { ReportingLines } from './ReportingLines';

const meta = { title: 'Web/ReportingLines', tags: ['style-system', 'mockup'] };
export default meta;

type Row = NonNullable<OrgChartHost['coordination']>['workspaces'][number];
type Position = NonNullable<Row['positions']>[number];

const team: [id: string, name: string, title: string][] = [
  ['juno', 'Juno Park', 'Editorial'],
  ['kai', 'Kai Moreno', 'LinkedIn publishing'],
  ['ines', 'Ines Costa', 'Direct outreach'],
  ['theo', 'Theo Brandt', 'Partnerships'],
  ['mara', 'Mara Quinn', 'Social and community'],
];
const empty = (id: string, name: string): Row => ({
  id,
  name,
  available: true,
  seat: { status: 'unassigned' },
  reporting: { status: 'implicit-home' },
});

function studio({ paused = false, stale = false }: { paused?: boolean; stale?: boolean } = {}): OrgChartHost {
  const member = (id: string, title: string): Position => ({
    id,
    title,
    role: 'member',
    reportsTo: 'manager',
    filled: true,
    holderSessionId: id,
    team: 0,
    ...(paused && id === 'theo' ? { lineSuspended: true } : {}),
  });
  const workspaces: Row[] = [
    { ...empty('home', 'Default'), kind: 'session' },
    empty('atlas', 'Atlas'),
    {
      ...empty('growth', 'Growth'),
      decisionBoundary: 'Publish approved drafts. Ask the director before changing budgets.',
      decisionBoundaryAuthor: { kind: 'owner' },
      decisionBoundaryToken: 'growth-token',
      positions: [
        ...team.map(([id, name, title]) => member(id, name + ' · ' + title)),
        { id: 'writer', title: 'Technical content', role: 'member', reportsTo: 'manager', filled: false, team: 0 },
        {
          id: 'manager',
          title: 'Rowan Hale · Manager',
          role: 'lead',
          reportsTo: 'director',
          filled: true,
          holderSessionId: 'rowan',
          team: 6,
        },
      ],
    },
    {
      ...empty('executive', 'Executive'),
      positions: [
        { id: 'director', title: 'Director', role: 'lead', filled: true, holderSessionId: 'morgan', team: 1 },
      ],
    },
    ...['Harbour', 'Lantern', 'Meridian'].map((name) => empty(name.toLowerCase(), name)),
    { ...empty('quill', 'Quill'), seat: { status: 'live', sessionId: 'sol', name: 'Sol Adler' } },
  ];
  return {
    id: 'studio',
    name: 'Studio Mac',
    coverage: stale ? 'stale' : 'live',
    workspaces: workspaces.map(({ id, name }) => ({ id, name })),
    sessions: [
      { id: 'morgan', workspaceId: 'executive', name: 'Morgan Lee', assistant: true },
      { id: 'rowan', workspaceId: 'growth', name: 'Rowan Hale', assistant: true },
      { id: 'sol', workspaceId: 'quill', name: 'Sol Adler', assistant: true },
      ...team.map(([id, name]) => ({ id, workspaceId: 'growth', name, assistant: true, dormant: id === 'mara' })),
    ],
    coordination: { revision: 4, homeSeat: { status: 'unassigned' }, reviews: [], workspaces },
  };
}

function Chart({
  host = studio(),
  initial,
  sessionIds = ['rowan'],
}: {
  host?: OrgChartHost;
  initial?: OrgCanvasSelection;
  sessionIds?: string[];
}) {
  const t = useT();
  const [selection, setSelection] = useState(initial);
  const graph = orgChartGraph([host]);
  const tree = reportingTree([host], host.id)!;
  const model = selection && inspectorModel(graph, [host], selection, t, undefined, tree);
  return (
    <main className="min-h-screen w-screen max-w-full min-w-0 bg-po-bg p-4 text-po-text">
      <OrgChartWorkbench
        canvas={
          <ReportingLines
            tree={tree}
            sessionIds={sessionIds}
            dimmed={host.coverage === 'stale'}
            onSelect={setSelection}
            {...(selection === undefined ? {} : { selection })}
          />
        }
        inspector={
          model && (
            <AssistantDecisionInspector
              key={peerId(selection!)}
              {...model}
              onClose={() => setSelection(undefined)}
              onSelectPeer={(id) => setSelection(parsePeerId(id))}
              onOpenSession={() => undefined}
              onOpenWorkspace={() => undefined}
            />
          )
        }
        {...(model ? { inspectorTitle: model.subject.name } : {})}
        onCloseInspector={() => setSelection(undefined)}
      />
    </main>
  );
}

function Nord({ children }: { children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute(THEME_ATTRIBUTE);
    const theme = builtinTheme('po-nord-dark');
    if (theme === undefined) return;
    applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute(THEME_ATTRIBUTE);
      else root.setAttribute(THEME_ATTRIBUTE, previousName);
    };
  }, []);
  return children;
}

const manager = { nodeId: 'ws:studio:growth' };
const narrow = { viewport: { width: 390, height: 900 } };
export const Playground = { render: () => <Chart /> };
export const SelectedManager = { render: () => <Chart initial={manager} /> };
export const SelectedMember = { render: () => <Chart initial={{ ...manager, sessionId: 'ines' }} /> };
export const PausedLine = { render: () => <Chart host={studio({ paused: true })} /> };
export const Stale = { render: () => <Chart host={studio({ stale: true })} /> };
export const Narrow390 = { render: () => <Chart />, parameters: narrow };
export const PlaygroundDark = {
  render: () => (
    <Nord>
      <Chart />
    </Nord>
  ),
};
export const SelectedManagerDark = {
  render: () => (
    <Nord>
      <Chart initial={manager} />
    </Nord>
  ),
};
export const Narrow390Dark = {
  render: () => (
    <Nord>
      <Chart />
    </Nord>
  ),
  parameters: narrow,
};
