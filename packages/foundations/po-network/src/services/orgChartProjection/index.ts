import type { PoOrgChartPeerProjection, PoOrgChartWorkspaceNode } from '@agimon-ai/po-core/hubChannel';

import type { ProjectedOrgChart, ProjectedOrgChartSeat } from './type';

export type { ProjectedOrgChart, ProjectedOrgChartSeat } from './type';

function projectOrgChartSeat(node: PoOrgChartWorkspaceNode): ProjectedOrgChartSeat {
  const hasDecisionBoundary = typeof node.decisionBoundary === 'string' && node.decisionBoundary.trim().length > 0;
  return Object.freeze({
    identityKind: 'org-chart-seat' as const,
    workspaceId: node.workspaceId,
    ...(node.name !== undefined ? { name: node.name } : {}),
    ...(node.reportsToWorkspaceId !== undefined ? { reportsToWorkspaceId: node.reportsToWorkspaceId } : {}),
    reportingStatus: node.reportingStatus,
    seatState: node.seatState,
    ...(node.incumbentSessionId !== undefined ? { incumbentSessionId: node.incumbentSessionId } : {}),
    ...(node.incumbentSessionName !== undefined ? { incumbentSessionName: node.incumbentSessionName } : {}),
    isDelegationAuthorityNominee: node.isDelegationAuthorityNominee,
    ...(node.nomineeStatus !== undefined ? { nomineeStatus: node.nomineeStatus } : {}),
    hasDecisionBoundary,
    decisionBoundaryRevision: node.decisionBoundaryRevision,
    // Advisory decisionBoundary prose is deliberately stripped and never grants authority.
    grantsMessagingPermission: false,
    grantsDelegationPermission: false,
  });
}

export function projectOrgChart(projection: PoOrgChartPeerProjection | undefined): ProjectedOrgChart | undefined {
  if (!projection) return undefined;
  const visibleSeats = Object.freeze(projection.workspaces.map(projectOrgChartSeat));
  const liveOrDormantSeats = visibleSeats.filter(
    (seat) => seat.seatState === 'live' || seat.seatState === 'dormant',
  ).length;
  const approvedReports =
    projection.selfWorkspaceId !== undefined
      ? visibleSeats.filter(
          (seat) => seat.reportingStatus === 'approved' && seat.reportsToWorkspaceId === projection.selfWorkspaceId,
        ).length
      : 0;
  return Object.freeze({
    identityKind: 'org-chart' as const,
    ...(projection.selfWorkspaceId !== undefined ? { selfWorkspaceId: projection.selfWorkspaceId } : {}),
    selfIsCoordinator: projection.selfIsCoordinator,
    selfIsDelegationAuthorityNominee: projection.selfIsDelegationAuthorityNominee,
    selfHasDecisionBoundary: projection.selfHasDecisionBoundary,
    selfDecisionBoundaryRevision: projection.selfDecisionBoundaryRevision,
    effectiveSupervisor: Object.freeze({ ...projection.effectiveSupervisor }),
    ...(projection.chartCoordinatorWorkspaceId !== undefined
      ? { chartCoordinatorWorkspaceId: projection.chartCoordinatorWorkspaceId }
      : {}),
    ...(projection.delegationAuthorityWorkspaceId !== undefined
      ? { delegationAuthorityWorkspaceId: projection.delegationAuthorityWorkspaceId }
      : {}),
    ...(projection.delegationAuthorityStatus !== undefined
      ? { delegationAuthorityStatus: projection.delegationAuthorityStatus }
      : {}),
    visibleSeats,
    counts: Object.freeze({
      visibleSeats: visibleSeats.length,
      liveOrDormantSeats,
      approvedReports,
    }),
  });
}
