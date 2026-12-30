import { useT } from '@agimon-ai/po-core/web';
import { AgentAvatar, Badge, Button, FlowGraph, Panel, type FlowGraphNode } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import {
  ancestorChain,
  ORG_CARD_WIDTH,
  type OrgChartGraph,
  type OrgGraphNode,
  type OrgHomeNodeData,
  type OrgPositionResult,
  type OrgWorkspaceNodeData,
} from '../../lib/orgChartGraph';
import { useMediaQuery } from '../../lib/useMediaQuery';

/** Which seat is selected: a Home or workspace card, or one member assistant chip inside a workspace card. */
export interface OrgCanvasSelection {
  nodeId: string;
  sessionId?: string;
}

interface LaneNodeData {
  kind: 'lane';
  label: string;
}

interface HomeMemberData {
  kind: 'home-member';
  parent: string;
  member: OrgHomeNodeData['members'][number];
}

type CanvasNodeData = HomeMemberData | OrgHomeNodeData | OrgWorkspaceNodeData | LaneNodeData;

export interface OrgChartCanvasProps {
  graph: OrgChartGraph;
  sessionIds?: readonly string[];
  imageFor?: (sessionId: string) => string | undefined;
  selection?: OrgCanvasSelection;
  /** A card or chip click; `null` when the empty canvas is clicked. */
  onSelect: (selection: OrgCanvasSelection | null) => void;
  /** Last confirmed topology from a stale or offline host: drawn dimmed and still selectable. */
  dimmed?: boolean;
  height?: number;
  centerOn?: { x: number; y: number };
}

const LANE_LABEL_HEIGHT = 40;
/** Below 768px fitting the whole tree shrinks cards past reading, so the canvas opens here instead; Fit still works. */
const NARROW_OPEN_ZOOM = 0.6;
/** Lets the graph's own first fit land before the narrow opening view replaces it. */
const NARROW_OPEN_DELAY_MS = 100;
const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green';

function seatName(seat: OrgHomeNodeData['seat']): string | undefined {
  return seat && 'name' in seat ? seat.name : undefined;
}

function teamText(data: { teamSize?: number }, t: ReturnType<typeof useT>): string | undefined {
  return data.teamSize === undefined
    ? undefined
    : t('webDashboard.orgChart.canvas.team', 'team of {count}', { count: data.teamSize });
}

export function resultText(result: OrgPositionResult | undefined, t: ReturnType<typeof useT>): string | undefined {
  if (!result) return undefined;
  const { health, objective, more } = result;
  const healths = {
    blocked: t('webDashboard.orgChart.canvas.healthBlocked', 'Blocked'),
    falling: t('webDashboard.orgChart.canvas.healthFalling', 'Falling'),
    unknown: t('webDashboard.orgChart.canvas.healthUnknown', 'Needs a number'),
    steady: t('webDashboard.orgChart.canvas.healthSteady', 'On track'),
  };
  if (!objective) return healths[health];
  const { measure, unit, target, value } = objective;
  return [
    healths[health],
    value === undefined
      ? t('webDashboard.orgChart.canvas.numberUnknown', '{measure}: no proven number, target {target} {unit}', {
          measure,
          target,
          unit,
        })
      : t('webDashboard.orgChart.canvas.number', '{measure}: {value} of {target} {unit}', {
          measure,
          value,
          target,
          unit,
        }),
    more === undefined ? undefined : t('webDashboard.orgChart.canvas.moreObjectives', '+{count} more', { count: more }),
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The Assistant Hierarchy Canvas: a read-only FlowGraph of each host's reporting tree. Every Home seat,
 * workspace coordinator card and member assistant chip is a real button, so Tab, Enter and Space select it.
 * Selecting one highlights its reporting path up to Home.
 */
export function OrgChartCanvas({
  graph,
  sessionIds = [],
  imageFor,
  selection,
  onSelect,
  dimmed = false,
  height = 560,
  centerOn,
}: OrgChartCanvasProps) {
  const t = useT();
  const smallTree =
    graph.nodes.length === 1 && graph.nodes[0]?.data.kind === 'home' && graph.nodes[0].data.members.length <= 1;
  const narrow = useMediaQuery('(max-width: 767px)') && !smallTree;
  const [narrowOpen, setNarrowOpen] = useState<{ x: number; y: number; zoom: number }>();
  const focusNode =
    graph.nodes.find((candidate) => candidate.id === selection?.nodeId) ??
    graph.nodes.find((candidate) => candidate.data.kind === 'home');
  const focusX = focusNode === undefined ? undefined : focusNode.position.x + focusNode.width / 2;
  const focusY = focusNode === undefined ? undefined : focusNode.position.y + focusNode.height / 2;
  // Once per narrow opening: centre the selected seat, or Home, at a readable zoom.
  useEffect(() => {
    if (!narrow || focusX === undefined || focusY === undefined) return;
    const timer = setTimeout(
      () => setNarrowOpen({ x: focusX, y: focusY, zoom: NARROW_OPEN_ZOOM }),
      NARROW_OPEN_DELAY_MS,
    );
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- later selections pan through centerOn instead
  }, [narrow]);
  const chain = selection === undefined ? undefined : ancestorChain(graph, selection.nodeId);
  const laneNodes: FlowGraphNode<CanvasNodeData>[] = graph.lanes.map((lane) => ({
    id: 'lane:' + lane.hostId,
    position: lane.position,
    width: ORG_CARD_WIDTH,
    height: LANE_LABEL_HEIGHT,
    data: { kind: 'lane', label: t('webDashboard.orgChart.canvas.laneLabel', 'Independent & Sandboxed') },
  }));
  const members: FlowGraphNode<HomeMemberData>[] = [];
  const left = Math.min(...graph.nodes.map((node) => node.position.x));
  const nodes: FlowGraphNode<CanvasNodeData>[] = graph.nodes.map((node) => {
    if (node.data.kind !== 'home') return node;
    const parent = node.id;
    const count = node.data.members.length;
    node.data.members.forEach((member, index) => {
      const x =
        graph.nodes.length === 1 ? node.position.x + (index - (count - 1) / 2) * 316 : left - (count - index) * 316;
      members.push({
        id: JSON.stringify([parent, member.sessionId]),
        width: 272,
        height: 72,
        position: { x, y: node.position.y + 120 },
        data: { kind: 'home-member', parent, member },
      });
    });
    return { ...node, width: 272, height: 72 };
  });
  nodes.push(...members, ...laneNodes);
  const active =
    selection === undefined
      ? undefined
      : members.find(({ data }) => data.parent === selection.nodeId && data.member.sessionId === selection.sessionId);
  const selectedId =
    active?.id ??
    selection?.nodeId ??
    nodes.find(
      ({ data }) =>
        data.kind === 'home' && data.seat && 'sessionId' in data.seat && sessionIds.includes(data.seat.sessionId),
    )?.id ??
    members.find(({ data }) => sessionIds.includes(data.member.sessionId))?.id;
  const edges = graph.edges.map((edge) => ({
    ...edge,
    label:
      edge.kind === 'approved'
        ? t('webDashboard.orgChart.canvas.edgeApproved', 'Approved')
        : edge.kind === 'implicit-home'
          ? t('webDashboard.orgChart.canvas.edgeHome', 'Reports to Home')
          : edge.kind === 'suspended'
            ? t('webDashboard.orgChart.canvas.edgePaused', 'Paused')
            : t('webDashboard.orgChart.canvas.edgeReview', 'Review needed'),
  }));

  const cardClass = (node: OrgGraphNode) => {
    const selected = selection?.nodeId === node.id && selection.sessionId === undefined;
    const onPath = chain?.nodeIds.has(node.id) === true;
    return `flex h-full w-full flex-col gap-1.5 overflow-hidden rounded-lg border bg-po-panel p-3 text-left text-po-text transition-colors motion-reduce:transition-none ${focusRing} ${
      selected
        ? 'border-2 border-po-selected bg-po-tint-green'
        : onPath
          ? 'border-po-edge-green'
          : 'border-po-border hover:border-po-edge-green'
    } ${dimmed ? 'opacity-70' : ''}`;
  };

  const renderNode = (node: FlowGraphNode<CanvasNodeData>) => {
    const data = node.data;
    if (data.kind === 'lane')
      return (
        <p className="flex h-full items-end border-b border-dashed border-po-border pb-1 text-sm font-semibold text-po-dim">
          {data.label}
        </p>
      );
    const graphNode = node as OrgGraphNode;
    if (data.kind === 'home' || data.kind === 'home-member') {
      const coordinator = data.kind === 'home';
      const sessionId = coordinator
        ? data.seat && 'sessionId' in data.seat
          ? data.seat.sessionId
          : undefined
        : data.member.sessionId;
      const name = coordinator ? seatName(data.seat) : data.member.name;
      const dormant = coordinator ? data.seat?.status === 'dormant' : data.member.dormant;
      return (
        <Button
          variant="ghost"
          size="card"
          type="button"
          aria-pressed={selectedId === node.id}
          className={`flex h-full w-full flex-row items-center gap-3 font-normal rounded-lg border border-po-border bg-po-panel p-3 text-left focus-visible:ring-2 focus-visible:ring-po-green aria-pressed:border-po-selected aria-pressed:bg-po-tint-green ${dimmed ? 'opacity-70' : ''}`}
          onClick={(event) => {
            event.stopPropagation();
            onSelect({ nodeId: coordinator ? node.id : data.parent, sessionId });
          }}
        >
          {name ? (
            <AgentAvatar
              name={name}
              image={sessionId ? imageFor?.(sessionId) : undefined}
              assistant
              coordinator={coordinator}
              dormant={dormant}
              size="lg"
            />
          ) : null}
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-semibold text-po-hi">
              {name ?? t('webDashboard.orgChart.canvas.unassigned', 'Unassigned')}
            </span>
            <span className="truncate text-xs text-po-dim">
              {coordinator
                ? [
                    data.seatRole ?? t('webDashboard.orgChart.canvas.homeRole', 'Home coordinator'),
                    teamText(data, t),
                    resultText(data.result, t),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : data.member.role !== undefined
                  ? [
                      data.member.role,
                      dormant ? t('webDashboard.orgChart.canvas.dormant', 'Dormant') : undefined,
                      resultText(data.member.result, t),
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : dormant
                    ? t('webDashboard.orgChart.canvas.dormantAssistant', 'Assistant · Dormant')
                    : t('webDashboard.orgChart.canvas.assistant', 'Assistant')}
            </span>
          </span>
          {coordinator && data.pendingReviewCount > 0 ? (
            <Badge tone="magenta" size="xs">
              {t('webDashboard.orgChart.canvas.reviews', '{count} to review', { count: data.pendingReviewCount })}
            </Badge>
          ) : null}
        </Button>
      );
    }
    const name = seatName(data.seat);
    const status = data.seat?.status;
    return (
      <div className={cardClass(graphNode)}>
        <Button
          type="button"
          variant="ghost"
          size="card"
          aria-pressed={selection?.nodeId === node.id && selection.sessionId === undefined}
          className={`-m-1 flex min-w-0 flex-col gap-1 rounded p-1 text-left ${focusRing}`}
          onClick={(event) => {
            event.stopPropagation();
            onSelect({ nodeId: node.id });
          }}
        >
          <span className="flex min-w-0 items-center gap-2">
            {name ? (
              <AgentAvatar
                name={name}
                image={data.seat && 'sessionId' in data.seat ? imageFor?.(data.seat.sessionId) : undefined}
                coordinator
                size="md"
                dormant={status === 'dormant'}
              />
            ) : null}
            <span className="grid min-w-0 flex-1">
              <span className="truncate font-semibold text-po-hi">{data.name}</span>
              <span className="truncate text-sm text-po-dim">
                {name
                  ? [
                      name,
                      data.seatRole,
                      teamText(data, t),
                      status === 'dormant'
                        ? t('webDashboard.orgChart.canvas.dormant', 'Dormant')
                        : t('webDashboard.orgChart.canvas.live', 'Live'),
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : t('webDashboard.orgChart.canvas.unassigned', 'Unassigned')}
              </span>
            </span>
            {data.pendingReviewCount > 0 ? (
              <Badge tone="magenta" size="xs" className="shrink-0">
                {t('webDashboard.orgChart.canvas.reviewShort', 'Review')}
              </Badge>
            ) : null}
          </span>
          {/* The number joins the line that was there, so the card keeps its size. */}
          <span className="truncate text-sm text-po-dim" title={resultText(data.result, t)}>
            {data.result === undefined ? null : resultText(data.result, t) + ' · '}
            {data.lane === 'sandboxed'
              ? t('webDashboard.orgChart.canvas.sandboxed', 'Sandboxed')
              : data.lane === 'unavailable'
                ? t('webDashboard.orgChart.canvas.unavailable', 'Upstream unavailable')
                : data.lane === 'cycle'
                  ? t('webDashboard.orgChart.canvas.cycle', 'Reporting loop, shown apart')
                  : (data.decisionBoundaryPreview ??
                    t('webDashboard.orgChart.canvas.noBoundary', 'No decision boundary set'))}
          </span>
        </Button>
        {data.members.length > 0 || data.memberOverflow > 0 || data.vacancies !== undefined ? (
          <span className="mt-auto flex min-w-0 flex-wrap gap-1">
            {data.members.map((member) => {
              const selected = selection?.nodeId === node.id && selection.sessionId === member.sessionId;
              return (
                <Button
                  key={member.sessionId}
                  variant="ghost"
                  size="xs"
                  type="button"
                  aria-pressed={selected}
                  aria-label={
                    member.role === undefined
                      ? t('webDashboard.orgChart.canvas.memberChip', '{name}, assistant', { name: member.name })
                      : [member.name, member.role, resultText(member.result, t)].filter(Boolean).join(', ')
                  }
                  title={[member.role, resultText(member.result, t)].filter(Boolean).join(' · ') || undefined}
                  className={`inline-flex max-w-32 items-center gap-1 rounded-full border px-2 py-0.5 text-sm ${focusRing} ${
                    selected
                      ? 'border-po-selected bg-po-tint-green text-po-hi'
                      : 'border-po-border text-po-dim hover:border-po-edge-green hover:text-po-hi'
                  }`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelect({ nodeId: node.id, sessionId: member.sessionId });
                  }}
                >
                  <AgentAvatar
                    name={member.name}
                    image={imageFor?.(member.sessionId)}
                    assistant
                    dormant={member.dormant}
                    size="sm"
                  />
                  <span className="truncate">{member.name}</span>
                </Button>
              );
            })}
            {data.vacancies?.slice(0, 1).map((title) => (
              <span
                key={title}
                data-testid="org-vacancy"
                title={data.vacancies?.join(', ')}
                className="max-w-40 truncate rounded-full border border-dashed border-po-border px-2 py-0.5 text-sm text-po-dim"
              >
                {data.vacancies!.length > 1
                  ? t('webDashboard.orgChart.canvas.vacantCount', '{count} vacant', { count: data.vacancies!.length })
                  : t('webDashboard.orgChart.canvas.vacant', '{title} · Vacant', { title })}
              </span>
            ))}
            {data.memberOverflow > 0 ? (
              <span className="rounded-full border border-po-border px-2 py-0.5 text-sm text-po-dim">
                {t('webDashboard.orgChart.canvas.more', '+{count} more', { count: data.memberOverflow })}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <Panel
      role="region"
      aria-label={t('webDashboard.orgChart.canvas.label', 'Assistant hierarchy canvas')}
      className="overflow-hidden"
    >
      <FlowGraph
        nodes={nodes}
        edges={[...edges, ...members.map(({ id, data }) => ({ id: 'reports:' + id, source: data.parent, target: id }))]}
        renderNode={renderNode}
        height={height}
        selectedId={selectedId}
        onSelectNode={(id) => {
          if (id === null) onSelect(null);
        }}
        {...(narrow ? { fitMinZoom: NARROW_OPEN_ZOOM } : {})}
        {...(centerOn === undefined ? (narrowOpen === undefined ? {} : { centerOn: narrowOpen }) : { centerOn })}
      />
    </Panel>
  );
}
