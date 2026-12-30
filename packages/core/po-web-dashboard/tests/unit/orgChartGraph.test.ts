import { describe, expect, it } from 'vitest';

import {
  ancestorChain,
  orgChartGraph,
  urlSelection,
  selectionSearch,
  orgHomeNodeId,
  orgWorkspaceNodeId,
} from '../../src/web/lib/orgChartGraph';
import type { OrgChartHost } from '../../src/web/lib/orgChartModel';

type Row = NonNullable<OrgChartHost['coordination']>['workspaces'][number];

function row(id: string, reporting: Row['reporting'], extra: Partial<Row> = {}): Row {
  return {
    id,
    available: true,
    seat: { status: 'unassigned' },
    reporting,
    ...extra,
  };
}

function host(id: string, rows: Row[], sessions: OrgChartHost['sessions'] = [], reviews: string[] = []): OrgChartHost {
  return {
    id,
    name: id,
    coverage: 'live',
    workspaces: rows.map((entry) => ({
      id: entry.id,
      name: entry.id[0]!.toUpperCase() + entry.id.slice(1),
    })),
    sessions,
    coordination: {
      revision: 1,
      homeSeat: { status: 'live', sessionId: 'home-seat', name: 'Hana' },
      workspaces: rows,
      reviews: reviews.map((coordinatorWorkspaceId) => ({
        coordinatorWorkspaceId,
        root: '/' + coordinatorWorkspaceId,
        proposedMemberIds: [],
        pinnedMemberIds: [],
        approvePreview: [],
        permittedActions: { approve: true, clear: true },
      })) as unknown as NonNullable<OrgChartHost['coordination']>['reviews'],
    },
  };
}

const ws = (workspace: string, hostId = 'mac') => orgWorkspaceNodeId(hostId, workspace);

describe('orgChartGraph', () => {
  it('lays out a three-level tree with parents centred over children', () => {
    const graph = orgChartGraph([
      host('mac', [
        row('platform', { status: 'implicit-home' }),
        row('build', {
          status: 'approved',
          coordinatorWorkspaceId: 'platform',
        }),
        row('apps', { status: 'approved', coordinatorWorkspaceId: 'platform' }),
        row('ios', { status: 'approved', coordinatorWorkspaceId: 'apps' }),
      ]),
    ]);
    const at = (id: string) => graph.nodes.find((node) => node.id === id)!;
    expect(at(orgHomeNodeId('mac'))).toMatchObject({
      width: 300,
      height: 116,
      position: { y: 0 },
    });
    expect(at(ws('platform')).position.y).toBe(244);
    expect(at(ws('ios')).position.y).toBe(488 + 244);
    expect(at(ws('apps')).position.x).toBeLessThan(at(ws('build')).position.x);
    const apps = at(ws('apps'));
    const build = at(ws('build'));
    const platform = at(ws('platform'));
    expect(platform.position.x).toBe((apps.position.x + build.position.x) / 2);
    expect(graph.edges.find((edge) => edge.target === ws('platform'))).toMatchObject({
      source: orgHomeNodeId('mac'),
      tone: 'idle',
      label: 'Reports to Home',
    });
    expect(graph.edges.find((edge) => edge.target === ws('build'))).toMatchObject({ label: 'Approved', tone: 'idle' });
    expect(graph.lanes).toEqual([]);
  });

  it('draws paused reporting dashed and pending reviews as active', () => {
    const graph = orgChartGraph([
      host(
        'mac',
        [
          row('platform', { status: 'implicit-home' }),
          row('build', {
            status: 'suspended',
            coordinatorWorkspaceId: 'platform',
          }),
        ],
        [],
        ['platform'],
      ),
    ]);
    expect(graph.edges.find((edge) => edge.target === ws('build'))).toMatchObject({ tone: 'pending', label: 'Paused' });
    expect(graph.edges.find((edge) => edge.target === ws('platform'))).toMatchObject({
      tone: 'active',
      label: 'Review needed',
    });
    expect(graph.nodes.find((node) => node.id === ws('platform'))?.data).toMatchObject({ pendingReviewCount: 1 });
  });

  it('puts sandboxed, unavailable, and looping workspaces in the side lane without edges', () => {
    const graph = orgChartGraph([
      host('mac', [
        row('platform', { status: 'implicit-home' }),
        row('vault', { status: 'sandboxed' }),
        row('gone', { status: 'unavailable' }),
        row('loop-a', { status: 'approved', coordinatorWorkspaceId: 'loop-b' }),
        row('loop-b', { status: 'approved', coordinatorWorkspaceId: 'loop-a' }),
      ]),
    ]);
    expect(graph.lanes).toHaveLength(1);
    expect(graph.lanes[0]).toMatchObject({ label: 'Independent & Sandboxed' });
    expect(new Set(graph.lanes[0]!.nodeIds)).toEqual(new Set([ws('vault'), ws('gone'), ws('loop-a'), ws('loop-b')]));
    const lane = (id: string) => (graph.nodes.find((node) => node.id === id)!.data as { lane?: string }).lane;
    expect(lane(ws('vault'))).toBe('sandboxed');
    expect(lane(ws('gone'))).toBe('unavailable');
    expect(lane(ws('loop-a'))).toBe('cycle');
    expect(graph.edges.map((edge) => edge.target)).toEqual([ws('platform')]);
    expect(graph.nodes.find((node) => node.id === ws('vault'))!.position.x).toBeGreaterThan(300);
  });

  it('shows up to three member chips plus an overflow count, excluding the coordinator seat', () => {
    const sessions = ['e', 'a', 'd', 'b', 'c'].map((name) => ({
      id: name,
      workspaceId: 'platform',
      name,
      assistant: true,
    }));
    const graph = orgChartGraph([
      host(
        'mac',
        [row('platform', { status: 'implicit-home' }, { seat: { status: 'live', sessionId: 'e', name: 'e' } })],
        sessions,
      ),
    ]);
    expect(graph.nodes.find((node) => node.id === ws('platform'))?.data).toMatchObject({
      members: [{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'c' }],
      memberOverflow: 1,
    });
  });

  it('places hosts side by side with a gutter and is deterministic', () => {
    const hosts = [
      host('mac', [row('zeta', { status: 'implicit-home' }), row('alpha', { status: 'implicit-home' })]),
      host('cloud', [row('one', { status: 'implicit-home' })]),
    ];
    const graph = orgChartGraph(hosts);
    const cloudHome = graph.nodes.find((node) => node.id === orgHomeNodeId('cloud'))!;
    const macRight = Math.max(
      ...graph.nodes.filter((node) => node.data.hostId === 'mac').map((node) => node.position.x + node.width),
    );
    expect(cloudHome.position.x).toBeGreaterThanOrEqual(macRight + 96);
    expect(graph.nodes.filter((node) => node.data.hostId === 'mac').map((node) => node.id)).toEqual([
      orgHomeNodeId('mac'),
      ws('alpha'),
      ws('zeta'),
    ]);
    expect(
      orgChartGraph(
        [...hosts].map((entry) => ({
          ...entry,
          workspaces: [...entry.workspaces].reverse(),
        })),
      ),
    ).toEqual(graph);
  });

  it('returns the ancestor chain of a node up to Home', () => {
    const graph = orgChartGraph([
      host('mac', [
        row('platform', { status: 'implicit-home' }),
        row('apps', { status: 'approved', coordinatorWorkspaceId: 'platform' }),
        row('ios', { status: 'approved', coordinatorWorkspaceId: 'apps' }),
        row('side', { status: 'implicit-home' }),
      ]),
    ]);
    const chain = ancestorChain(graph, ws('ios'));
    expect(chain.nodeIds).toEqual(new Set([ws('ios'), ws('apps'), ws('platform'), orgHomeNodeId('mac')]));
    expect(chain.edgeIds.size).toBe(3);
    expect(ancestorChain(graph, orgHomeNodeId('mac')).edgeIds.size).toBe(0);
  });
});
it('round trips each Home session with its workspace without duplicating the seat', () => {
  const mac = host(
    'mac',
    [
      row('personal', { status: 'implicit-home' }, { kind: 'session', decisionBoundary: 'Ask first' }),
      row('build', { status: 'implicit-home' }),
    ],
    [
      { id: 'home-seat', name: 'Hana', workspaceId: 'personal' },
      { id: 'second', name: 'Hana', workspaceId: 'personal', assistant: true, dormant: true },
      { id: 'chat', name: 'Chat', workspaceId: 'personal' },
    ],
  );
  const graph = orgChartGraph([mac, { ...mac, id: 'other', coverage: 'denied' }]);
  const nodeId = orgHomeNodeId('mac');
  expect(graph.nodes[0]?.data).toMatchObject({
    kind: 'home',
    workspaceId: 'personal',
    seat: { sessionId: 'home-seat' },
    members: [{ sessionId: 'second', dormant: true }],
    decisionBoundaryPreview: 'Ask first',
  });
  expect(graph.edges).toMatchObject([{ source: nodeId, target: ws('build') }]);
  for (const session of ['home-seat', 'second']) {
    const search = { host: 'mac', workspace: 'personal', session };
    const pick = { nodeId, sessionId: session };
    expect(urlSelection(graph, search)).toEqual(pick);
    expect(urlSelection(graph, { host: 'mac', session })).toEqual(pick);
    expect(selectionSearch(graph, pick)).toEqual(search);
    expect(urlSelection(graph, { ...search, host: 'other' })).toBeUndefined();
    expect(urlSelection(graph, { ...search, workspace: 'hidden' })).toBeUndefined();
  }
  expect(urlSelection(graph, { host: 'mac', workspace: 'personal', session: 'chat' })).toBeUndefined();
});
