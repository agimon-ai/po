import { orgHomeNodeId, orgWorkspaceNodeId, type OrgPositionResult } from './orgChartGraph';
import { projectOrgChart, type OrgChartHost, type OrgChartOptions } from './orgChartModel';

/** Who reports to whom on one host, by position. A pure, DOM-free model that web and native can both draw. */

export interface ReportingPerson {
  id: string;
  /** The card this person's workspace has in the workspace graph, which the inspector and URL already address. */
  nodeId: string;
  workspaceId: string;
  workspaceName: string;
  /** Speaks for the workspace, so its decision boundary is edited here. */
  lead: boolean;
  /** Absent when nobody fills the position, or its holder is hidden from this viewer. */
  sessionId?: string;
  name?: string;
  title?: string;
  /** `filled` means someone holds it, but this viewer cannot see who or how they are. */
  state: 'live' | 'dormant' | 'filled' | 'vacant';
  /** The line up is paused, so work goes straight to the owner. */
  paused?: true;
  supervisorHidden?: true;
  progress?: import('@agimon-ai/po-core/apiContracts').AssistantProgress;
  result?: OrgPositionResult;
  pendingReviewCount: number;
  reports: ReportingPerson[];
}

export interface UnplacedWorkspace {
  nodeId: string;
  workspaceId: string;
  home: boolean;
  name: string;
  coordinator?: string;
  /** Assistants here that hold no position. */
  assistants: { sessionId: string; name: string; dormant?: boolean }[];
  /** The workspace itself is on the chart; only these assistants are not. */
  placed: boolean;
}

export interface ReportingTree {
  roots: ReportingPerson[];
  positions: number;
  vacant: number;
  unplaced: UnplacedWorkspace[];
}

type Workspace = ReturnType<typeof projectOrgChart>['hosts'][number]['workspaces'][number];

const seated = (workspace: Workspace | undefined) =>
  workspace?.seat && 'sessionId' in workspace.seat ? workspace.seat : undefined;

/** "Nell Fraser · Editorial" held by Nell Fraser reads "Editorial", because the card already names her. */
function roleOf(title: string, name: string | undefined): string {
  const prefix = name === undefined ? undefined : name + ' · ';
  return prefix !== undefined && title.startsWith(prefix) ? title.slice(prefix.length) : title;
}

/**
 * The host's explicit chart, or undefined when it has none and the workspace structure is all there is to draw.
 * The order of rules matches how the host routes work upward: an explicit line, the workspace lead, the workspace
 * it reports to, then Home.
 */
export function reportingTree(
  hosts: readonly OrgChartHost[],
  hostId: string,
  options: OrgChartOptions = {},
): ReportingTree | undefined {
  const host = projectOrgChart(hosts, { host: hostId }, options).hosts[0];
  // A host that predates reporting lines sends positions without a role.
  if (!host?.workspaces.some(({ positions }) => positions.some(({ role }) => role !== undefined))) return undefined;
  const byId = new Map(host.workspaces.map((workspace) => [workspace.id, workspace]));
  const home = host.workspaces.find(({ kind }) => kind === 'session');
  const sessions = new Map(
    host.workspaces.flatMap((workspace) => workspace.sessions.map((entry) => [entry.id, entry])),
  );
  const people = new Map<string, ReportingPerson>();
  const leads = new Map<string, ReportingPerson>();
  const nodeIdOf = (workspace: Workspace) =>
    workspace.kind === 'session' ? orgHomeNodeId(hostId) : orgWorkspaceNodeId(hostId, workspace.id);
  const reviewsFor = (workspace: Workspace) =>
    host.reviews.filter(({ coordinatorWorkspaceId }) => coordinatorWorkspaceId === workspace.id).length;

  for (const workspace of host.workspaces)
    for (const position of workspace.positions) {
      const session = position.holderSessionId === undefined ? undefined : sessions.get(position.holderSessionId);
      const lead = position.role === 'lead';
      const person: ReportingPerson = {
        id: 'position:' + position.id,
        nodeId: nodeIdOf(workspace),
        workspaceId: workspace.id,
        workspaceName: workspace.name ?? workspace.id,
        lead,
        title: roleOf(position.title, session?.name),
        state: !position.filled ? 'vacant' : session === undefined ? 'filled' : session.dormant ? 'dormant' : 'live',
        pendingReviewCount: lead ? reviewsFor(workspace) : 0,
        reports: [],
        ...(position.holderSessionId === undefined ? {} : { sessionId: position.holderSessionId }),
        ...(session === undefined ? {} : { name: session.name }),
        ...(position.lineSuspended ? { paused: true } : {}),
        ...(position.supervisorHidden ? { supervisorHidden: true } : {}),
        ...(position.holderSessionId && position?.progress ? { progress: position.progress } : {}),
        ...(position.result === undefined ? {} : { result: position.result }),
      };
      people.set(person.id, person);
      if (lead) leads.set(workspace.id, person);
    }
  const positions = people.size;

  const parents = new Map<ReportingPerson, ReportingPerson>();
  /** The lead position, or the coordinator of a workspace that has none. Undefined when nobody is there. */
  const leadOf = (workspace: Workspace | undefined): ReportingPerson | undefined => {
    if (workspace === undefined) return undefined;
    const known = leads.get(workspace.id);
    if (known) return known;
    const seat = seated(workspace);
    if (seat === undefined) return undefined;
    const person: ReportingPerson = {
      id: 'seat:' + workspace.id,
      nodeId: nodeIdOf(workspace),
      workspaceId: workspace.id,
      workspaceName: workspace.name ?? workspace.id,
      lead: true,
      sessionId: seat.sessionId,
      name: seat.name,
      state: seat.status === 'dormant' ? 'dormant' : 'live',
      pendingReviewCount: reviewsFor(workspace),
      reports: [],
    };
    people.set(person.id, person);
    leads.set(workspace.id, person);
    attach(person, aboveWorkspace(person, workspace));
    return person;
  };
  const aboveWorkspace = (person: ReportingPerson, workspace: Workspace): ReportingPerson | undefined => {
    if (workspace.kind === 'session') return undefined;
    if (workspace.reportingStatus === 'suspended') person.paused = true;
    if (workspace.reportingStatus === 'implicit-home') return leadOf(home);
    return workspace.upstreamWorkspaceId === undefined ? undefined : leadOf(byId.get(workspace.upstreamWorkspaceId));
  };
  const attach = (person: ReportingPerson, parent: ReportingPerson | undefined) => {
    // A line that would close a loop is left out, so everyone on it stays visible.
    for (let up = parent; up !== undefined; up = parents.get(up)) if (up === person) return;
    if (parent === undefined) return;
    parents.set(person, parent);
    parent.reports.push(person);
  };
  for (const workspace of host.workspaces)
    for (const position of workspace.positions) {
      const person = people.get('position:' + position.id)!;
      if (position.reportsTo !== undefined) attach(person, people.get('position:' + position.reportsTo));
      else if (person.supervisorHidden || person.paused) continue;
      else attach(person, person.lead ? aboveWorkspace(person, workspace) : leadOf(workspace));
    }

  const placedSessions = new Set([...people.values()].flatMap(({ sessionId }) => (sessionId ? [sessionId] : [])));
  const placedNodes = new Set([...people.values()].map(({ nodeId }) => nodeId));
  const unplaced = host.workspaces
    .map((workspace): UnplacedWorkspace => {
      const seat = seated(workspace);
      const placed = placedNodes.has(nodeIdOf(workspace));
      return {
        nodeId: nodeIdOf(workspace),
        workspaceId: workspace.id,
        home: workspace.kind === 'session',
        name: workspace.name ?? workspace.id,
        placed,
        ...(seat === undefined || placedSessions.has(seat.sessionId) ? {} : { coordinator: seat.name }),
        assistants: workspace.sessions
          .filter(({ id }) => !placedSessions.has(id) && id !== seat?.sessionId)
          .map(({ id, name, dormant }) => ({ sessionId: id, name, ...(dormant ? { dormant } : {}) })),
      };
    })
    .filter((entry) => (entry.placed || entry.home ? entry.assistants.length > 0 || !!entry.coordinator : true));

  return {
    roots: [...people.values()].filter((person) => !parents.has(person)),
    positions,
    vacant: [...people.values()].filter(({ state }) => state === 'vacant').length,
    unplaced,
  };
}

export function reportingPeople(roots: readonly ReportingPerson[]): ReportingPerson[] {
  return roots.flatMap((person) => [person, ...reportingPeople(person.reports)]);
}

/** How a person is addressed in the URL and inspector. A lead is its workspace; a member adds its session. */
export function personSelection(person: ReportingPerson): { nodeId: string; sessionId?: string } | undefined {
  if (person.lead) return { nodeId: person.nodeId };
  return person.sessionId === undefined ? undefined : { nodeId: person.nodeId, sessionId: person.sessionId };
}

/** The selected person and everyone above them, nearest last. Empty when the selection is not on the chart. */
export function reportingPath(
  roots: readonly ReportingPerson[],
  matches: (person: ReportingPerson) => boolean,
): ReportingPerson[] {
  for (const person of roots) {
    if (matches(person)) return [person];
    const below = reportingPath(person.reports, matches);
    if (below.length > 0) return [person, ...below];
  }
  return [];
}

export function selectsPerson(
  selection: { nodeId: string; sessionId?: string } | undefined,
): (person: ReportingPerson) => boolean {
  return (person) =>
    selection !== undefined &&
    person.nodeId === selection.nodeId &&
    (selection.sessionId === undefined ? person.lead : person.sessionId === selection.sessionId);
}
