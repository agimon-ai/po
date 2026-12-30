import type { WorkspaceRecord } from '@agimon-ai/po-core/history';
import { describe, expect, it } from 'vitest';

import {
  buildWorkspaceDelegationAuthoritySummary,
  decisionBoundaryReviewToken,
  delegationAuthorityReviewToken,
} from '../../src/builders/server/workspaceAdmission';

const BASE_RECORDS: readonly WorkspaceRecord[] = [
  {
    id: 'ws-coord',
    root: '/repo/coord',
    name: 'Coordinator',
    delegationAuthorityEpoch: 2,
    coordination: {
      root: '/repo/coord',
      members: ['ws-member'],
      coordinationRevision: 3,
      delegationAuthorityWorkspaceId: 'ws-coord',
    },
  },
  { id: 'ws-member', root: '/repo/member', name: 'Member' },
  { id: 'ws-session', root: '/repo/session', name: 'Session WS', kind: 'session' },
];

describe('workspace decision boundary and delegation authority admission helpers', () => {
  it('computes deterministic If-Match review tokens for decision boundaries and delegation authority', () => {
    const t1 = decisionBoundaryReviewToken('host-1', 'ws-coord', 1);
    const t2 = decisionBoundaryReviewToken('host-1', 'ws-coord', 2);
    expect(t1).not.toBe(t2);
    expect(t1.startsWith('"') && t1.endsWith('"')).toBe(true);

    const d1 = delegationAuthorityReviewToken('host-1', 'ws-coord', 3, 2, 'ws-coord');
    const d2 = delegationAuthorityReviewToken('host-1', 'ws-coord', 3, 2, null);
    expect(d1).not.toBe(d2);
  });

  it('builds delegation authority summary with eligible seats and active/none/suspended/unavailable statuses', () => {
    const available = new Set(['ws-coord', 'ws-member', 'ws-session']);
    const reporting = new Map([['ws-member', { workspaceId: 'ws-coord' }]]);

    const active = buildWorkspaceDelegationAuthoritySummary({
      records: BASE_RECORDS,
      coordinator: BASE_RECORDS[0]!,
      availableWorkspaceIds: available,
      reportingByWorkspace: reporting,
      hasSeatIncumbent: (id) => id === 'ws-coord',
      hostBinding: 'host-1',
    });
    expect(active).toMatchObject({
      workspaceId: 'ws-coord',
      status: 'active',
      epoch: 2,
      coordinationRevision: 3,
      eligibleWorkspaceIds: ['ws-coord', 'ws-member'],
    });

    const unavailable = buildWorkspaceDelegationAuthoritySummary({
      records: BASE_RECORDS,
      coordinator: BASE_RECORDS[0]!,
      availableWorkspaceIds: available,
      reportingByWorkspace: reporting,
      hasSeatIncumbent: () => false,
      hostBinding: 'host-1',
    });
    expect(unavailable?.status).toBe('unavailable');

    const suspendedMember: WorkspaceRecord = {
      ...BASE_RECORDS[0]!,
      coordination: {
        ...BASE_RECORDS[0]!.coordination!,
        delegationAuthorityWorkspaceId: 'ws-member',
      },
    };
    const suspended = buildWorkspaceDelegationAuthoritySummary({
      records: [suspendedMember, BASE_RECORDS[1]!],
      coordinator: suspendedMember,
      availableWorkspaceIds: available,
      reportingByWorkspace: new Map([['ws-member', { workspaceId: 'ws-coord', suspended: true }]]),
      hasSeatIncumbent: () => true,
      hostBinding: 'host-1',
    });
    expect(suspended?.status).toBe('suspended');
    expect(suspended?.eligibleWorkspaceIds).toEqual(['ws-coord']);

    const noneCoordinator: WorkspaceRecord = {
      ...BASE_RECORDS[0]!,
      coordination: {
        root: '/repo/coord',
        members: ['ws-member'],
        coordinationRevision: 3,
      },
    };
    const none = buildWorkspaceDelegationAuthoritySummary({
      records: [noneCoordinator, BASE_RECORDS[1]!],
      coordinator: noneCoordinator,
      availableWorkspaceIds: available,
      reportingByWorkspace: reporting,
      hasSeatIncumbent: () => true,
      hostBinding: 'host-1',
    });
    expect(none?.workspaceId).toBeNull();
    expect(none?.status).toBe('none');
  });
});
