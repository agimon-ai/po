import type { AssistantProgress, WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import type {
  OrgChartGraph,
  OrgGraphEdge,
  OrgHomeNodeData,
  OrgPositionResult,
  OrgWorkspaceNodeData,
  ReportingPerson,
  ReportingTree,
} from '@agimon-ai/po-web-dashboard/core';

/**
 * Pure projection of the shared org chart graph into the phone's indented tree and its
 * Decision Control inspector. No React or native imports so tests run in node.
 */

type Seat = OrgHomeNodeData['seat'];

/** `position` is a job nobody visible fills, so there is nobody to open. */
export type OrgTreeRowKind = 'home' | 'workspace' | 'member' | 'overflow' | 'position';

export interface OrgTreeRow {
  /** Selection id: graph node id, or member:<host>:<workspace>:<session> for a member assistant. */
  id: string;
  kind: OrgTreeRowKind;
  hostId: string;
  depth: number;
  /** For each ancestor level 1..depth-1, whether its vertical rail keeps running past this row. */
  rails: boolean[];
  /** The last child of its parent, so the connector ends in an elbow. */
  last: boolean;
  name: string;
  /** The coordinator seat for home and workspace rows. */
  seat?: Seat;
  workspaceId?: string;
  sessionId?: string;
  /** The org chart position of the seat or member. */
  role?: string;
  result?: OrgPositionResult;
  progress?: AssistantProgress;
  teamSize?: number;
  vacancies?: string[];
  dormant?: boolean;
  /** The reporting edge from its parent. */
  edge?: OrgGraphEdge;
  pendingReviewCount?: number;
  decisionBoundaryPreview?: string;
  delegationNominee?: boolean;
  lane?: OrgWorkspaceNodeData['lane'];
  overflow?: number;
  /** From the explicit chart: a person, named first, under the row they report to. */
  person?: { parentId?: string; filled: boolean; paused?: true; workspaceName: string };
}

export interface OrgTreeHost {
  hostId: string;
  hostName: string;
  rows: OrgTreeRow[];
  /** Independent & Sandboxed workspaces, each followed by its members. With an explicit chart, whoever is not on it. */
  lane: OrgTreeRow[];
  explicit?: true;
}

export const orgMemberRowId = (hostId: string, workspaceId: string, sessionId: string): string =>
  'member:' + hostId + ':' + workspaceId + ':' + sessionId;

const positionFields = ({ seatRole, result, teamSize, vacancies }: OrgWorkspaceNodeData | OrgHomeNodeData) => ({
  ...(seatRole === undefined ? {} : { role: seatRole }),
  ...(result === undefined ? {} : { result }),
  ...(teamSize === undefined ? {} : { teamSize }),
  ...(vacancies === undefined ? {} : { vacancies }),
});

function workspaceRow(
  data: OrgWorkspaceNodeData,
  id: string,
  depth: number,
  rails: boolean[],
  last: boolean,
  edge?: OrgGraphEdge,
): OrgTreeRow {
  return {
    id,
    kind: 'workspace',
    hostId: data.hostId,
    depth,
    rails,
    last,
    name: data.name,
    workspaceId: data.workspaceId,
    pendingReviewCount: data.pendingReviewCount,
    delegationNominee: data.delegationNominee,
    ...(data.seat === undefined ? {} : { seat: data.seat }),
    ...positionFields(data),
    ...(edge === undefined ? {} : { edge }),
    ...(data.decisionBoundaryPreview === undefined ? {} : { decisionBoundaryPreview: data.decisionBoundaryPreview }),
    ...(data.lane === undefined ? {} : { lane: data.lane }),
  };
}

function memberRows(data: OrgWorkspaceNodeData, depth: number, rails: boolean[], moreBelow: boolean): OrgTreeRow[] {
  const total = data.members.length + (data.memberOverflow > 0 ? 1 : 0);
  const rows: OrgTreeRow[] = data.members.map((member, index) => ({
    id: orgMemberRowId(data.hostId, data.workspaceId, member.sessionId),
    kind: 'member',
    hostId: data.hostId,
    depth,
    rails,
    last: index === total - 1 && !moreBelow,
    name: member.name,
    workspaceId: data.workspaceId,
    sessionId: member.sessionId,
    ...(member.role === undefined ? {} : { role: member.role }),
    ...(member.result === undefined ? {} : { result: member.result }),
    ...(member.dormant ? { dormant: true } : {}),
  }));
  if (data.memberOverflow > 0)
    rows.push({
      id: 'overflow:' + data.hostId + ':' + data.workspaceId,
      kind: 'overflow',
      hostId: data.hostId,
      depth,
      rails,
      last: !moreBelow,
      name: '',
      workspaceId: data.workspaceId,
      overflow: data.memberOverflow,
    });
  return rows;
}

function personRows(
  hostId: string,
  person: ReportingPerson,
  depth: number,
  rails: boolean[],
  last: boolean,
  parentId?: string,
): OrgTreeRow[] {
  const { lead, sessionId, name, title, state, workspaceId, workspaceName } = person;
  const visible = sessionId !== undefined && name !== undefined;
  const id = lead ? person.nodeId : visible ? orgMemberRowId(hostId, workspaceId, sessionId) : person.id;
  const row: OrgTreeRow = {
    id,
    kind: lead ? 'workspace' : visible ? 'member' : 'position',
    hostId,
    depth,
    rails,
    last,
    name: lead ? workspaceName : (name ?? title ?? ''),
    workspaceId,
    pendingReviewCount: person.pendingReviewCount,
    person: {
      filled: state !== 'vacant',
      workspaceName,
      ...(parentId === undefined ? {} : { parentId }),
      ...(person.paused ? { paused: true } : {}),
    },
    ...(title === undefined ? {} : { role: title }),
    ...(person.result === undefined ? {} : { result: person.result }),
    ...(state === 'dormant' ? { dormant: true } : {}),
    ...(lead
      ? {
          seat: visible
            ? { status: state === 'dormant' ? 'dormant' : 'live', sessionId, name }
            : { status: state === 'vacant' ? 'unassigned' : 'not-visible' },
        }
      : visible
        ? { sessionId }
        : {}),
  };
  const below = depth === 0 ? [] : [...rails, !last];
  return [
    row,
    ...person.reports.flatMap((report, index) =>
      personRows(hostId, report, depth + 1, below, index === person.reports.length - 1, id),
    ),
  ];
}

/** The explicit chart: people under whoever they report to, then the workspaces and assistants not on it. */
function explicitRows(graph: OrgChartGraph, tree: ReportingTree): OrgTreeHost[] {
  const home = graph.nodes.map(({ data }) => data).find((data) => data.kind === 'home');
  if (home === undefined) return [];
  const { hostId, hostName } = home;
  const lane = tree.unplaced.flatMap((entry): OrgTreeRow[] => {
    const data = graph.nodes.find(({ id }) => id === entry.nodeId)?.data;
    const card = !entry.placed && data?.kind === 'workspace' ? [workspaceRow(data, entry.nodeId, 0, [], true)] : [];
    return [
      ...card,
      ...entry.assistants.map(({ sessionId, name, dormant }, index): OrgTreeRow => ({
        id: orgMemberRowId(hostId, entry.workspaceId, sessionId),
        kind: 'member',
        hostId,
        depth: card.length,
        rails: [],
        last: index === entry.assistants.length - 1,
        name,
        workspaceId: entry.workspaceId,
        sessionId,
        ...(dormant ? { dormant: true } : {}),
      })),
    ];
  });
  return [
    {
      hostId,
      hostName,
      explicit: true,
      rows: tree.roots.flatMap((person, index) => personRows(hostId, person, 0, [], index === tree.roots.length - 1)),
      lane,
    },
  ];
}

/** A row and everyone above it on the explicit chart. */
export function orgRowPath(host: OrgTreeHost, id: string): ReadonlySet<string> {
  const byId = new Map(host.rows.map((row) => [row.id, row]));
  const path = new Set<string>();
  for (let row = byId.get(id); row !== undefined && !path.has(row.id); row = byId.get(row.person?.parentId ?? ''))
    path.add(row.id);
  return path;
}

/**
 * Walks every host tree depth first in the graph's deterministic sibling order. A host's explicit chart replaces
 * its workspace tree.
 */
export function orgTreeRows(
  graph: OrgChartGraph,
  tree?: ReportingTree,
  source?: { hostId: string; coordination?: WorkspaceCoordination },
): OrgTreeHost[] {
  const hosts = projectRows(graph, tree);
  if (!source?.coordination) return hosts;
  const progress = new Map<string, AssistantProgress>();
  for (const workspace of source.coordination.workspaces) {
    for (const position of workspace.positions ?? []) {
      if (position.holderSessionId && position.progress) progress.set(position.holderSessionId, position.progress);
    }
  }
  for (const host of hosts) {
    if (host.hostId !== source.hostId) continue;
    for (const row of [...host.rows, ...host.lane]) {
      const session = row.sessionId ?? seatSession(row.seat);
      const value = session && progress.get(session);
      if (value) row.progress = value;
    }
  }
  return hosts;
}

export function progressRequests(progress?: AssistantProgress) {
  return progress?.outstanding.actionRefs.filter((ref) => 'canResolve' in ref) ?? [];
}

function projectRows(graph: OrgChartGraph, tree?: ReportingTree): OrgTreeHost[] {
  if (tree !== undefined) return explicitRows(graph, tree);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const kids = new Map<string, OrgGraphEdge[]>();
  for (const edge of graph.edges) {
    if (!kids.has(edge.source)) kids.set(edge.source, []);
    kids.get(edge.source)!.push(edge);
  }
  for (const list of kids.values())
    list.sort((a, b) => (byId.get(a.target)?.position.x ?? 0) - (byId.get(b.target)?.position.x ?? 0));
  const walk = (edge: OrgGraphEdge, depth: number, rails: boolean[], last: boolean): OrgTreeRow[] => {
    const node = byId.get(edge.target);
    if (!node || node.data.kind !== 'workspace') return [];
    const children = kids.get(node.id) ?? [];
    const childRails = depth === 1 ? [!last] : [...rails, !last];
    const rows = [workspaceRow(node.data, node.id, depth, rails, last, edge)];
    rows.push(...memberRows(node.data, depth + 1, childRails, children.length > 0));
    children.forEach((child, index) => rows.push(...walk(child, depth + 1, childRails, index === children.length - 1)));
    return rows;
  };
  const hosts: OrgTreeHost[] = [];
  for (const node of graph.nodes) {
    if (node.data.kind !== 'home') continue;
    const home = node.data;
    const rows: OrgTreeRow[] = [
      {
        id: node.id,
        kind: 'home',
        hostId: home.hostId,
        depth: 0,
        rails: [],
        last: true,
        name: home.hostName,
        pendingReviewCount: home.pendingReviewCount,
        ...(home.seat === undefined ? {} : { seat: home.seat }),
        ...positionFields(home),
      },
    ];
    const children = kids.get(node.id) ?? [];
    children.forEach((child, index) => rows.push(...walk(child, 1, [], index === children.length - 1)));
    const lane: OrgTreeRow[] = [];
    for (const entry of graph.lanes)
      if (entry.hostId === home.hostId)
        for (const id of entry.nodeIds) {
          const laneNode = byId.get(id);
          if (!laneNode || laneNode.data.kind !== 'workspace') continue;
          lane.push(workspaceRow(laneNode.data, id, 0, [], true));
          lane.push(...memberRows(laneNode.data, 1, [], false));
        }
    hosts.push({ hostId: home.hostId, hostName: home.hostName, rows, lane });
  }
  return hosts;
}

export interface OrgPeer {
  id: string;
  name: string;
  kind: 'home' | 'coordinator' | 'assistant';
  dormant?: boolean;
}

export interface OrgInspectorTarget {
  progress?: AssistantProgress;
  result?: OrgPositionResult;
  role?: string;
  id: string;
  kind: 'home' | 'coordinator' | 'member';
  hostId: string;
  hostName: string;
  /** The assistant's name, or the workspace name when its seat is unassigned. */
  name: string;
  workspaceId?: string;
  workspaceName?: string;
  /** The session to open; absent for an unassigned seat. */
  sessionId?: string;
  dormant: boolean;
  unassigned: boolean;
  reportsTo?: OrgPeer;
  coordinates: OrgPeer[];
  workspaceAssistants: OrgPeer[];
  pendingReviewCount: number;
  /** The workspace whose boundary governs a member assistant. */
  appliesFrom?: { id: string; name: string };
}

export const seatName = (seat: Seat): string | undefined => (seat && 'name' in seat ? seat.name : undefined);
export const seatSession = (seat: Seat): string | undefined =>
  seat && 'sessionId' in seat ? seat.sessionId : undefined;

function peerOf(row: OrgTreeRow): OrgPeer {
  if (row.kind === 'member')
    return { id: row.id, name: row.name, kind: 'assistant', ...(row.dormant ? { dormant: true } : {}) };
  return {
    id: row.id,
    name: seatName(row.seat) ?? row.name,
    kind: row.kind === 'home' ? 'home' : 'coordinator',
    ...(row.seat?.status === 'dormant' ? { dormant: true } : {}),
  };
}

/** Everything the Decision Control inspector shows for a selected row, including pivot peers. */
export function orgInspectorTarget(hosts: readonly OrgTreeHost[], id: string): OrgInspectorTarget | undefined {
  for (const host of hosts) {
    const all = [...host.rows, ...host.lane];
    const row = all.find((entry) => entry.id === id);
    if (!row) continue;
    if (row.kind === 'overflow' || row.kind === 'position') return undefined;
    const member = row.kind === 'member';
    const ws = member
      ? all.find((entry) => entry.kind === 'workspace' && entry.workspaceId === row.workspaceId)
      : row.kind === 'workspace'
        ? row
        : undefined;
    const parent = row.person
      ? all.find((entry) => entry.id === row.person!.parentId && entry.kind !== 'position')
      : member
        ? ws
        : row.edge
          ? all.find((entry) => entry.id === row.edge!.source)
          : undefined;
    const workspaceName = ws?.name ?? row.person?.workspaceName;
    const sessionId = member ? row.sessionId : seatSession(row.seat);
    return {
      id: row.id,
      ...(row.progress ? { progress: row.progress, role: row.role, result: row.result } : {}),
      kind: row.kind === 'home' ? 'home' : member ? 'member' : 'coordinator',
      hostId: host.hostId,
      hostName: host.hostName,
      name: member ? row.name : (seatName(row.seat) ?? row.name),
      ...(row.kind === 'home' || row.workspaceId === undefined ? {} : { workspaceId: row.workspaceId, workspaceName }),
      ...(sessionId === undefined ? {} : { sessionId }),
      dormant: member ? row.dormant === true : row.seat?.status === 'dormant',
      unassigned: !member && sessionId === undefined,
      ...(parent === undefined ? {} : { reportsTo: peerOf(parent) }),
      coordinates: row.person
        ? all.filter((entry) => entry.person?.parentId === row.id && entry.kind !== 'position').map(peerOf)
        : member
          ? []
          : all.filter((entry) => entry.kind === 'workspace' && entry.edge?.source === row.id).map(peerOf),
      workspaceAssistants:
        ws && !row.person
          ? all
              .filter((entry) => entry.kind === 'member' && entry.workspaceId === ws.workspaceId && entry.id !== row.id)
              .map(peerOf)
          : [],
      pendingReviewCount: member ? 0 : (row.pendingReviewCount ?? 0),
      ...(member && ws ? { appliesFrom: { id: ws.id, name: ws.name } } : {}),
    };
  }
  return undefined;
}

/** The row a route selection points at: a session (seat or member) first, then a workspace. */
export function orgSelectedRowId(
  hosts: readonly OrgTreeHost[],
  selection: { host?: string; workspace?: string; session?: string },
): string | undefined {
  for (const host of hosts) {
    if (selection.host !== undefined && selection.host !== host.hostId) continue;
    const all = [...host.rows, ...host.lane];
    if (selection.session !== undefined) {
      const hit = all.find((row) =>
        row.kind === 'member' ? row.sessionId === selection.session : seatSession(row.seat) === selection.session,
      );
      if (hit) return hit.id;
    }
    if (selection.workspace !== undefined) {
      const hit = all.find((row) => row.kind === 'workspace' && row.workspaceId === selection.workspace);
      if (hit) return hit.id;
    }
  }
  return undefined;
}
