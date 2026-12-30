import { describe, expect, it } from 'vitest';

import { createBrainNamespace } from '../../src/services/brain';
import { brainEdgeWeight, peersGraph } from '../../src/types/brainGraph';

describe('peersGraph orgChart projection', () => {
  it('exposes org-chart workspaces with attributed decisionBoundary, reports-to, and namespace links for 3-step discovery', () => {
    const graph = peersGraph(
      {
        peers: [
          {
            sessionId: 'sess-1',
            name: 'Platform Coord',
            self: true,
            capabilities: { configured: [] },
          },
        ],
        orgChart: {
          selfWorkspaceId: 'ws-platform',
          selfIsCoordinator: true,
          selfHasDecisionBoundary: true,
          selfDecisionBoundaryRevision: 2,
          selfIsDelegationAuthorityNominee: true,
          effectiveSupervisor: { kind: 'home', workspaceId: 'ws-home', seatState: 'live' },
          workspaces: [
            {
              workspaceId: 'ws-platform',
              name: 'Platform',
              decisionBoundary: 'Handle platform CI retries; escalate production signing key changes.',
              decisionBoundaryRevision: 2,
              decisionBoundaryAuthor: { kind: 'member', sessionId: 'sess-1' },
              reportingStatus: 'approved',
              reportsToWorkspaceId: 'ws-repo',
              seatState: 'live',
              incumbentSessionId: 'sess-1',
              isDelegationAuthorityNominee: true,
              nomineeStatus: 'active',
            },
            {
              workspaceId: 'ws-repo',
              name: 'Repo Coord',
              decisionBoundary: 'Approve cross-package architecture updates.',
              decisionBoundaryRevision: 1,
              decisionBoundaryAuthor: { kind: 'owner' },
              reportingStatus: 'approved',
              seatState: 'live',
              isDelegationAuthorityNominee: false,
            },
          ],
        },
      },
      true,
    );

    const platformNode = graph.nodes.find((n) => n.id === 'workspace:ws-platform');
    const repoNode = graph.nodes.find((n) => n.id === 'workspace:ws-repo');
    expect(platformNode?.role).toBe('workspace');
    expect(platformNode?.orgChart?.decisionBoundary?.text).toContain('production signing key');
    expect(platformNode?.orgChart?.decisionBoundary?.trustNotice).toContain('Attributed peer guidance only');
    expect(platformNode?.orgChart?.isDelegationAuthorityNominee).toBe(true);
    expect(repoNode?.role).toBe('workspace');
    expect(
      graph.links.some(
        (l) =>
          l.source === 'workspace:ws-platform' && l.target === 'workspace:ws-repo' && l.kinds.includes('reports-to'),
      ),
    ).toBe(true);
    expect(
      graph.links.some(
        (l) =>
          l.source === 'workspace:ws-platform' && l.target === 'namespace:sessions' && l.kinds.includes('references'),
      ),
    ).toBe(true);
    expect(
      graph.links.some(
        (l) =>
          l.source === 'workspace:ws-platform' && l.target === 'namespace:approval' && l.kinds.includes('references'),
      ),
    ).toBe(true);
  });

  it('emits caller-to-peer shares-group links (never peer-to-peer or reports-to), self.groups when alone, and syncs brain declarations', () => {
    const solitary = peersGraph(
      {
        peers: [
          {
            sessionId: 'self-1',
            name: 'Solo',
            self: true,
            groups: ['ops', 'release'],
            capabilities: { configured: [] },
          },
        ],
      },
      true,
    );
    expect(solitary.nodes.find((n) => n.id === 'peer:self-1')?.detail).toContain('groups: ops, release');
    expect(solitary.links).toEqual([]);

    const grouped = peersGraph(
      {
        peers: [
          {
            sessionId: 'self-1',
            name: 'Caller',
            self: true,
            groups: ['ops'],
            capabilities: { configured: [] },
          },
          {
            sessionId: 'peer-a',
            name: 'Peer A',
            sharedGroups: ['ops'],
            phase: 'idle',
            capabilities: { configured: [] },
          },
          {
            sessionId: 'peer-b',
            name: 'Peer B',
            sharedGroups: ['ops'],
            phase: 'turn',
            capabilities: { configured: [] },
          },
        ],
      },
      true,
    );

    expect(grouped.links).toEqual([
      { source: 'peer:self-1', target: 'peer:peer-a', kinds: ['shares-group'] },
      { source: 'peer:self-1', target: 'peer:peer-b', kinds: ['shares-group'] },
    ]);
    // Never peer-to-peer, never conflated with reports-to.
    expect(grouped.links.some((l) => l.source === 'peer:peer-a' && l.target === 'peer:peer-b')).toBe(false);
    expect(grouped.links.some((l) => l.kinds.includes('reports-to'))).toBe(false);
    expect(grouped.nodes.find((n) => n.id === 'peer:peer-a')?.detail).toContain('groups: ops');
    expect(grouped.nodes.find((n) => n.id === 'peer:peer-a')?.detail).toContain('phase: idle');
    expect(brainEdgeWeight(['shares-group'])).toBe(3);

    const ns = createBrainNamespace({} as never);
    expect(ns.declarations).toContain("'shares-group'");
    expect(ns.declarations).toContain('awaitingInput?: boolean');
    expect(ns.declarations).toContain('status?: { text?: string; busy?: true; expiresAt: string }');
  });

  it('answers specialist capability and non-busy selection in one peersGraph snapshot with no brain.node call', () => {
    const cap = { kind: 'skill' as const, source: '@acme/billing', name: 'retry-triage' };
    const graph = peersGraph(
      {
        peers: [
          {
            sessionId: 'self-coord',
            name: 'Coordinator',
            self: true,
            phase: 'turn',
            capabilities: { configured: [cap], applied: [cap] },
          },
          {
            sessionId: 'spec-busy',
            name: 'Billing A',
            phase: 'turn',
            status: { busy: true, text: 'Reviewing billing retries', expiresAt: '2026-12-06T04:00:00.000Z' },
            capabilities: { configured: [cap], applied: [cap] },
          },
          {
            sessionId: 'spec-text-only',
            name: 'Billing B',
            phase: 'idle',
            status: { text: 'Monitoring queues', expiresAt: '2026-12-06T04:00:00.000Z' },
            capabilities: { configured: [cap], applied: [cap] },
          },
          {
            sessionId: 'spec-unknown',
            name: 'Billing C',
            phase: 'idle',
            capabilities: { configured: [cap], applied: [cap] },
          },
          {
            sessionId: 'spec-configured-only',
            name: 'Billing D',
            phase: 'idle',
            profile: { id: 'p-d', label: 'Billing' },
            capabilities: { configured: [cap], applied: [] },
          },
        ],
      },
      true,
    );

    const capId = `peer-capability:${JSON.stringify([cap.kind, cap.source, cap.name])}`;
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    const appliedPeers = graph.links
      .filter((link) => link.source === capId && link.kinds.includes('applied-in'))
      .map((link) => byId.get(link.target))
      .filter((node) => node !== undefined && !node.self);
    const notMarkedBusy = appliedPeers.filter((node) => node!.status?.busy !== true);

    expect(byId.get('peer:self-coord')?.phase).toBe('turn');
    expect(byId.get('peer:spec-busy')?.status).toEqual({
      busy: true,
      text: 'Reviewing billing retries',
      expiresAt: '2026-12-06T04:00:00.000Z',
    });
    expect(byId.get('peer:spec-unknown')?.status).toBeUndefined();
    expect(appliedPeers.map((node) => node!.sessionId)).toEqual(['spec-busy', 'spec-text-only', 'spec-unknown']);
    expect(notMarkedBusy.map((node) => node!.sessionId)).toEqual(['spec-text-only', 'spec-unknown']);
    // Absent status is unknown, never positively labeled free.
    expect(byId.get('peer:spec-unknown')?.detail.toLowerCase()).not.toContain('free');
  });
});
