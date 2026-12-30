import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import { orgChartGraph, type OrgChartHost, reportingTree } from '@agimon-ai/po-web-dashboard/core';
import { describe, expect, it } from 'vitest';

import { orgInspectorTarget, orgRowPath, orgSelectedRowId, orgTreeRows } from '../src/screens/orgTreeModel';

const coordination = {
  revision: 1,
  homeSeat: { status: 'live', sessionId: 'po', name: 'Po' },
  workspaces: [
    {
      id: 'platform',
      name: 'Platform',
      available: true,
      seat: { status: 'live', sessionId: 'rowan', name: 'Rowan' },
      reporting: { status: 'implicit-home' },
      decisionBoundary: 'Approve routine updates.',
    },
    {
      id: 'api',
      name: 'API',
      available: true,
      seat: { status: 'dormant', sessionId: 'mira', name: 'Mira' },
      reporting: { status: 'approved', coordinatorWorkspaceId: 'platform' },
    },
    {
      id: 'billing',
      name: 'Billing',
      available: true,
      seat: { status: 'unassigned' },
      reporting: { status: 'suspended', coordinatorWorkspaceId: 'platform' },
    },
    {
      id: 'labs',
      name: 'Labs',
      available: true,
      seat: { status: 'unassigned' },
      reporting: { status: 'sandboxed' },
    },
  ],
  reviews: [],
} as unknown as WorkspaceCoordination;

const tree = () =>
  orgTreeRows(
    orgChartGraph([
      {
        id: 'studio',
        name: 'Studio Mac',
        coverage: 'live',
        coordination,
        workspaces: coordination.workspaces.map(({ id, name }) => ({ id, name })),
        sessions: [
          { id: 'rowan', workspaceId: 'platform', name: 'Rowan', assistant: true },
          { id: 'mira', workspaceId: 'api', name: 'Mira', assistant: true },
          { id: 'build', workspaceId: 'api', name: 'Build checks', assistant: true },
          { id: 'release', workspaceId: 'api', name: 'Release checks', assistant: true, dormant: true },
          { id: 'probe', workspaceId: 'labs', name: 'Probe', assistant: true },
          { id: 'chat', workspaceId: 'api', name: 'Ordinary chat' },
        ],
      },
    ]),
  );

describe('orgTreeRows', () => {
  it('builds an indented hierarchy with connector rails from orgChartGraph', () => {
    const [host] = tree();
    expect(host!.rows.map((row) => [row.kind, row.name, row.depth, row.last, row.rails])).toEqual([
      ['home', 'Studio Mac', 0, true, []],
      ['workspace', 'Platform', 1, true, []],
      ['workspace', 'API', 2, false, [false]],
      ['member', 'Build checks', 3, false, [false, true]],
      ['member', 'Release checks', 3, true, [false, true]],
      ['workspace', 'Billing', 2, true, [false]],
    ]);
    expect(host!.rows.find((row) => row.name === 'Billing')!.edge!.kind).toBe('suspended');
  });

  it('places sandboxed workspaces and their members in the Independent & Sandboxed section', () => {
    const [host] = tree();
    expect(host!.lane.map((row) => [row.kind, row.name, row.lane])).toEqual([
      ['workspace', 'Labs', 'sandboxed'],
      ['member', 'Probe', undefined],
    ]);
  });
});

describe('orgInspectorTarget', () => {
  it('gives a coordinator its upstream, downstream, and workspace assistant pivots', () => {
    const hosts = tree();
    const target = orgInspectorTarget(hosts, 'ws:studio:api')!;
    expect(target).toMatchObject({ kind: 'coordinator', name: 'Mira', sessionId: 'mira', dormant: true });
    expect(target.reportsTo).toMatchObject({ id: 'ws:studio:platform', name: 'Rowan', kind: 'coordinator' });
    expect(target.workspaceAssistants.map((peer) => peer.name)).toEqual(['Build checks', 'Release checks']);
    expect(orgInspectorTarget(hosts, 'ws:studio:platform')!.coordinates.map((peer) => peer.id)).toEqual([
      'ws:studio:api',
      'ws:studio:billing',
    ]);
  });

  it('shows a member the boundary it inherits and its peers', () => {
    const target = orgInspectorTarget(tree(), 'member:studio:api:build')!;
    expect(target).toMatchObject({ kind: 'member', workspaceName: 'API', appliesFrom: { id: 'ws:studio:api' } });
    expect(target.reportsTo!.id).toBe('ws:studio:api');
    expect(target.workspaceAssistants.map((peer) => peer.name)).toEqual(['Release checks']);
    expect(target.coordinates).toEqual([]);
  });

  it('marks an unassigned seat without a session to open', () => {
    expect(orgInspectorTarget(tree(), 'ws:studio:billing')).toMatchObject({ unassigned: true, name: 'Billing' });
  });
});

describe('orgSelectedRowId', () => {
  it('opens the sheet on a routed session, seat or member, before a workspace', () => {
    const hosts = tree();
    expect(orgSelectedRowId(hosts, { host: 'studio', session: 'build' })).toBe('member:studio:api:build');
    expect(orgSelectedRowId(hosts, { host: 'studio', session: 'mira' })).toBe('ws:studio:api');
    expect(orgSelectedRowId(hosts, { workspace: 'labs' })).toBe('ws:studio:labs');
    expect(orgSelectedRowId(hosts, { host: 'other', session: 'build' })).toBeUndefined();
  });
});

describe('an explicit chart', () => {
  const position = (id: string, title: string, extra: object = {}) => ({
    id,
    title,
    role: 'member',
    filled: true,
    holderSessionId: id,
    team: 0,
    ...extra,
  });
  const seat = { status: 'unassigned' };
  const reporting = { status: 'implicit-home' };
  const workspaces = [
    { id: 'home', kind: 'session', available: true, seat, reporting },
    { id: 'atlas', name: 'Atlas', available: true, seat, reporting },
    {
      id: 'growth',
      name: 'Growth',
      available: true,
      seat,
      reporting,
      positions: [
        position('juno', 'Juno · Editorial', { reportsTo: 'rowan' }),
        position('writer', 'Technical content', { reportsTo: 'rowan', filled: false, holderSessionId: undefined }),
        position('rowan', 'Rowan · Manager', { role: 'lead', reportsTo: 'morgan' }),
      ],
    },
    {
      id: 'executive',
      name: 'Executive',
      available: true,
      seat,
      reporting,
      positions: [position('morgan', 'Morgan · Director', { role: 'lead' })],
    },
  ];
  const input = [
    {
      id: 'studio',
      name: 'Studio Mac',
      coverage: 'live',
      coordination: { revision: 1, homeSeat: seat, reviews: [], workspaces },
      workspaces: workspaces.map(({ id, name }) => ({ id, ...(name === undefined ? {} : { name }) })),
      sessions: [
        { id: 'morgan', workspaceId: 'executive', name: 'Morgan', assistant: true },
        { id: 'rowan', workspaceId: 'growth', name: 'Rowan', assistant: true },
        { id: 'juno', workspaceId: 'growth', name: 'Juno', assistant: true, dormant: true },
      ],
    },
  ] as unknown as OrgChartHost[];
  const hosts = orgTreeRows(orgChartGraph(input), reportingTree(input, 'studio'));

  it('indents people under whoever they report to and lists the rest apart', () => {
    expect(hosts[0]!.rows.map((row) => [row.kind, row.depth, row.role, row.last, row.rails])).toEqual([
      ['workspace', 0, 'Director', true, []],
      ['workspace', 1, 'Manager', true, []],
      ['member', 2, 'Editorial', false, [false]],
      ['position', 2, 'Technical content', true, [false]],
    ]);
    expect(hosts[0]!.lane.map(({ name }) => name)).toEqual(['Atlas']);
  });

  it('follows the same lines when a person is opened', () => {
    expect(orgInspectorTarget(hosts, 'ws:studio:growth')).toMatchObject({
      name: 'Rowan',
      workspaceName: 'Growth',
      sessionId: 'rowan',
      reportsTo: { id: 'ws:studio:executive', name: 'Morgan' },
      coordinates: [{ id: 'member:studio:growth:juno', name: 'Juno' }],
      workspaceAssistants: [],
    });
    expect(orgInspectorTarget(hosts, 'member:studio:growth:juno')?.reportsTo?.name).toBe('Rowan');
    expect(orgInspectorTarget(hosts, 'position:writer')).toBeUndefined();
    expect([...orgRowPath(hosts[0]!, 'member:studio:growth:juno')]).toEqual([
      'member:studio:growth:juno',
      'ws:studio:growth',
      'ws:studio:executive',
    ]);
  });
});
