import type { useT } from '@agimon-ai/po-core/web';

import type { OrgChartGraph, OrgWorkspaceNodeData } from '../../lib/orgChartGraph';
import type { OrgChartHost } from '../../lib/orgChartModel';
import {
  personSelection,
  reportingPath,
  selectsPerson,
  type ReportingPerson,
  type ReportingTree,
} from '../../lib/reportingTree';
import type { AssistantDecisionInspectorProps, InspectorPeer } from './AssistantDecisionInspector';
import type { OrgCanvasSelection } from './OrgChartCanvas';

type T = ReturnType<typeof useT>;

/** Peer chip ids carry the seat: a card id, or `<card id>#<session id>` for a member assistant. */
export function peerId(selection: OrgCanvasSelection): string {
  return selection.sessionId === undefined ? selection.nodeId : selection.nodeId + '#' + selection.sessionId;
}

export function parsePeerId(id: string): OrgCanvasSelection {
  const at = id.indexOf('#');
  return at < 0 ? { nodeId: id } : { nodeId: id.slice(0, at), sessionId: id.slice(at + 1) };
}

export type InspectorModel = Pick<
  AssistantDecisionInspectorProps,
  'subject' | 'related' | 'pendingReview' | 'boundary' | 'delegation' | 'readOnlyReason'
> & {
  hostId: string;
  workspaceId?: string;
  sessionId?: string;
  /** Live coordinator seat with a token: the boundary can be saved or cleared. */
  boundaryToken?: string;
  /** Board point to pan to when pivoting here. */
  center: { x: number; y: number };
};

function seatName(seat: OrgWorkspaceNodeData['seat']): string | undefined {
  return seat && 'name' in seat ? seat.name : undefined;
}

/** What the Decision Control Inspector shows for one selected seat, derived from the graph and host topology. */
export function inspectorModel(
  graph: OrgChartGraph,
  hosts: readonly OrgChartHost[],
  selection: OrgCanvasSelection,
  t: T,
  imageFor?: (id: string) => string | undefined,
  /** The host's explicit chart. When set, it decides who this person reports to and who reports to them. */
  tree?: ReportingTree,
): InspectorModel | undefined {
  const node = graph.nodes.find((candidate) => candidate.id === selection.nodeId);
  if (node === undefined) return undefined;
  const host = hosts.find((candidate) => candidate.id === node.data.hostId);
  if (host === undefined) return undefined;
  const byId = new Map(graph.nodes.map((candidate) => [candidate.id, candidate]));
  const portrait = (id?: string) => {
    const image = id === undefined ? undefined : imageFor?.(id);
    return image ? { image } : {};
  };
  const cardPeer = (id: string): InspectorPeer | undefined => {
    const peer = byId.get(id);
    if (peer === undefined) return undefined;
    const name =
      peer.data.kind === 'home'
        ? (seatName(peer.data.seat) ?? t('webDashboard.orgChart.canvas.homeShort', 'Home'))
        : (seatName(peer.data.seat) ?? peer.data.name);
    const seat = peer.data.seat;
    return { id, name, coordinator: true, ...portrait(seat && 'sessionId' in seat ? seat.sessionId : undefined) };
  };
  const parent = graph.edges.find((edge) => edge.target === node.id)?.source;
  const children = graph.edges
    .filter((edge) => edge.source === node.id)
    .map((edge) => cardPeer(edge.target))
    .filter((peer): peer is InspectorPeer => peer !== undefined);
  const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
  const readOnlyReason =
    host.coverage === 'stale'
      ? t(
          'webDashboard.orgChart.inspector.stale',
          'Showing the last confirmed topology from {host}. Controls are read-only until it reconnects.',
          { host: host.name },
        )
      : host.coverage === 'offline'
        ? t('webDashboard.orgChart.inspector.offline', '{host} is offline. Controls are read-only.', {
            host: host.name,
          })
        : undefined;
  const base = { hostId: host.id, center, ...(readOnlyReason === undefined ? {} : { readOnlyReason }) };

  const data = node.data;
  const workspaceName = data.kind === 'home' ? t('webDashboard.orgChart.canvas.homeShort', 'Home') : data.name;
  const path = tree === undefined ? [] : reportingPath(tree.roots, selectsPerson(selection));
  const person = path.at(-1);
  const supervisor = path.at(-2);
  const personPeer = (entry: ReportingPerson): InspectorPeer | undefined => {
    const target = personSelection(entry);
    const name = entry.name ?? entry.title;
    return target === undefined || name === undefined
      ? undefined
      : { id: peerId(target), name, coordinator: entry.lead, ...portrait(entry.sessionId) };
  };
  const lines =
    person === undefined
      ? undefined
      : {
          reportsTo: supervisor === undefined ? undefined : personPeer(supervisor),
          coordinates: person.reports.map(personPeer).filter((peer): peer is InspectorPeer => peer !== undefined),
        };
  const position = person?.title === undefined ? {} : { position: person.title };
  const seat = data.seat && 'sessionId' in data.seat ? data.seat.sessionId : undefined;
  const seatId = person?.lead ? person.sessionId : seat;
  const row = host.coordination?.workspaces.find((candidate) => candidate.id === data.workspaceId);
  const facts = (id?: string) => {
    const held = id && row?.positions?.find((entry) => entry.holderSessionId === id);
    return held ? { progress: held.progress, result: held.result } : {};
  };
  const coordinatorName = person?.lead ? (person.name ?? person.title) : seatName(data.seat);
  const memberPeers = data.members.map((member) => ({
    id: peerId({ nodeId: node.id, sessionId: member.sessionId }),
    name: member.name,
    ...portrait(member.sessionId),
  }));
  const review = host.coordination?.reviews.find((candidate) => candidate.coordinatorWorkspaceId === data.workspaceId);
  const pendingReview =
    host.coverage === 'live' && review !== undefined
      ? t('webDashboard.orgChart.inspector.reviewSummary', 'Repository coordination change in {root}', {
          root: review.root,
        })
      : undefined;
  if (selection.sessionId !== undefined && selection.sessionId !== seatId) {
    // The card keeps only a few members, so the rest come from the host's own sessions.
    const listed = host.sessions.find(
      (session) =>
        session.id === selection.sessionId && session.workspaceId === data.workspaceId && session.assistant === true,
    );
    const member =
      data.members.find((candidate) => candidate.sessionId === selection.sessionId) ??
      (listed === undefined ? undefined : { sessionId: listed.id, name: listed.name, dormant: listed.dormant });
    if (member === undefined) return undefined;
    const reportsTo = lines === undefined ? cardPeer(node.id) : lines.reportsTo;
    return {
      ...base,
      ...(data.workspaceId === undefined ? {} : { workspaceId: data.workspaceId }),
      sessionId: member.sessionId,
      subject: {
        kind: 'member',
        name: member.name,
        ...position,
        ...portrait(member.sessionId),
        ...facts(member.sessionId),
        hostName: host.name,
        workspaceName,
        state: member.dormant === true ? 'dormant' : 'live',
      },
      related: {
        ...(reportsTo === undefined ? {} : { reportsTo }),
        coordinates: lines?.coordinates ?? [],
        workspaceAssistants: lines === undefined ? memberPeers.filter((peer) => peer.id !== peerId(selection)) : [],
      },
      boundary: {
        editable: false,
        appliesFrom: workspaceName,
        ...(row?.decisionBoundary ? { text: row.decisionBoundary } : {}),
      },
    };
  }
  const reportsTo = lines === undefined ? (parent === undefined ? undefined : cardPeer(parent)) : lines.reportsTo;
  const delegation = row?.delegationAuthority;
  const nominee =
    delegation === undefined || delegation.status === 'none' || delegation.workspaceId === null
      ? undefined
      : (host.coordination?.workspaces.find((candidate) => candidate.id === delegation.workspaceId)?.name ??
        delegation.workspaceId);
  const token = host.coverage === 'live' ? row?.decisionBoundaryToken : undefined;
  return {
    ...base,
    ...(data.workspaceId === undefined ? {} : { workspaceId: data.workspaceId }),
    ...(seatId === undefined ? {} : { sessionId: seatId }),
    ...(token === undefined ? {} : { boundaryToken: token }),
    subject: {
      kind: data.kind === 'home' ? 'home' : 'coordinator',
      ...portrait(seatId),
      ...facts(seatId),
      ...position,
      name:
        coordinatorName ??
        (data.kind === 'home' ? t('webDashboard.orgChart.canvas.unassigned', 'Unassigned') : workspaceName),
      hostName: host.name,
      workspaceName,
      state:
        person === undefined
          ? data.seat?.status === 'live' || data.seat?.status === 'dormant'
            ? data.seat.status
            : 'unassigned'
          : person.state === 'live' || person.state === 'dormant'
            ? person.state
            : 'unassigned',
    },
    related: {
      ...(reportsTo === undefined ? {} : { reportsTo }),
      coordinates: lines?.coordinates ?? children,
      workspaceAssistants: lines === undefined ? memberPeers : [],
    },
    ...(pendingReview === undefined ? {} : { pendingReview }),
    boundary: {
      editable: token !== undefined,
      ...(row?.decisionBoundary ? { text: row.decisionBoundary } : {}),
      ...(row?.decisionBoundaryAuthor ? { author: row.decisionBoundaryAuthor.kind } : {}),
    },
    ...(nominee === undefined || delegation === undefined
      ? {}
      : {
          delegation: {
            nominee: t('webDashboard.orgChart.inspector.nominee', 'Delegated to {workspace}', { workspace: nominee }),
            ...(delegation.status === 'unavailable'
              ? {
                  notice: t(
                    'webDashboard.orgChart.inspector.delegationUnavailable',
                    'The delegated workspace is unavailable.',
                  ),
                }
              : delegation.status === 'suspended'
                ? {
                    notice: t(
                      'webDashboard.orgChart.inspector.delegationSuspended',
                      'Delegation is suspended until reporting resumes.',
                    ),
                  }
                : {}),
          },
        }),
  };
}
