import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import { describe, expect, it } from 'vitest';

import { inspectorModel } from '../../src/web/features/orgChart/orgChartInspectorModel';
import { orgChartGraph } from '../../src/web/lib/orgChartGraph';
import type { OrgChartHost } from '../../src/web/lib/orgChartModel';
import { reportingTree, type ReportingPerson } from '../../src/web/lib/reportingTree';

type Row = WorkspaceCoordination['workspaces'][number];
type Position = NonNullable<Row['positions']>[number];

const row = (id: string, extra: Partial<Row> = {}): Row => ({
  id,
  name: id,
  available: true,
  seat: { status: 'unassigned' },
  reporting: { status: 'implicit-home' },
  ...extra,
});
const position = (id: string, title: string, extra: Partial<Position> = {}): Position => ({
  id,
  title,
  role: 'member',
  filled: true,
  holderSessionId: id,
  team: 0,
  ...extra,
});
function host(workspaces: Row[], sessions: [id: string, workspaceId: string, name: string][]): OrgChartHost {
  return {
    id: 'mac',
    name: 'Mac',
    coverage: 'live',
    workspaces: workspaces.map(({ id, name }) => ({ id, name })),
    sessions: sessions.map(([id, workspaceId, name]) => ({ id, workspaceId, name, assistant: true })),
    coordination: { revision: 1, homeSeat: { status: 'unassigned' }, reviews: [], workspaces },
  };
}
/** Each person as "name (role)", with their reports nested. */
const outline = (people: readonly ReportingPerson[]): unknown[] =>
  people.map(({ name, title, reports }) =>
    reports.length === 0 ? `${name} (${title})` : { [`${name} (${title})`]: outline(reports) },
  );

const home = row('home', { kind: 'session' });
const team = ['Juno', 'Kai', 'Ines', 'Theo', 'Mara', 'Lena'];
const explicit = host(
  [
    home,
    row('atlas'),
    row('growth', {
      decisionBoundaryToken: 'token',
      positions: [
        ...team.map((name) => position(name, name + ' · ' + name + ' desk', { reportsTo: 'rowan' })),
        position('rowan', 'Rowan · Manager', { role: 'lead', reportsTo: 'morgan', team: 6 }),
      ],
    }),
    row('executive', { positions: [position('morgan', 'Morgan · Director', { role: 'lead', team: 1 })] }),
  ],
  [
    ['morgan', 'executive', 'Morgan'],
    ['rowan', 'growth', 'Rowan'],
    ...team.map((name): [string, string, string] => [name, 'growth', name]),
  ],
);

describe('reportingTree', () => {
  it('draws the explicit lines across workspaces, not workspaces under Home', () => {
    const tree = reportingTree([explicit], 'mac')!;
    expect(outline(tree.roots)).toEqual([
      { 'Morgan (Director)': [{ 'Rowan (Manager)': team.map((name) => `${name} (${name} desk)`) }] },
    ]);
    expect(tree).toMatchObject({ positions: 8, vacant: 0 });
    expect(tree.unplaced.map(({ name }) => name)).toEqual(['atlas']);
  });

  it('uses the workspace structure where no line is set, through a coordinator without a position', () => {
    const tree = reportingTree(
      [
        host(
          [
            home,
            row('hub', { seat: { status: 'live', sessionId: 'cora', name: 'Cora' } }),
            row('desk', {
              reporting: { status: 'approved', coordinatorWorkspaceId: 'hub' },
              positions: [position('lead', 'Lead', { role: 'lead' }), position('ada', 'Analyst')],
            }),
          ],
          [
            ['cora', 'hub', 'Cora'],
            ['lead', 'desk', 'Lee'],
            ['ada', 'desk', 'Ada'],
          ],
        ),
      ],
      'mac',
    )!;
    expect(outline(tree.roots)).toEqual([{ 'Cora (undefined)': [{ 'Lee (Lead)': ['Ada (Analyst)'] }] }]);
    expect(tree.unplaced).toEqual([]);
  });

  it('keeps vacant, hidden and paused people apart', () => {
    const tree = reportingTree(
      [
        host(
          [
            home,
            row('desk', {
              positions: [
                position('lead', 'Lead', { role: 'lead' }),
                position('open', 'Closer', { filled: false, holderSessionId: undefined, reportsTo: 'lead' }),
                position('private', 'Counsel', { holderSessionId: undefined, reportsTo: 'lead' }),
                position('paused', 'Buyer', { reportsTo: 'lead', lineSuspended: true }),
                position('remote', 'Scout', { supervisorHidden: true }),
              ],
            }),
          ],
          [
            ['lead', 'desk', 'Lee'],
            ['paused', 'desk', 'Bo'],
            ['remote', 'desk', 'Sky'],
          ],
        ),
      ],
      'mac',
    )!;
    expect(tree.vacant).toBe(1);
    expect(tree.roots.map(({ name }) => name)).toEqual(['Lee', 'Sky']);
    expect(tree.roots[1]).toMatchObject({ supervisorHidden: true });
    expect(tree.roots[0]!.reports).toMatchObject([
      { title: 'Closer', state: 'vacant' },
      { title: 'Counsel', state: 'filled' },
      { name: 'Bo', paused: true },
    ]);
  });

  it('keeps everyone visible when workspace reporting loops', () => {
    const loop = (id: string, upstream: string) =>
      row(id, {
        reporting: { status: 'approved', coordinatorWorkspaceId: upstream },
        positions: [position(id + '-lead', id, { role: 'lead' })],
      });
    const tree = reportingTree([host([home, loop('a', 'b'), loop('b', 'a')], [])], 'mac')!;
    expect(outline(tree.roots)).toHaveLength(1);
    expect(tree.roots[0]!.reports).toHaveLength(1);
  });

  it('leaves the workspace chart in place without an explicit chart or on an older host', () => {
    expect(reportingTree([host([home, row('desk')], [])], 'mac')).toBeUndefined();
    const old = { id: 'p', title: 'Analyst', filled: true, team: 0 };
    expect(reportingTree([host([home, row('desk', { positions: [old] })], [])], 'mac')).toBeUndefined();
  });
});

it('shows the same lines in the inspector, for a lead without the coordinator seat and for every member', () => {
  const tree = reportingTree([explicit], 'mac');
  const inspect = (sessionId?: string) =>
    inspectorModel(
      orgChartGraph([explicit]),
      [explicit],
      { nodeId: 'ws:mac:growth', ...(sessionId === undefined ? {} : { sessionId }) },
      ((_key: string, text: string) => text) as never,
      undefined,
      tree,
    )!;
  for (const lead of [inspect(), inspect('rowan')]) {
    expect(lead).toMatchObject({
      sessionId: 'rowan',
      boundaryToken: 'token',
      subject: { kind: 'coordinator', name: 'Rowan', position: 'Manager', state: 'live' },
      related: { reportsTo: { id: 'ws:mac:executive', name: 'Morgan' }, workspaceAssistants: [] },
    });
    expect(lead.related.coordinates.map(({ name }) => name)).toEqual(team);
  }
  for (const name of team)
    expect(inspect(name)).toMatchObject({
      sessionId: name,
      subject: { kind: 'member', name },
      related: { reportsTo: { id: 'ws:mac:growth', name: 'Rowan' }, coordinates: [] },
    });
});
