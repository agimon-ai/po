import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';

import {
  decisionBoundaryPreview,
  projectOrgChart,
  type OrgChartHost,
  type OrgChartOptions,
  type OrgChartSelection,
} from './orgChartModel';

/**
 * A pure, DOM-free graph of each host's reporting topology. Node and edge shapes match the FlowGraph
 * node and edge types so the web canvas renders them directly and native screens reuse the same layout.
 */

export const ORG_HOME_WIDTH = 300;
export const ORG_HOME_HEIGHT = 116;
export const ORG_CARD_WIDTH = 288;
export const ORG_CARD_HEIGHT = 152;
export const ORG_SIBLING_GAP = 48;
export const ORG_LEVEL_GAP = 92;
export const ORG_HOST_GUTTER = 96;
export const ORG_MEMBER_CHIP_LIMIT = 3;
export const ORG_LANE_LABEL = 'Independent & Sandboxed';

type Seat = WorkspaceCoordination['homeSeat'];
type ReportingStatus = WorkspaceCoordination['workspaces'][number]['reporting']['status'];

/** Objective, proven number and health of a position. The host sends it to its owner only. */
export type OrgPositionResult = NonNullable<
  NonNullable<WorkspaceCoordination['workspaces'][number]['positions']>[number]['result']
>;

export interface OrgMemberChip {
  sessionId: string;
  name: string;
  /** Its org chart position. Absent when it has none. */
  role?: string;
  progress?: import('@agimon-ai/po-core/apiContracts').AssistantProgress;
  result?: OrgPositionResult;
  dormant?: boolean;
}

interface OrgPositionFacts {
  /** The position the coordinator seat fills. */
  seatRole?: string;
  progress?: import('@agimon-ai/po-core/apiContracts').AssistantProgress;
  result?: OrgPositionResult;
  /** Positions that report directly to the seat's position. */
  teamSize?: number;
  /** Titles nobody fills now. */
  vacancies?: string[];
}

export interface OrgHomeNodeData extends OrgPositionFacts {
  kind: 'home';
  hostId: string;
  hostName: string;
  workspaceId?: string;
  members: OrgMemberChip[];
  decisionBoundaryPreview?: string;
  seat?: Seat;
  pendingReviewCount: number;
}

export interface OrgWorkspaceNodeData extends OrgPositionFacts {
  kind: 'workspace';
  hostId: string;
  workspaceId: string;
  name: string;
  seat?: Seat;
  reportingStatus?: ReportingStatus;
  upstreamWorkspaceId?: string;
  available?: boolean;
  delegationNominee: boolean;
  decisionBoundaryPreview?: string;
  pendingReviewCount: number;
  members: OrgMemberChip[];
  /** Members beyond the chip limit, shown as a "+N more" chip. */
  memberOverflow: number;
  /** Placed in the side lane: sandboxed, unavailable, or its reporting chain loops. */
  lane?: 'sandboxed' | 'unavailable' | 'cycle';
}

export type OrgNodeData = OrgHomeNodeData | OrgWorkspaceNodeData;

export interface OrgGraphNode {
  id: string;
  position: { x: number; y: number };
  width: number;
  height: number;
  data: OrgNodeData;
}

export type OrgEdgeKind = 'approved' | 'implicit-home' | 'suspended' | 'review';

export interface OrgGraphEdge {
  id: string;
  source: string;
  target: string;
  tone: 'active' | 'idle' | 'pending';
  label: string;
  kind: OrgEdgeKind;
  ariaLabel: string;
}

export interface OrgGraphLane {
  hostId: string;
  label: string;
  position: { x: number; y: number };
  nodeIds: string[];
}

export interface OrgChartGraph {
  nodes: OrgGraphNode[];
  edges: OrgGraphEdge[];
  lanes: OrgGraphLane[];
}

export const orgHomeNodeId = (hostId: string): string => 'host:' + hostId + ':home';
export const orgWorkspaceNodeId = (hostId: string, workspaceId: string): string => 'ws:' + hostId + ':' + workspaceId;

const LEVEL_HEIGHT = ORG_CARD_HEIGHT + ORG_LEVEL_GAP;

const EDGE_STYLE: Record<OrgEdgeKind, { tone: OrgGraphEdge['tone']; label: string }> = {
  approved: { tone: 'idle', label: 'Approved' },
  'implicit-home': { tone: 'idle', label: 'Reports to Home' },
  suspended: { tone: 'pending', label: 'Paused' },
  review: { tone: 'active', label: 'Review needed' },
};

function byNameThenId(left: { name?: string; id: string }, right: { name?: string; id: string }): number {
  const a = left.name ?? left.id;
  const b = right.name ?? right.id;
  return a < b ? -1 : a > b ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

type ProjectedWorkspace = ReturnType<typeof projectOrgChart>['hosts'][number]['workspaces'][number];

function positionFacts(workspace: ProjectedWorkspace | undefined): OrgPositionFacts {
  const seat = workspace?.seat;
  const held =
    seat !== undefined && 'sessionId' in seat
      ? workspace?.positions.find((position) => position.holderSessionId === seat.sessionId)
      : undefined;
  const vacancies = (workspace?.positions ?? []).filter(({ filled }) => !filled).map(({ title }) => title);
  return {
    ...(held === undefined ? {} : { seatRole: held.title }),
    ...(held?.progress ? { progress: held.progress } : {}),
    ...(held?.result === undefined ? {} : { result: held.result }),
    ...(held === undefined || held.team === 0 ? {} : { teamSize: held.team }),
    ...(vacancies.length === 0 ? {} : { vacancies }),
  };
}

function memberChips(workspace: ProjectedWorkspace): OrgMemberChip[] {
  const held = new Map(workspace.positions.map((position) => [position.holderSessionId, position]));
  const seatSessionId = workspace.seat && 'sessionId' in workspace.seat ? workspace.seat.sessionId : undefined;
  return workspace.sessions
    .filter((session) => session.id !== seatSessionId)
    .sort(byNameThenId)
    .map((session) => {
      const position = held.get(session.id);
      return {
        sessionId: session.id,
        name: session.name,
        ...(position === undefined ? {} : { role: position.title }),
        ...(position?.progress ? { progress: position.progress } : {}),
        ...(position?.result === undefined ? {} : { result: position.result }),
        ...(session.dormant === true ? { dormant: true } : {}),
      };
    });
}

/** Lays out every visible host's reporting tree side by side, with an independent lane to the right of each tree. */
export function orgChartGraph(
  hosts: readonly OrgChartHost[],
  options: OrgChartOptions & { host?: string } = {},
): OrgChartGraph {
  const projection = projectOrgChart(hosts, options.host === undefined ? {} : { host: options.host }, options);
  const nodes: OrgGraphNode[] = [];
  const edges: OrgGraphEdge[] = [];
  const lanes: OrgGraphLane[] = [];
  let offsetX = 0;
  for (const host of projection.hosts) {
    const reviewCount = new Map<string, number>();
    for (const review of host.reviews)
      reviewCount.set(review.coordinatorWorkspaceId, (reviewCount.get(review.coordinatorWorkspaceId) ?? 0) + 1);
    const homeId = orgHomeNodeId(host.id);
    const home = host.workspaces.find((workspace) => workspace.kind === 'session');
    const homePreview = decisionBoundaryPreview(home?.decisionBoundary);
    const workspaces = host.workspaces.filter((workspace) => workspace.kind !== 'session').sort(byNameThenId);
    const ids = new Set(workspaces.map((workspace) => workspace.id));
    const data = new Map<string, OrgWorkspaceNodeData>();
    const children = new Map<string, string[]>([[homeId, []]]);
    const incoming = new Map<string, OrgEdgeKind>();
    for (const workspace of workspaces) {
      const nodeId = orgWorkspaceNodeId(host.id, workspace.id);
      const members = memberChips(workspace);
      const preview = decisionBoundaryPreview(workspace.decisionBoundary);
      const status = workspace.reportingStatus;
      const upstream = workspace.upstreamWorkspaceId;
      data.set(nodeId, {
        kind: 'workspace',
        hostId: host.id,
        workspaceId: workspace.id,
        name: workspace.name ?? workspace.id,
        ...(workspace.seat === undefined ? {} : { seat: workspace.seat }),
        ...positionFacts(workspace),
        ...(status === undefined ? {} : { reportingStatus: status }),
        ...(upstream === undefined ? {} : { upstreamWorkspaceId: upstream }),
        ...(workspace.available === undefined ? {} : { available: workspace.available }),
        delegationNominee: workspace.isDelegationAuthorityNominee,
        ...(preview === undefined ? {} : { decisionBoundaryPreview: preview }),
        pendingReviewCount: reviewCount.get(workspace.id) ?? 0,
        members: members.slice(0, ORG_MEMBER_CHIP_LIMIT),
        memberOverflow: Math.max(0, members.length - ORG_MEMBER_CHIP_LIMIT),
      });
      const parent =
        status === 'implicit-home'
          ? homeId
          : (status === 'approved' || status === 'suspended') && upstream !== undefined && ids.has(upstream)
            ? orgWorkspaceNodeId(host.id, upstream)
            : undefined;
      if (parent === undefined) continue;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(nodeId);
      incoming.set(
        nodeId,
        (reviewCount.get(workspace.id) ?? 0) > 0
          ? 'review'
          : status === 'suspended'
            ? 'suspended'
            : status === 'approved'
              ? 'approved'
              : 'implicit-home',
      );
    }

    // Tidy tree from Home. A visited set breaks loops; anything unreached joins the lane.
    const visited = new Set<string>([homeId]);
    const tree = new Map<string, string[]>();
    const walk = (id: string) => {
      const kept: string[] = [];
      for (const child of children.get(id) ?? []) {
        if (visited.has(child)) continue;
        visited.add(child);
        kept.push(child);
      }
      tree.set(id, kept);
      for (const child of kept) walk(child);
    };
    walk(homeId);
    const widthOf = new Map<string, number>();
    const measure = (id: string): number => {
      const own = id === homeId ? ORG_HOME_WIDTH : ORG_CARD_WIDTH;
      const kids = tree.get(id) ?? [];
      const sum = kids.reduce((total, child) => total + measure(child), 0);
      const width = Math.max(own, sum + ORG_SIBLING_GAP * Math.max(0, kids.length - 1));
      widthOf.set(id, width);
      return width;
    };
    const treeWidth = measure(homeId);
    const place = (id: string, left: number, depth: number) => {
      const width = widthOf.get(id)!;
      const own = id === homeId ? ORG_HOME_WIDTH : ORG_CARD_WIDTH;
      const kids = tree.get(id) ?? [];
      const kidsWidth =
        kids.reduce((total, child) => total + widthOf.get(child)!, 0) + ORG_SIBLING_GAP * Math.max(0, kids.length - 1);
      let cursor = left + (width - kidsWidth) / 2;
      const position = { x: left + (width - own) / 2, y: depth * LEVEL_HEIGHT };
      nodes.push(
        id === homeId
          ? {
              id,
              position,
              width: ORG_HOME_WIDTH,
              height: ORG_HOME_HEIGHT,
              data: {
                kind: 'home',
                hostId: host.id,
                hostName: host.name,
                ...(home === undefined ? {} : { workspaceId: home.id }),
                ...(homePreview === undefined ? {} : { decisionBoundaryPreview: homePreview }),
                members: home === undefined ? [] : memberChips(home),
                ...(host.homeSeat === undefined ? {} : { seat: host.homeSeat }),
                ...positionFacts(home),
                pendingReviewCount: host.reviews.length,
              },
            }
          : {
              id,
              position,
              width: ORG_CARD_WIDTH,
              height: ORG_CARD_HEIGHT,
              data: data.get(id)!,
            },
      );
      for (const child of kids) {
        const kind = incoming.get(child)!;
        const style = EDGE_STYLE[kind];
        edges.push({
          id: 'edge:' + id + '->' + child,
          source: id,
          target: child,
          tone: style.tone,
          label: style.label,
          kind,
          ariaLabel:
            style.label + ': ' + data.get(child)!.name + ' reports to ' + (id === homeId ? 'Home' : data.get(id)!.name),
        });
        place(child, cursor, depth + 1);
        cursor += widthOf.get(child)! + ORG_SIBLING_GAP;
      }
    };
    place(homeId, offsetX, 0);

    const laneIds = [...data.keys()].filter((id) => !visited.has(id));
    let hostWidth = treeWidth;
    if (laneIds.length > 0) {
      const laneX = offsetX + treeWidth + ORG_HOST_GUTTER;
      laneIds.forEach((id, index) => {
        const entry = data.get(id)!;
        entry.lane =
          entry.reportingStatus === 'sandboxed'
            ? 'sandboxed'
            : entry.reportingStatus === 'unavailable' || entry.reportingStatus === undefined
              ? 'unavailable'
              : 'cycle';
        nodes.push({
          id,
          position: { x: laneX, y: LEVEL_HEIGHT * (index + 1) },
          width: ORG_CARD_WIDTH,
          height: ORG_CARD_HEIGHT,
          data: entry,
        });
      });
      lanes.push({
        hostId: host.id,
        label: ORG_LANE_LABEL,
        position: { x: laneX, y: 0 },
        nodeIds: laneIds,
      });
      hostWidth += ORG_HOST_GUTTER + ORG_CARD_WIDTH;
    }
    offsetX += hostWidth + ORG_HOST_GUTTER;
  }
  return { nodes, edges, lanes };
}

/** The node's reporting path up to Home: every ancestor node and the edges between them, including the node itself. */
export function ancestorChain(
  graph: Pick<OrgChartGraph, 'edges'>,
  nodeId: string,
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const parentEdge = new Map(graph.edges.map((edge) => [edge.target, edge]));
  const nodeIds = new Set<string>([nodeId]);
  const edgeIds = new Set<string>();
  let current = parentEdge.get(nodeId);
  while (current !== undefined && !edgeIds.has(current.id)) {
    edgeIds.add(current.id);
    nodeIds.add(current.source);
    current = parentEdge.get(current.source);
  }
  return { nodeIds, edgeIds };
}
interface GraphSelection {
  nodeId: string;
  sessionId?: string;
}

/** Resolve Home by host and authorized workspace, including older session-only links. */
export function urlSelection(graph: OrgChartGraph, search: OrgChartSelection): GraphSelection | undefined {
  if (search.host === undefined) return undefined;
  const node = graph.nodes.find(
    ({ data }) =>
      data.hostId === search.host &&
      (search.workspace === undefined
        ? data.kind === 'home' && search.session !== undefined
        : data.workspaceId === search.workspace),
  );
  if (!node) return undefined;
  const { seat, members, kind } = node.data;
  const coordinator = seat && 'sessionId' in seat ? seat.sessionId : undefined;
  if (kind === 'home') {
    const sessionId = search.session ?? coordinator;
    if (sessionId === undefined) return { nodeId: node.id };
    if (sessionId !== coordinator && !members.some((member) => member.sessionId === sessionId)) return undefined;
    return { nodeId: node.id, sessionId };
  }
  return search.session === undefined || search.session === coordinator
    ? { nodeId: node.id }
    : { nodeId: node.id, sessionId: search.session };
}

export function selectionSearch(graph: OrgChartGraph, selection: GraphSelection): OrgChartSelection {
  const data = graph.nodes.find((node) => node.id === selection.nodeId)?.data;
  if (!data) return {};
  const session =
    selection.sessionId ??
    (data.kind === 'home' && data.seat && 'sessionId' in data.seat ? data.seat.sessionId : undefined);
  return {
    host: data.hostId,
    ...(data.workspaceId === undefined ? {} : { workspace: data.workspaceId }),
    ...(session === undefined ? {} : { session }),
  };
}
