import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { projectOrgChartForPeerGraph } from '@agimon-ai/po-session';
import { describe, expect, it } from 'vitest';

describe('projectOrgChartForPeerGraph', () => {
  const baseWorkspaces = [
    { id: 'ws-home', name: 'Home', kind: 'session' as const },
    {
      id: 'ws-repo',
      name: 'Repo Coord',
      decisionBoundary: 'Owns release gating and cross-service schema changes.',
      decisionBoundaryRevision: 2,
      decisionBoundaryAuthor: { kind: 'owner' as const, updatedAt: 1000 },
      coordination: {
        root: '/repo',
        members: ['ws-member'],
        coordinationRevision: 1,
        delegationAuthorityWorkspaceId: 'ws-repo',
      },
    },
    {
      id: 'ws-member',
      name: 'Member',
      reportsTo: { workspaceId: 'ws-repo' },
      decisionBoundary: 'Owns docs and unit tests inside packages/docs.',
      decisionBoundaryRevision: 1,
      decisionBoundaryAuthor: { kind: 'member' as const, sessionId: 'coord-member', updatedAt: 1500 },
    },
  ];

  it('distinguishes an ordinary session from a coordinator session in the same workspace via effectiveSupervisor', () => {
    const sessions = [
      { id: 'ordinary-1', workspaceId: 'ws-member' },
      { id: 'coord-member', workspaceId: 'ws-member', sessionProvenance: COORDINATOR_SESSION_PROVENANCE },
      { id: 'coord-repo', workspaceId: 'ws-repo', sessionProvenance: COORDINATOR_SESSION_PROVENANCE },
    ];

    const ordinary = projectOrgChartForPeerGraph(
      { sessions, dormantSessions: [], workspaces: baseWorkspaces },
      'ordinary-1',
    );
    const coordinator = projectOrgChartForPeerGraph(
      { sessions, dormantSessions: [], workspaces: baseWorkspaces },
      'coord-member',
    );
    const nominee = projectOrgChartForPeerGraph(
      { sessions, dormantSessions: [], workspaces: baseWorkspaces },
      'coord-repo',
    );

    expect(ordinary.selfIsCoordinator).toBe(false);
    expect(ordinary.selfIsDelegationAuthorityNominee).toBe(false);
    expect(ordinary.effectiveSupervisor).toMatchObject({
      kind: 'local-coordinator',
      workspaceId: 'ws-member',
      seatState: 'live',
      incumbentSessionId: 'coord-member',
    });

    expect(coordinator.selfIsCoordinator).toBe(true);
    expect(coordinator.selfIsDelegationAuthorityNominee).toBe(false);
    expect(coordinator.effectiveSupervisor).toMatchObject({
      kind: 'upstream-coordinator',
      workspaceId: 'ws-repo',
      seatState: 'live',
      incumbentSessionId: 'coord-repo',
    });

    expect(nominee.selfIsCoordinator).toBe(true);
    expect(nominee.selfIsDelegationAuthorityNominee).toBe(true);
    expect(nominee.workspaces.find((ws) => ws.workspaceId === 'ws-member')).toMatchObject({
      decisionBoundary: 'Owns docs and unit tests inside packages/docs.',
      decisionBoundaryRevision: 1,
      decisionBoundaryAuthor: { kind: 'member', sessionId: 'coord-member' },
    });
  });

  it('redacts hidden dormant incumbents and author session IDs at the projection boundary', () => {
    const sessions = [{ id: 'ordinary-1', workspaceId: 'ws-member' }];
    const dormantSessions = [
      {
        sessionId: 'coord-member-hidden',
        name: 'Hidden Coordinator',
        workspaceId: 'ws-member',
        sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
      },
    ];
    const projected = projectOrgChartForPeerGraph(
      {
        sessions,
        dormantSessions,
        workspaces: baseWorkspaces,
        visibleSessionIds: new Set(['ordinary-1']),
        visibleWorkspaceIds: new Set(['ws-member']),
      },
      'ordinary-1',
    );

    expect(projected.effectiveSupervisor.seatState).toBe('redacted');
    expect(projected.effectiveSupervisor.incumbentSessionId).toBeUndefined();
    expect(projected.workspaces.map((ws) => ws.workspaceId)).toEqual(['ws-member']);
    const memberWs = projected.workspaces[0]!;
    expect(memberWs.decisionBoundaryAuthor).toEqual({ kind: 'member' });
  });

  it('projects unavailable when directoryReady is false and suspended when reporting edge is suspended', () => {
    const sessions = [{ id: 'ordinary-1', workspaceId: 'ws-member' }];
    const unready = projectOrgChartForPeerGraph(
      {
        sessions,
        dormantSessions: [],
        workspaces: baseWorkspaces,
        directoryReady: () => false,
      },
      'ordinary-1',
    );
    expect(unready.effectiveSupervisor.kind).toBe('unavailable');
    expect(unready.effectiveSupervisor.workspaceId).toBeUndefined();

    const suspendedWorkspaces = baseWorkspaces.map((ws) =>
      ws.id === 'ws-member' ? { ...ws, reportsTo: { workspaceId: 'ws-repo', suspended: true as const } } : ws,
    );
    const suspended = projectOrgChartForPeerGraph(
      {
        sessions,
        dormantSessions: [],
        workspaces: suspendedWorkspaces,
      },
      'ordinary-1',
    );
    expect(suspended.effectiveSupervisor.kind).toBe('suspended');
    expect(suspended.effectiveSupervisor.workspaceId).toBeUndefined();
  });
});
