import type {
  PoOrgChartEffectiveSupervisor,
  PoOrgChartPeerProjection,
  PoOrgChartReportingStatus,
  PoOrgChartSeatState,
} from '@agimon-ai/po-core/hubChannel';

export interface ProjectedOrgChartSeat {
  readonly identityKind: 'org-chart-seat';
  readonly workspaceId: string;
  readonly name?: string;
  readonly reportsToWorkspaceId?: string;
  readonly reportingStatus: PoOrgChartReportingStatus;
  readonly seatState: PoOrgChartSeatState;
  readonly incumbentSessionId?: string;
  readonly incumbentSessionName?: string;
  readonly isDelegationAuthorityNominee: boolean;
  readonly nomineeStatus?: 'active' | 'unavailable' | 'suspended';
  readonly hasDecisionBoundary: boolean;
  readonly decisionBoundaryRevision: number;
  /** Advisory Org Chart prose never grants messaging or delegation authority. */
  readonly grantsMessagingPermission: false;
  readonly grantsDelegationPermission: false;
}

export interface ProjectedOrgChart {
  readonly identityKind: 'org-chart';
  readonly selfWorkspaceId?: string;
  readonly selfIsCoordinator: boolean;
  readonly selfIsDelegationAuthorityNominee: boolean;
  readonly selfHasDecisionBoundary: boolean;
  readonly selfDecisionBoundaryRevision: number;
  readonly effectiveSupervisor: PoOrgChartEffectiveSupervisor;
  readonly chartCoordinatorWorkspaceId?: string;
  readonly delegationAuthorityWorkspaceId?: string;
  readonly delegationAuthorityStatus?: 'none' | 'active' | 'unavailable' | 'suspended';
  readonly visibleSeats: readonly ProjectedOrgChartSeat[];
  /** Structural counts only; advisory decisionBoundary prose is intentionally excluded. */
  readonly counts: {
    readonly visibleSeats: number;
    readonly liveOrDormantSeats: number;
    readonly approvedReports: number;
  };
}

export type { PoOrgChartPeerProjection };
