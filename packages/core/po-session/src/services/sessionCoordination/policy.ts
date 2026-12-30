import type { WorkspaceCoordinationApproval, WorkspaceDecisionBoundaryAuthor } from '@agimon-ai/po-core/history';
import {
  COORDINATOR_SESSION_PROVENANCE,
  REMOTE_CONVERSATION_SESSION_PROVENANCE,
  type PoOrgChartEffectiveSupervisor,
  type PoOrgChartPeerProjection,
  type PoOrgChartReportingStatus,
  type PoOrgChartSeatState,
  type PoOrgChartWorkspaceNode,
  type PoSessionCommunicationPolicy,
  type PoSessionCommunicationPolicyInput,
  type PoSessionCommunicationSubject,
  type PoSessionCoordinationPolicy,
  type PoWorkspaceReportsTo,
} from '@agimon-ai/po-core/hubChannel';

export const BRIEF_MAX = 4_000;

/** ponytail: a fixed per-coordinator budget; add configuration only when another number is needed. */
export const COORDINATOR_STARTS_PER_HOUR = 5;
export const COORDINATOR_START_WINDOW_MS = 60 * 60 * 1000;

export function assertCoordinatorStartBudget(count: number): void {
  if (count >= COORDINATOR_STARTS_PER_HOUR)
    throw new Error(`A coordinator can start at most ${COORDINATOR_STARTS_PER_HOUR} sessions an hour.`);
}

/** Refused before anything is created or a start is spent, on every host. */
export function assertCoordinatorBrief(brief: string): void {
  if (brief.length > BRIEF_MAX)
    throw new Error(
      `A brief is at most ${BRIEF_MAX} characters, and this one is ${brief.length}. Put the detail in a file and name the file in the brief.`,
    );
}

/**
 * A coordinator starts work in its own workspace. Across workspaces, a workspace under an owner-approved repository
 * coordinator takes starts from that coordinator only; any other non-Home workspace from Home only. Either way, only
 * when the target has no live or dormant coordinator of its own.
 */
export function assertCoordinatorStartScope(
  callerWorkspaceId: string | undefined,
  homeWorkspaceId: string | undefined,
  workspace:
    | { id: string; kind?: 'session'; available?: boolean; sandbox?: string; reportsTo?: PoWorkspaceReportsTo }
    | undefined,
  hasCoordinator: boolean,
): void {
  if (workspace === undefined || workspace.available === false || workspace.sandbox !== undefined)
    throw new Error('The target workspace is unavailable.');
  if (workspace.id === callerWorkspaceId) return;
  if (callerWorkspaceId === undefined || callerWorkspaceId !== upstreamWorkspace(workspace, homeWorkspaceId)) {
    if (workspace.reportsTo !== undefined)
      throw new Error('Only its repository coordinator can target this workspace.');
    throw new Error('Only the home coordinator can target another workspace.');
  }
  if (hasCoordinator) throw new Error('This workspace has a coordinator. Ask it to start the session.');
}

const coordinates = (session: PoSessionCommunicationSubject): boolean =>
  session.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;

const remote = (session: PoSessionCommunicationSubject): boolean =>
  session.sessionProvenance === REMOTE_CONVERSATION_SESSION_PROVENANCE;

const homeWorkspace = (input: PoSessionCommunicationPolicyInput): string | undefined =>
  input.workspaces.find((workspace) => workspace.kind === 'session')?.id;

type PolicyWorkspace = PoSessionCommunicationPolicyInput['workspaces'][number];

const workspaceOf = (input: PoSessionCommunicationPolicyInput, id: string | undefined): PolicyWorkspace | undefined =>
  id === undefined ? undefined : input.workspaces.find((entry) => entry.id === id);

const usable = (workspace: PolicyWorkspace | undefined): workspace is PolicyWorkspace =>
  workspace !== undefined &&
  workspace.kind !== 'session' &&
  workspace.sandbox === undefined &&
  workspace.available !== false;

/** A suspended explicit edge still masks the implicit Home edge. */
const upstreamWorkspace = (workspace: PolicyWorkspace | undefined, homeId: string | undefined): string | undefined => {
  if (workspace?.kind === 'session') return undefined;
  if (workspace?.reportsTo === undefined) return homeId;
  return workspace.reportsTo.suspended ? undefined : workspace.reportsTo.workspaceId;
};

/** The workspace has a live or dormant coordinator of its own. */
const assigned = (input: PoSessionCommunicationPolicyInput, workspaceId: string): boolean =>
  input.sessions.some((session) => session.workspaceId === workspaceId && coordinates(session)) ||
  input.dormantSessions.some(
    (record) =>
      record.workspaceId === workspaceId &&
      record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
      !input.sessions.some((session) => session.id === record.sessionId),
  );

/** Where a subject directly reports, whether or not that workspace currently has a live coordinator. */
function supervisorWorkspace(input: PoSessionCommunicationPolicyInput, session: PoSessionCommunicationSubject) {
  const workspace = workspaceOf(input, session.workspaceId);
  if (!coordinates(session) && session.workspaceId !== undefined && assigned(input, session.workspaceId))
    return session.workspaceId;
  const upstream = upstreamWorkspace(workspace, homeWorkspace(input));
  if (workspace?.reportsTo !== undefined && (!usable(workspace) || !usable(workspaceOf(input, upstream))))
    return undefined;
  // Keep implicit Home-to-coordinator behavior even for a legacy coordinator without a recorded workspace.
  if (coordinates(session) || usable(workspace)) return upstream;
  return undefined;
}

/** Communication is symmetric. A message grant never grants lifecycle authority. */
export const canSessionsCommunicate: PoSessionCommunicationPolicy = (input) => {
  const { source, target } = input;
  if (source.id === target.id) return false;
  if (source.parentSessionId === target.id || target.parentSessionId === source.id) return true;
  if (remote(source) || remote(target)) return false;
  if (input.positionRole && !source.parentSessionId && !target.parentSessionId) return true;
  // The person linked the two by naming one to the other with `@session:`.
  if (input.mentioned === true) return true;
  // A host package placed one for the other as its owner, as Calendar does for an event's session.
  if (input.launched === true) return true;
  if (
    (coordinates(source) || coordinates(target)) &&
    source.workspaceId !== undefined &&
    source.workspaceId === target.workspaceId
  )
    return true;
  if (sessionCoordinates(input) || sessionCoordinates({ ...input, source: target, target: source })) return true;
  // Only seated siblings of an explicit, active manager. Never infer peers from Home fallback.
  if (coordinates(source) && coordinates(target) && !source.parentSessionId && !target.parentSessionId) {
    const left = workspaceOf(input, source.workspaceId);
    const right = workspaceOf(input, target.workspaceId);
    const manager = left?.reportsTo?.workspaceId;
    if (
      manager &&
      usable(left) &&
      usable(right) &&
      usable(workspaceOf(input, manager)) &&
      !left.reportsTo?.suspended &&
      right.reportsTo?.workspaceId === manager &&
      !right.reportsTo.suspended
    )
      return true;
  }
  if (source.workspaceId !== undefined && source.workspaceId === target.workspaceId && input.filesOverlap) return true;
  return (source.groups ?? []).some((group) => target.groups?.includes(group) === true);
};

/**
 * The hierarchy only, never a group, a mention, shared files or a parent link: `target` coordinates
 * `source` when it is the coordinator of `source`'s workspace, Home standing in for a workspace
 * without one, Home over a workspace coordinator, or an approved repository coordinator over its
 * direct members, which Home then no longer reaches.
 */
export const sessionCoordinates: PoSessionCoordinationPolicy = (input) => {
  const { source, target } = input;
  if (source.id === target.id || !coordinates(target) || remote(source) || remote(target)) return false;
  return target.workspaceId !== undefined && target.workspaceId === supervisorWorkspace(input, source);
};

export interface ProjectOrgChartWorkspace {
  readonly id: string;
  readonly name?: string;
  readonly kind?: 'session';
  readonly available?: boolean;
  readonly sandbox?: string;
  readonly reportsTo?: PoWorkspaceReportsTo;
  readonly decisionBoundary?: string;
  readonly decisionBoundaryRevision?: number;
  readonly decisionBoundaryAuthor?: WorkspaceDecisionBoundaryAuthor;
  readonly coordination?: WorkspaceCoordinationApproval;
}

export interface ProjectOrgChartInput {
  readonly sessions: PoSessionCommunicationPolicyInput['sessions'];
  readonly dormantSessions: PoSessionCommunicationPolicyInput['dormantSessions'];
  readonly workspaces: readonly ProjectOrgChartWorkspace[];
  readonly directoryReady?: (workspaceId: string) => boolean;
  /** Session IDs visible to the caller; hidden incumbents and author session IDs are redacted. */
  readonly visibleSessionIds?: ReadonlySet<string>;
  /** Workspace IDs visible to the caller; hidden workspaces never appear in the projection. */
  readonly visibleWorkspaceIds?: ReadonlySet<string>;
  /** Optional lookup for session display names (live and dormant). */
  readonly sessionName?: (sessionId: string) => string | undefined;
}

function resolveCoordinatorSeat(
  input: ProjectOrgChartInput,
  workspaceId: string,
): { readonly seatState: PoOrgChartSeatState; readonly incumbentSessionId?: string } {
  const live = input.sessions.find((session) => session.workspaceId === workspaceId && coordinates(session));
  if (live !== undefined) return { seatState: 'live', incumbentSessionId: live.id };
  const dormant = input.dormantSessions.find(
    (record) =>
      record.workspaceId === workspaceId &&
      record.sessionProvenance === COORDINATOR_SESSION_PROVENANCE &&
      !input.sessions.some((session) => session.id === record.sessionId),
  );
  if (dormant !== undefined) return { seatState: 'dormant', incumbentSessionId: dormant.sessionId };
  return { seatState: 'unassigned' };
}

function resolveChartForWorkspace(
  workspaces: readonly ProjectOrgChartWorkspace[],
  workspaceId: string | undefined,
): ProjectOrgChartWorkspace | undefined {
  if (workspaceId === undefined) return undefined;
  return workspaces.find(
    (candidate) =>
      candidate.coordination !== undefined &&
      (candidate.id === workspaceId || candidate.coordination.members.includes(workspaceId)),
  );
}

function evaluateNomineeStatus(
  input: ProjectOrgChartInput,
  chartCoordinator: ProjectOrgChartWorkspace,
  nomineeWorkspaceId: string | undefined,
): 'none' | 'active' | 'unavailable' | 'suspended' {
  if (nomineeWorkspaceId === undefined) return 'none';
  const nominee = input.workspaces.find((workspace) => workspace.id === nomineeWorkspaceId);
  if (
    nominee === undefined ||
    nominee.kind === 'session' ||
    nominee.sandbox !== undefined ||
    nominee.available === false
  ) {
    return 'unavailable';
  }
  if (nomineeWorkspaceId !== chartCoordinator.id) {
    const edge = nominee.reportsTo;
    if (edge === undefined || edge.workspaceId !== chartCoordinator.id || edge.suspended === true) {
      return 'suspended';
    }
  }
  const seat = resolveCoordinatorSeat(input, nomineeWorkspaceId);
  return seat.seatState === 'unassigned' ? 'unavailable' : 'active';
}

/**
 * Pure, caller-scoped org-chart projection for Brain peer discovery and metadata-only prompt context.
 * Projects the caller's effective supervisor via `supervisorWorkspace()` separately from workspace `reportsTo`,
 * includes attributed `decisionBoundary` prose for visible chart workspaces, and redacts hidden workspaces/seats.
 */
export function projectOrgChartForPeerGraph(
  input: ProjectOrgChartInput,
  sourceSessionId: string,
): PoOrgChartPeerProjection {
  const liveSource = input.sessions.find((session) => session.id === sourceSessionId);
  const dormantSource =
    liveSource === undefined ? input.dormantSessions.find((record) => record.sessionId === sourceSessionId) : undefined;
  const source: PoSessionCommunicationSubject | undefined =
    liveSource ??
    (dormantSource === undefined
      ? undefined
      : {
          id: dormantSource.sessionId,
          workspaceId: dormantSource.workspaceId,
          sessionProvenance: dormantSource.sessionProvenance,
        });

  if (source === undefined || remote(source)) {
    return {
      selfIsCoordinator: false,
      selfHasDecisionBoundary: false,
      selfDecisionBoundaryRevision: 0,
      selfIsDelegationAuthorityNominee: false,
      effectiveSupervisor: { kind: 'none', seatState: 'unassigned' },
      workspaces: [],
    };
  }

  const sourceWorkspace = input.workspaces.find((workspace) => workspace.id === source.workspaceId);
  const selfIsCoordinator = coordinates(source) && source.parentSessionId === undefined;
  const selfHasDecisionBoundary =
    sourceWorkspace?.decisionBoundary !== undefined && sourceWorkspace.decisionBoundary.trim() !== '';
  const selfDecisionBoundaryRevision = sourceWorkspace?.decisionBoundaryRevision ?? 0;

  const isWorkspaceVisible = (workspaceId: string): boolean =>
    input.visibleWorkspaceIds === undefined || input.visibleWorkspaceIds.has(workspaceId);
  const isSessionVisible = (sessionId: string): boolean =>
    input.visibleSessionIds === undefined || input.visibleSessionIds.has(sessionId);

  const policyInput: PoSessionCommunicationPolicyInput = {
    source,
    target: source,
    sessions: input.sessions,
    dormantSessions: input.dormantSessions,
    workspaces: input.workspaces,
    filesOverlap: false,
  };
  const homeId = homeWorkspace(policyInput);
  const directoryUnready =
    source.workspaceId !== undefined && input.directoryReady !== undefined && !input.directoryReady(source.workspaceId);

  let effectiveSupervisor: PoOrgChartEffectiveSupervisor;
  let effectiveSupervisorWorkspaceId: string | undefined;
  if (directoryUnready || sourceWorkspace?.sandbox !== undefined) {
    effectiveSupervisor = { kind: 'unavailable', seatState: 'unassigned' };
  } else {
    const supervisorId = supervisorWorkspace(policyInput, source);
    effectiveSupervisorWorkspaceId = supervisorId;
    if (supervisorId === undefined) {
      effectiveSupervisor = {
        kind: sourceWorkspace?.reportsTo?.suspended === true ? 'suspended' : 'none',
        seatState: 'unassigned',
      };
    } else {
      const supWorkspace = input.workspaces.find((workspace) => workspace.id === supervisorId);
      const seat = resolveCoordinatorSeat(input, supervisorId);
      const kind: PoOrgChartEffectiveSupervisor['kind'] =
        supervisorId === source.workspaceId
          ? 'local-coordinator'
          : supervisorId === homeId && sourceWorkspace?.reportsTo === undefined
            ? 'home'
            : 'upstream-coordinator';
      const supVisible = isWorkspaceVisible(supervisorId);
      const incumbentVisible = seat.incumbentSessionId !== undefined && isSessionVisible(seat.incumbentSessionId);
      const seatState: PoOrgChartSeatState =
        seat.incumbentSessionId !== undefined && !incumbentVisible ? 'redacted' : seat.seatState;
      const incumbentName =
        incumbentVisible && seat.incumbentSessionId !== undefined
          ? input.sessionName?.(seat.incumbentSessionId)
          : undefined;
      effectiveSupervisor = {
        kind,
        ...(supVisible ? { workspaceId: supervisorId } : {}),
        ...(supVisible && supWorkspace?.name !== undefined ? { workspaceName: supWorkspace.name } : {}),
        seatState,
        ...(incumbentVisible && seat.incumbentSessionId !== undefined
          ? { incumbentSessionId: seat.incumbentSessionId }
          : {}),
        ...(incumbentName !== undefined ? { incumbentSessionName: incumbentName } : {}),
      };
    }
  }

  const chartCoordinator = resolveChartForWorkspace(input.workspaces, source.workspaceId);
  const rawNomineeId = chartCoordinator?.coordination?.delegationAuthorityWorkspaceId;
  const nomineeStatus =
    chartCoordinator === undefined ? undefined : evaluateNomineeStatus(input, chartCoordinator, rawNomineeId);
  const selfIsDelegationAuthorityNominee =
    selfIsCoordinator &&
    liveSource !== undefined &&
    source.workspaceId !== undefined &&
    rawNomineeId === source.workspaceId &&
    nomineeStatus === 'active';

  const relevantIds = new Set<string>();
  if (source.workspaceId !== undefined) relevantIds.add(source.workspaceId);
  if (effectiveSupervisorWorkspaceId !== undefined) relevantIds.add(effectiveSupervisorWorkspaceId);
  if (chartCoordinator !== undefined) {
    relevantIds.add(chartCoordinator.id);
    for (const memberId of chartCoordinator.coordination?.members ?? []) relevantIds.add(memberId);
  }
  for (const workspace of input.workspaces) {
    const seat = resolveCoordinatorSeat(input, workspace.id);
    if (seat.incumbentSessionId !== undefined && isSessionVisible(seat.incumbentSessionId)) {
      relevantIds.add(workspace.id);
    }
  }

  const workspaces: PoOrgChartWorkspaceNode[] = [];
  for (const workspace of input.workspaces) {
    if (!relevantIds.has(workspace.id) || !isWorkspaceVisible(workspace.id)) continue;
    const seat = resolveCoordinatorSeat(input, workspace.id);
    const incumbentVisible = seat.incumbentSessionId !== undefined && isSessionVisible(seat.incumbentSessionId);
    const seatState: PoOrgChartSeatState =
      seat.incumbentSessionId !== undefined && !incumbentVisible ? 'redacted' : seat.seatState;
    const incumbentName =
      incumbentVisible && seat.incumbentSessionId !== undefined
        ? input.sessionName?.(seat.incumbentSessionId)
        : undefined;

    const edge = workspace.reportsTo;
    let reportingStatus: PoOrgChartReportingStatus;
    let reportsToWorkspaceId: string | undefined;
    if (workspace.sandbox !== undefined) {
      reportingStatus = 'sandboxed';
    } else if (edge === undefined) {
      reportingStatus = workspace.kind === 'session' ? 'approved' : 'implicit-home';
      if (workspace.kind !== 'session' && homeId !== undefined && isWorkspaceVisible(homeId)) {
        reportsToWorkspaceId = homeId;
      }
    } else if (!isWorkspaceVisible(edge.workspaceId)) {
      reportingStatus = 'redacted';
    } else if (
      !input.workspaces.some((candidate) => candidate.id === edge.workspaceId && candidate.available !== false)
    ) {
      reportingStatus = 'unavailable';
    } else {
      reportingStatus = edge.suspended ? 'suspended' : 'approved';
      reportsToWorkspaceId = edge.workspaceId;
    }

    const author = workspace.decisionBoundaryAuthor;
    const redactedAuthor =
      author === undefined
        ? undefined
        : author.kind === 'owner'
          ? ({ kind: 'owner' } as const)
          : isSessionVisible(author.sessionId)
            ? ({ kind: 'member', sessionId: author.sessionId } as const)
            : ({ kind: 'member' } as const);

    const workspaceChart = resolveChartForWorkspace(input.workspaces, workspace.id);
    const isNominee =
      workspaceChart !== undefined && workspaceChart.coordination?.delegationAuthorityWorkspaceId === workspace.id;
    const workspaceNomineeStatus =
      isNominee && workspaceChart !== undefined
        ? evaluateNomineeStatus(input, workspaceChart, workspace.id)
        : undefined;

    workspaces.push({
      workspaceId: workspace.id,
      ...(workspace.name === undefined ? {} : { name: workspace.name }),
      ...(workspace.decisionBoundary === undefined ? {} : { decisionBoundary: workspace.decisionBoundary }),
      decisionBoundaryRevision: workspace.decisionBoundaryRevision ?? 0,
      ...(redactedAuthor === undefined ? {} : { decisionBoundaryAuthor: redactedAuthor }),
      ...(reportsToWorkspaceId === undefined ? {} : { reportsToWorkspaceId }),
      reportingStatus,
      seatState,
      ...(incumbentVisible && seat.incumbentSessionId !== undefined
        ? { incumbentSessionId: seat.incumbentSessionId }
        : {}),
      ...(incumbentName === undefined ? {} : { incumbentSessionName: incumbentName }),
      isDelegationAuthorityNominee: isNominee,
      ...(workspaceNomineeStatus !== undefined && workspaceNomineeStatus !== 'none'
        ? { nomineeStatus: workspaceNomineeStatus }
        : {}),
    });
  }

  return {
    ...(source.workspaceId !== undefined && isWorkspaceVisible(source.workspaceId)
      ? { selfWorkspaceId: source.workspaceId }
      : {}),
    selfIsCoordinator,
    selfHasDecisionBoundary,
    selfDecisionBoundaryRevision,
    selfIsDelegationAuthorityNominee,
    effectiveSupervisor,
    ...(chartCoordinator !== undefined && isWorkspaceVisible(chartCoordinator.id)
      ? { chartCoordinatorWorkspaceId: chartCoordinator.id }
      : {}),
    ...(rawNomineeId !== undefined && isWorkspaceVisible(rawNomineeId)
      ? { delegationAuthorityWorkspaceId: rawNomineeId }
      : {}),
    ...(nomineeStatus === undefined ? {} : { delegationAuthorityStatus: nomineeStatus }),
    workspaces,
  };
}

/**
 * Formats ONLY trusted structural Org Chart metadata for privileged `before_agent_start` prompt context.
 * NEVER inlines raw member-authored or owner-authored `decisionBoundary` prose; agents read attributed
 * boundary prose solely as structured peer data through `brain.graph({ kind: 'peers' })` / `brain.node(...)`.
 */
