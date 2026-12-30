import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';

interface ChartSession {
  id: string;
  workspaceId?: string;
  name: string;
  dormant?: boolean;
  assistant?: boolean;
}

interface ChartWorkspace {
  id: string;
  name?: string;
}

export interface OrgChartHost {
  id: string;
  name: string;
  coverage: 'live' | 'stale' | 'offline' | 'unsupported' | 'denied' | 'loading' | 'error';
  coordination?: WorkspaceCoordination;
  workspaces: readonly ChartWorkspace[];
  sessions: readonly ChartSession[];
}

export interface OrgChartSelection {
  host?: string;
  workspace?: string;
  session?: string;
  review?: string;
  view?: 'canvas' | 'list';
}

function reportingText(row: WorkspaceCoordination['workspaces'][number], upstream?: string): string {
  switch (row.reporting.status) {
    case 'approved':
      return upstream ? `Reports to ${upstream}` : 'Upstream workspace unavailable';
    case 'suspended':
      return upstream
        ? `Reporting to ${upstream} is paused. Home has not taken over.`
        : 'Reporting is paused. Home has not taken over.';
    case 'implicit-home':
      return 'Reports to Home';
    case 'sandboxed':
      return 'Sandboxed. Repository reporting does not apply.';
    case 'unavailable':
      return 'Upstream workspace unavailable';
  }
}

export interface OrgChartOptions {
  /** Include ordinary non-assistant sessions (for administrative seat assignment). Defaults to false (assistants and coordinator seats only). */
  includeOrdinarySessions?: boolean;
}

/** The seat carries the session title; the viewer's own session list knows the assistant's name. */
function namedSeat(
  seat: WorkspaceCoordination['homeSeat'] | undefined,
  sessions: readonly ChartSession[],
): WorkspaceCoordination['homeSeat'] | undefined {
  if (seat === undefined || !('sessionId' in seat)) return seat;
  const name = sessions.find((session) => session.id === seat.sessionId)?.name;
  return name === undefined ? seat : { ...seat, name };
}

/** Inventory inputs are already scoped to the current identity. Never recover denied rows from a previous read. */
export function projectOrgChart(
  hosts: readonly OrgChartHost[],
  selection: OrgChartSelection = {},
  options: OrgChartOptions = {},
) {
  const groups = hosts
    .filter(({ id }) => selection.host === undefined || selection.host === id)
    .map((host) => {
      const { id, name, coverage } = host;
      const topology = coverage === 'live' || coverage === 'stale' ? host.coordination : undefined;
      const details = new Map(topology?.workspaces.map((row) => [row.id, row]));
      const inventory = host.workspaces.filter(({ id }) => coverage === 'unsupported' || details.has(id));
      const labels = new Map(inventory.map((workspace) => [workspace.id, workspace.name ?? workspace.id]));
      const workspaces = inventory.map((workspace) => {
        const row = details.get(workspace.id);
        const upstreamId = row?.reporting.coordinatorWorkspaceId;
        const seat = namedSeat(row?.kind === 'session' ? topology?.homeSeat : row?.seat, host.sessions);
        const seatSessionId = seatSession(seat)?.sessionId;
        const workspaceSessions = host.sessions.filter((session) => session.workspaceId === workspace.id);
        const sessions = options.includeOrdinarySessions
          ? workspaceSessions
          : workspaceSessions.filter((session) => session.assistant === true || session.id === seatSessionId);
        const selected =
          selection.host === id &&
          (selection.workspace === workspace.id ||
            (selection.workspace === undefined &&
              row?.kind === 'session' &&
              sessions.some((session) => session.id === selection.session)));
        return {
          ...workspace,
          key: `${id}:${workspace.id}`,
          kind: row?.kind,
          available: row?.available,
          seat,
          reporting:
            row === undefined
              ? undefined
              : reportingText(row, upstreamId === undefined ? undefined : labels.get(upstreamId)),
          reportingStatus: row?.reporting.status,
          positions: row?.positions ?? [],
          upstreamWorkspaceId: upstreamId,
          declarationError: row?.declarationError,
          decisionBoundary: row?.decisionBoundary,
          decisionBoundaryRevision: row?.decisionBoundaryRevision,
          decisionBoundaryAuthor: row?.decisionBoundaryAuthor,
          decisionBoundaryToken: row?.decisionBoundaryToken,
          delegationAuthority: row?.delegationAuthority,
          isDelegationAuthorityNominee: row?.isDelegationAuthorityNominee === true,
          selected,
          sessionMissing:
            selected &&
            coverage === 'live' &&
            selection.session !== undefined &&
            !sessions.some((session) => session.id === selection.session),
          sessions: sessions.map((session) => ({ ...session, selected: selected && selection.session === session.id })),
        };
      });
      const reviews =
        coverage === 'live'
          ? (topology?.reviews ?? []).filter((review) => labels.has(review.coordinatorWorkspaceId))
          : [];
      return {
        id,
        name,
        coverage,
        workspaces,
        homeSeat: namedSeat(topology?.homeSeat, host.sessions),
        reviews,
        review:
          selection.host === id
            ? reviews.find((review) => review.coordinatorWorkspaceId === selection.review)
            : undefined,
      };
    });
  return {
    hosts: groups,
    partialCoverage: hosts.some(({ coverage }) => coverage !== 'live' && coverage !== 'unsupported'),
  };
}

export function coordinatorSeatText(seat?: WorkspaceCoordination['homeSeat']): string {
  if (!seat || seat.status === 'not-visible') return 'Seat unavailable';
  if (seat.status === 'unassigned') return 'Unassigned';
  return 'name' in seat ? `${seat.name} · ${seat.status === 'dormant' ? 'Dormant' : 'Live'}` : 'Seat unavailable';
}

export function pendingCoordinationReviews(host: OrgChartHost) {
  const projected = projectOrgChart([host]).hosts[0];
  return (projected?.reviews ?? []).filter(
    (review) =>
      review.unresolvedError !== undefined ||
      !review.permittedActions.clear ||
      review.pinnedMemberIds.length !== review.proposedMemberIds.length ||
      review.proposedMemberIds.some((id) => !review.pinnedMemberIds.includes(id)) ||
      review.approvePreview.some(({ status }) => status === 'suspended'),
  );
}

export type SessionOrgRole = 'home-coordinator' | 'workspace-coordinator' | 'member-assistant';

export interface SessionOrgSummary {
  role: SessionOrgRole;
  hostId: string;
  workspaceId: string;
  /** Who this session reports to. Absent for Home and for sessions with no reachable upstream. */
  upstream?: {
    label: string;
    workspaceId?: string;
    home?: true;
    paused?: true;
  };
  downstream: { count: number; labels: string[] };
  /** First line of the applicable decision boundary, trimmed for a one-line preview. */
  decisionBoundaryPreview?: string;
}

const BOUNDARY_PREVIEW_LENGTH = 80;

/** The first non-empty line of a decision boundary, cut to one short line. */
export function decisionBoundaryPreview(text: string | undefined): string | undefined {
  const line = text
    ?.split(/\r?\n/u)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (line === undefined) return undefined;
  return line.length > BOUNDARY_PREVIEW_LENGTH ? line.slice(0, BOUNDARY_PREVIEW_LENGTH - 1).trimEnd() + '…' : line;
}

type CoordinationRow = WorkspaceCoordination['workspaces'][number];

function seatSession(
  seat: WorkspaceCoordination['homeSeat'] | undefined,
): { sessionId: string; name: string } | undefined {
  return seat && 'sessionId' in seat ? { sessionId: seat.sessionId, name: seat.name } : undefined;
}

/** Where one session sits in its host's organization, for surfaces outside the org chart. Undefined when it holds no role. */
export function sessionOrgSummary(
  hosts: readonly OrgChartHost[],
  workspaceId: string,
  sessionId: string,
): SessionOrgSummary | undefined {
  for (const host of hosts) {
    const topology = host.coordination;
    if (topology === undefined || (host.coverage !== 'live' && host.coverage !== 'stale')) continue;
    const rows = new Map(topology.workspaces.map((row) => [row.id, row]));
    const label = (id: string): string =>
      rows.get(id)?.name ?? host.workspaces.find((workspace) => workspace.id === id)?.name ?? id;
    const downstreamOf = (predicate: (row: CoordinationRow) => boolean) => {
      const labels = topology.workspaces
        .filter((row) => row.kind !== 'session' && predicate(row))
        .map((row) => label(row.id))
        .sort((left, right) => left.localeCompare(right));
      return { count: labels.length, labels };
    };
    if (seatSession(topology.homeSeat)?.sessionId === sessionId) {
      const home = topology.workspaces.find((candidate) => candidate.kind === 'session');
      if (home !== undefined && home.id !== workspaceId) continue;
      return {
        role: 'home-coordinator',
        hostId: host.id,
        workspaceId,
        downstream: downstreamOf((row) => row.reporting.status === 'implicit-home'),
      };
    }
    const row = rows.get(workspaceId);
    const known = host.sessions.find((session) => session.id === sessionId);
    if (row === undefined) continue;
    if (row.kind !== 'session' && seatSession(row.seat)?.sessionId === sessionId) {
      const { status, coordinatorWorkspaceId } = row.reporting;
      const upstream =
        status === 'implicit-home'
          ? { label: 'Home', home: true as const }
          : (status === 'approved' || status === 'suspended') && coordinatorWorkspaceId !== undefined
            ? {
                label: label(coordinatorWorkspaceId),
                workspaceId: coordinatorWorkspaceId,
                ...(status === 'suspended' ? { paused: true as const } : {}),
              }
            : undefined;
      const preview = decisionBoundaryPreview(row.decisionBoundary);
      return {
        role: 'workspace-coordinator',
        hostId: host.id,
        workspaceId,
        ...(upstream === undefined ? {} : { upstream }),
        downstream: downstreamOf(
          (candidate) =>
            candidate.reporting.coordinatorWorkspaceId === workspaceId &&
            (candidate.reporting.status === 'approved' || candidate.reporting.status === 'suspended'),
        ),
        ...(preview === undefined ? {} : { decisionBoundaryPreview: preview }),
      };
    }
    if (known?.assistant !== true || known.workspaceId !== workspaceId) continue;
    const coordinator = seatSession(row.kind === 'session' ? topology.homeSeat : row.seat);
    const preview = decisionBoundaryPreview(row.decisionBoundary);
    return {
      role: 'member-assistant',
      hostId: host.id,
      workspaceId,
      ...(coordinator === undefined ? {} : { upstream: { label: coordinator.name, workspaceId } }),
      downstream: { count: 0, labels: [] },
      ...(preview === undefined ? {} : { decisionBoundaryPreview: preview }),
    };
  }
  return undefined;
}
