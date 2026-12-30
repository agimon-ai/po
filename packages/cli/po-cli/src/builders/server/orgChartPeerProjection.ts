import type { WorkspaceRecord } from '@agimon-ai/po-core/history';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import type {
  PoOrgChartPeerProjection,
  PoOrgChartProjectionService,
  PoSessionCommunicationPolicyInput,
  PoWorkspaceReportsTo,
} from '@agimon-ai/po-core/hubChannel';
import { canSessionsCommunicate, projectOrgChartForPeerGraph } from '@agimon-ai/po-session';

import { resolveVisibleWorkspaceIds } from './workspaceAdmission';

export const EMPTY_ORG_CHART_PEER_PROJECTION: PoOrgChartPeerProjection = {
  selfIsCoordinator: false,
  selfHasDecisionBoundary: false,
  selfDecisionBoundaryRevision: 0,
  selfIsDelegationAuthorityNominee: false,
  effectiveSupervisor: { kind: 'none', seatState: 'unassigned' },
  workspaces: [],
};

export interface AdmittedHubWorkspace {
  readonly id: string;
  readonly available?: boolean;
  readonly sandbox?: string;
}

export type PeerProjectionLiveSession = PoSessionCommunicationPolicyInput['sessions'][number] & {
  readonly name?: string;
};

export type PeerProjectionDormantSession = PoSessionCommunicationPolicyInput['dormantSessions'][number] & {
  readonly name?: string;
};

export interface OrgChartPeerProjectionDeps {
  readonly records: () => readonly WorkspaceRecord[];
  readonly reporting: (records: readonly WorkspaceRecord[]) => ReadonlyMap<string, PoWorkspaceReportsTo>;
  readonly hubWorkspaces: () => readonly AdmittedHubWorkspace[] | undefined;
  readonly liveSessions: () => readonly PeerProjectionLiveSession[];
  readonly dormantSessions: () => readonly PeerProjectionDormantSession[];
  /** Optional caller/relay workspace admission filter matching `GET /api/workspace-coordination`. */
  readonly allowsWorkspace?: (workspaceId: string) => boolean;
}

/**
 * Production host-scoped org-chart peer projection.
 * Fails closed with `EMPTY_ORG_CHART_PEER_PROJECTION` when caller visibility cannot be established
 * (missing, dormant, unadmitted, unavailable, sandboxed, or scope-denied source session).
 */
export function createOrgChartPeerProjection(deps: OrgChartPeerProjectionDeps): PoOrgChartProjectionService {
  return {
    workspaceStructure() {
      const admitted = new Map((deps.hubWorkspaces() ?? []).map((workspace) => [workspace.id, workspace]));
      const records = deps.records();
      const reporting = deps.reporting(records);
      const live = deps.liveSessions();
      const dormant = deps.dormantSessions();
      return records.map((record) => {
        const workspace = admitted.get(record.id);
        const line = reporting.get(record.id);
        const coordinator =
          live.find(
            (session) =>
              session.workspaceId === record.id && session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
          )?.id ??
          dormant.find(
            (session) =>
              session.workspaceId === record.id && session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
          )?.sessionId;
        return {
          id: record.id,
          ...(record.name === undefined ? {} : { name: record.name }),
          home: record.kind === 'session',
          available: workspace !== undefined && workspace.available !== false && record.sandbox === undefined,
          ...(line === undefined
            ? {}
            : { reportsTo: { workspaceId: line.workspaceId, suspended: line.suspended === true } }),
          ...(coordinator === undefined ? {} : { coordinatorSessionId: coordinator }),
        };
      });
    },
    projectForPeerGraph(sourceSessionId) {
      const admittedWorkspaces = deps.hubWorkspaces();
      const liveWorkspaces = new Map((admittedWorkspaces ?? []).map((workspace) => [workspace.id, workspace]));
      const servedWorkspaces = admittedWorkspaces?.filter(
        (workspace) => workspace.available !== false && workspace.sandbox === undefined,
      );
      const visibleWorkspaceIds = resolveVisibleWorkspaceIds(servedWorkspaces, deps.allowsWorkspace);
      const liveSessions = deps.liveSessions();
      const source = liveSessions.find((session) => session.id === sourceSessionId);
      if (
        source === undefined ||
        admittedWorkspaces === undefined ||
        (source.workspaceId !== undefined && !visibleWorkspaceIds.has(source.workspaceId))
      ) {
        return EMPTY_ORG_CHART_PEER_PROJECTION;
      }

      const records = deps.records();
      const reporting = deps.reporting(records);
      const chartWorkspaces = records.map((record) => ({
        id: record.id,
        name: record.name,
        kind: record.kind,
        available: liveWorkspaces.get(record.id)?.available,
        sandbox: record.sandbox,
        reportsTo: reporting.get(record.id),
        decisionBoundary: record.decisionBoundary,
        decisionBoundaryRevision: record.decisionBoundaryRevision,
        decisionBoundaryAuthor: record.decisionBoundaryAuthor,
        coordination: record.coordination,
      }));
      const dormantSessions = deps.dormantSessions();
      const visibleSessionIds = new Set<string>([sourceSessionId]);
      for (const candidate of liveSessions) {
        if (
          canSessionsCommunicate({
            source,
            target: candidate,
            sessions: liveSessions,
            dormantSessions,
            workspaces: chartWorkspaces,
            filesOverlap: false,
          })
        ) {
          visibleSessionIds.add(candidate.id);
        }
      }
      const nameLookup = (id: string): string | undefined =>
        liveSessions.find((session) => session.id === id)?.name ??
        dormantSessions.find((session) => session.sessionId === id)?.name;

      return projectOrgChartForPeerGraph(
        {
          sessions: liveSessions,
          dormantSessions,
          workspaces: chartWorkspaces,
          visibleSessionIds,
          visibleWorkspaceIds,
          sessionName: nameLookup,
        },
        sourceSessionId,
      );
    },
  };
}
