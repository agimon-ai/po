import type { WorkspaceRecord } from '@agimon-ai/po-core/history';
import { COORDINATOR_SESSION_PROVENANCE, type PoWorkspaceReportsTo } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it } from 'vitest';

import {
  createOrgChartPeerProjection,
  EMPTY_ORG_CHART_PEER_PROJECTION,
  type AdmittedHubWorkspace,
  type PeerProjectionDormantSession,
  type PeerProjectionLiveSession,
} from '../../src/builders/server/orgChartPeerProjection';
import { resolveVisibleWorkspaceIds } from '../../src/builders/server/workspaceAdmission';

describe('org chart peer-projection visibility parity', () => {
  const hiddenBoundary = 'CANARY_HIDDEN_BOUNDARY_DO_NOT_LEAK';
  const hiddenName = 'CANARY_HIDDEN_WORKSPACE';
  const hiddenDormantId = 'CANARY_DORMANT_COORDINATOR_ID';
  const hiddenDormantName = 'CANARY_DORMANT_COORDINATOR_NAME';
  const visibleBoundary = 'Owns docs and unit tests inside packages/docs.';

  const records: WorkspaceRecord[] = [
    { id: 'ws-home', root: '/home', name: 'Home', kind: 'session' },
    {
      id: 'ws-repo',
      root: '/repo',
      name: 'Repo Coordinator',
      decisionBoundary: 'Owns release gating.',
      decisionBoundaryRevision: 2,
      decisionBoundaryAuthor: { kind: 'owner' },
      coordination: {
        root: '/repo',
        members: ['ws-member', 'ws-hidden', 'ws-sandbox'],
        coordinationRevision: 3,
        delegationAuthorityWorkspaceId: 'ws-hidden',
      },
    },
    {
      id: 'ws-member',
      root: '/repo/member',
      name: 'Member',
      decisionBoundary: visibleBoundary,
      decisionBoundaryRevision: 1,
      decisionBoundaryAuthor: { kind: 'member', sessionId: 'coord-member' },
    },
    {
      id: 'ws-hidden',
      root: '/repo/hidden',
      name: hiddenName,
      decisionBoundary: hiddenBoundary,
      decisionBoundaryRevision: 7,
      decisionBoundaryAuthor: { kind: 'member', sessionId: hiddenDormantId },
    },
    {
      id: 'ws-sandbox',
      root: '/repo/sandbox',
      name: 'CANARY_SANDBOX_WORKSPACE',
      sandbox: 'docker',
      decisionBoundary: 'CANARY_SANDBOX_BOUNDARY',
      decisionBoundaryRevision: 4,
    },
  ];

  const reportingMap = new Map<string, PoWorkspaceReportsTo>([
    ['ws-member', { workspaceId: 'ws-repo' }],
    ['ws-hidden', { workspaceId: 'ws-repo' }],
  ]);

  const liveSessions: PeerProjectionLiveSession[] = [
    { id: 'ordinary-1', workspaceId: 'ws-member', name: 'Ordinary Session' },
    {
      id: 'coord-member',
      workspaceId: 'ws-member',
      name: 'Member Coordinator',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    },
    {
      id: 'coord-repo',
      workspaceId: 'ws-repo',
      name: 'Repo Coordinator Session',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    },
  ];

  const dormantSessions: PeerProjectionDormantSession[] = [
    {
      sessionId: hiddenDormantId,
      name: hiddenDormantName,
      workspaceId: 'ws-hidden',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    },
    {
      sessionId: 'dormant-repo-seat',
      name: 'Dormant Repo Seat',
      workspaceId: 'ws-repo',
      sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
    },
  ];

  function createProjector(options: {
    hubWorkspaces: readonly AdmittedHubWorkspace[] | undefined;
    sessions?: readonly PeerProjectionLiveSession[];
    dormant?: readonly PeerProjectionDormantSession[];
    allowsWorkspace?: (workspaceId: string) => boolean;
  }) {
    return createOrgChartPeerProjection({
      records: () => records,
      reporting: () => reportingMap,
      hubWorkspaces: () => options.hubWorkspaces,
      liveSessions: () => options.sessions ?? liveSessions,
      dormantSessions: () => options.dormant ?? dormantSessions,
      allowsWorkspace: options.allowsWorkspace,
    });
  }

  it('derives visibleWorkspaceIds with optional scope filtering and fails closed when undefined', () => {
    expect([...resolveVisibleWorkspaceIds(undefined)]).toEqual([]);
    expect([...resolveVisibleWorkspaceIds([{ id: 'ws-repo' }, { id: 'ws-member' }])]).toEqual(['ws-repo', 'ws-member']);
    expect([
      ...resolveVisibleWorkspaceIds([{ id: 'ws-repo' }, { id: 'ws-member' }], (id) => id === 'ws-member'),
    ]).toEqual(['ws-member']);
  });

  it('hides unavailable, sandboxed, and unadmitted workspaces even when registered on hub.workspaces()', () => {
    const projector = createProjector({
      hubWorkspaces: [
        { id: 'ws-home', available: true },
        { id: 'ws-repo', available: true },
        { id: 'ws-member', available: true },
        { id: 'ws-hidden', available: false },
        { id: 'ws-sandbox', available: true, sandbox: 'docker' },
      ],
    });
    const projection = projector.projectForPeerGraph('ordinary-1');
    const serialized = JSON.stringify(projection);

    expect(serialized).not.toContain('ws-hidden');
    expect(serialized).not.toContain(hiddenName);
    expect(serialized).not.toContain(hiddenBoundary);
    expect(serialized).not.toContain(hiddenDormantId);
    expect(serialized).not.toContain(hiddenDormantName);
    expect(serialized).not.toContain('ws-sandbox');
    expect(serialized).not.toContain('CANARY_SANDBOX_WORKSPACE');
    expect(serialized).not.toContain('CANARY_SANDBOX_BOUNDARY');

    expect(projection.delegationAuthorityWorkspaceId).toBeUndefined();
    expect(projection.workspaces.map((ws) => ws.workspaceId).sort()).toEqual(['ws-member', 'ws-repo']);
    expect(projection.workspaces.find((ws) => ws.workspaceId === 'ws-member')).toMatchObject({
      decisionBoundary: visibleBoundary,
      decisionBoundaryAuthor: { kind: 'member', sessionId: 'coord-member' },
      reportingStatus: 'approved',
      reportsToWorkspaceId: 'ws-repo',
    });
  });

  it('enforces caller/relay workspace scope and redacts reporting edges and dormant coordinator seats', () => {
    const projector = createProjector({
      hubWorkspaces: [
        { id: 'ws-home', available: true },
        { id: 'ws-repo', available: true },
        { id: 'ws-member', available: true },
        { id: 'ws-hidden', available: true },
      ],
      sessions: [{ id: 'ordinary-1', workspaceId: 'ws-member', name: 'Ordinary Session' }],
      dormant: [
        {
          sessionId: 'dormant-local-coord',
          name: 'Dormant Local Coord',
          workspaceId: 'ws-member',
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
        },
        {
          sessionId: hiddenDormantId,
          name: hiddenDormantName,
          workspaceId: 'ws-hidden',
          sessionProvenance: COORDINATOR_SESSION_PROVENANCE,
        },
      ],
      allowsWorkspace: (id) => id === 'ws-member',
    });
    const projection = projector.projectForPeerGraph('ordinary-1');

    expect(projection.workspaces).toHaveLength(1);
    const member = projection.workspaces[0]!;
    expect(member.workspaceId).toBe('ws-member');
    expect(member.reportingStatus).toBe('redacted');
    expect(member.reportsToWorkspaceId).toBeUndefined();
    expect(member.seatState).toBe('redacted');
    expect(member.incumbentSessionId).toBeUndefined();
    expect(member.incumbentSessionName).toBeUndefined();
    expect(projection.chartCoordinatorWorkspaceId).toBeUndefined();
    expect(projection.delegationAuthorityWorkspaceId).toBeUndefined();
    expect(JSON.stringify(projection)).not.toContain('ws-repo');
    expect(JSON.stringify(projection)).not.toContain('ws-hidden');
    expect(JSON.stringify(projection)).not.toContain(hiddenBoundary);
    expect(JSON.stringify(projection)).not.toContain('dormant-local-coord');
    expect(JSON.stringify(projection)).not.toContain(hiddenDormantId);
  });

  it('fails closed to an empty projection for missing, dormant, unadmitted, unavailable, denied, or undefined hub state', () => {
    const admitted: AdmittedHubWorkspace[] = [
      { id: 'ws-home', available: true },
      { id: 'ws-repo', available: true },
      { id: 'ws-member', available: true },
      { id: 'ws-hidden', available: false },
    ];
    const projector = createProjector({
      hubWorkspaces: admitted,
      sessions: [
        ...liveSessions,
        { id: 'session-in-unavailable', workspaceId: 'ws-hidden', name: 'Unavailable Workspace Session' },
        { id: 'session-in-unadmitted', workspaceId: 'ws-ghost', name: 'Unadmitted Workspace Session' },
      ],
    });

    for (const sourceId of ['missing-session', hiddenDormantId, 'session-in-unavailable', 'session-in-unadmitted']) {
      const result = projector.projectForPeerGraph(sourceId);
      expect(result).toEqual(EMPTY_ORG_CHART_PEER_PROJECTION);
      expect(JSON.stringify(result)).not.toContain(hiddenBoundary);
      expect(JSON.stringify(result)).not.toContain(hiddenDormantId);
    }

    const relayDenied = createProjector({
      hubWorkspaces: admitted,
      allowsWorkspace: (id) => id === 'ws-repo',
    }).projectForPeerGraph('ordinary-1');
    expect(relayDenied).toEqual(EMPTY_ORG_CHART_PEER_PROJECTION);

    const missingHub = createProjector({ hubWorkspaces: undefined }).projectForPeerGraph('ordinary-1');
    expect(missingHub).toEqual(EMPTY_ORG_CHART_PEER_PROJECTION);
  });

  it('gives host code the current workspace structure, including sleeping coordinators', () => {
    const structure = createProjector({
      hubWorkspaces: [
        { id: 'ws-home' },
        { id: 'ws-repo' },
        { id: 'ws-member' },
        { id: 'ws-hidden', available: false },
        { id: 'ws-sandbox' },
      ],
    }).workspaceStructure!();
    expect(structure).toEqual([
      { id: 'ws-home', name: 'Home', home: true, available: true },
      { id: 'ws-repo', name: 'Repo Coordinator', home: false, available: true, coordinatorSessionId: 'coord-repo' },
      {
        id: 'ws-member',
        name: 'Member',
        home: false,
        available: true,
        reportsTo: { workspaceId: 'ws-repo', suspended: false },
        coordinatorSessionId: 'coord-member',
      },
      {
        id: 'ws-hidden',
        name: hiddenName,
        home: false,
        available: false,
        reportsTo: { workspaceId: 'ws-repo', suspended: false },
        coordinatorSessionId: hiddenDormantId,
      },
      { id: 'ws-sandbox', name: 'CANARY_SANDBOX_WORKSPACE', home: false, available: false },
    ]);
  });
});
