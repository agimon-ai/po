import { useT } from '@agimon-ai/po-core/web';
import {
  Background,
  ConnectionLineType,
  ConnectionMode,
  Controls,
  Handle,
  MarkerType,
  NodeResizer,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useConnection,
  useReactFlow,
  useViewport,
  ViewportPortal,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
} from '@xyflow/react';

import '@xyflow/react/dist/style.css';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { FitIcon, MinusIcon, PlusIcon } from '../icons/icons';
import { Button } from './Button';

/** A node already laid out by the caller; children set `parentId` and a position relative to it. */
export interface FlowGraphNode<TData> {
  id: string;
  parentId?: string;
  position: { x: number; y: number };
  width: number;
  height: number;
  data: TData;
}

/** `active` animates in yellow, `pending` is dashed, `idle` is a plain dim line. */
export type FlowGraphEdgeTone = 'active' | 'idle' | 'pending';

export interface FlowGraphEdge {
  id: string;
  source: string;
  target: string;
  tone?: FlowGraphEdgeTone;
  label?: string;
  /** Editable mode only: a straight line or a right-angled connector with soft corners (the default). */
  shape?: FlowGraphEdgeShape;
  /** Editable mode only: the sides the connector leaves and lands on. A missing side follows where the cards sit. */
  sourceHandle?: FlowGraphSide;
  targetHandle?: FlowGraphSide;
  /** What a screen reader says for the connector, such as its kind and the cards it joins. */
  ariaLabel?: string;
}

export type FlowGraphEdgeShape = 'straight' | 'elbow';

export type FlowGraphSide = 'top' | 'right' | 'bottom' | 'left';

/** What a click in place mode landed on: a card, a connector, or an empty spot in board coordinates. */
export type FlowGraphPlaceTarget =
  | { kind: 'node'; id: string }
  | { kind: 'edge'; id: string }
  | { kind: 'point'; x: number; y: number };

export interface FlowGraphOverlayView {
  /** Divide a mark's scale by this to keep it one size on screen at any zoom. */
  zoom: number;
  /** A node's live box in board coordinates; it follows a drag or resize still in flight. */
  box: (id: string) => { x: number; y: number; width: number; height: number } | undefined;
}

export interface FlowGraphNodeResize {
  id: string;
  size: { width: number; height: number };
  /** Relative to the node's parent, like `FlowGraphNode.position`; dragging a top or left corner moves it. */
  position: { x: number; y: number };
}

/**
 * Opt-in editing. The graph stays controlled: it reports intent and the caller
 * owns `nodes`, `edges` and, when given, `selectedIds`. Node and edge ids share
 * one selection list, so keep them distinct.
 */
export interface FlowGraphEditable {
  /** Called once a drag or arrow-key nudge settles, with positions relative to each node's parent. */
  onNodesMove: (ids: string[], positions: { x: number; y: number }[]) => void;
  /** `sides` names the dots the drag started and ended on. */
  onConnect: (source: string, target: string, sides: { source?: FlowGraphSide; target?: FlowGraphSide }) => void;
  onDeleteNodes: (ids: string[]) => void;
  /** Includes edges removed because a node they touch was deleted. */
  onDeleteEdges: (ids: string[]) => void;
  onSelect: (ids: string[]) => void;
  /** Called once a corner drag settles. Without it nodes cannot be resized. */
  onNodesResize?: (changes: FlowGraphNodeResize[]) => void;
  selectedIds?: string[];
  /**
   * While given, the graph is in place mode, as for dropping a comment: a click on a card, a connector or an
   * empty spot reports here instead of selecting, and nothing moves or connects.
   */
  onPlace?: (target: FlowGraphPlaceTarget) => void;
  /** Pans so this board point sits in the middle, each time a new object is passed. */
  centerOn?: { x: number; y: number };
  /** A click on a connector outside place mode, after it is selected. */
  onEdgeClick?: (id: string) => void;
  onEdgeDoubleClick?: (id: string) => void;
}

export interface FlowGraphProps<TData> {
  nodes: FlowGraphNode<TData>[];
  edges: FlowGraphEdge[];
  renderNode: (node: FlowGraphNode<TData>) => ReactNode;
  height?: number;
  /** Omit for the read-only graph. */
  editable?: FlowGraphEditable;
  /** Editable mode only: tools such as a vertical rail, pinned to the left edge of the canvas. */
  children?: ReactNode;
  /** Editable mode only: marks drawn in board coordinates above the cards, such as comment pins. */
  overlay?: (view: FlowGraphOverlayView) => ReactNode;
  /** Read-only mode only: the node drawn as selected. */
  selectedId?: string;
  /**
   * Read-only mode only: makes nodes selectable. A node click reports its id, a click on empty canvas
   * reports `null`. Nothing moves or connects either way.
   */
  onSelectNode?: (id: string | null) => void;
  /**
   * Read-only mode only: pans so this board point sits in the middle, each time a new object is passed.
   * `zoom` sets the zoom too; omitted, the current zoom stays.
   */
  centerOn?: { x: number; y: number; zoom?: number };
  /** Read-only mode only: lets the wheel zoom. Off by default so the page scrolls past the graph. */
  zoomOnScroll?: boolean;
  /** Read-only mode only: the first fit never zooms out past this, so small screens open readable. Fit still shows everything. */
  fitMinZoom?: number;
}

type RenderData = { node: FlowGraphNode<unknown>; render: (node: FlowGraphNode<unknown>) => ReactNode };

function FlowGraphNodeView({ data }: NodeProps<Node<RenderData>>) {
  return (
    // React Flow sets pointer-events: none on read-only nodes, which would swallow every button inside.
    <div className="h-full" style={{ pointerEvents: 'all' }}>
      <Handle isConnectable={false} type="target" position={Position.Top} className="opacity-0" />
      {data.render(data.node)}
      <Handle isConnectable={false} type="source" position={Position.Bottom} className="opacity-0" />
    </div>
  );
}

// `attached` lists the sides a connector already uses; their dots stay hidden so none covers an arrowhead.
type EditableRenderData = RenderData & { resizable: boolean; attached: string[] };

// The handle (the hit area and connector anchor) sits just inside its side, so a connector meets the card
// edge; its visible dot is a pseudo-element pushed back out to centre on the border, clear of the content.
const SIDES = [
  { id: 'top', position: Position.Top, transform: 'translate(-50%, 0)', dot: 'before:-translate-y-1/2' },
  { id: 'right', position: Position.Right, transform: 'translate(0, -50%)', dot: 'before:translate-x-1/2' },
  { id: 'bottom', position: Position.Bottom, transform: 'translate(-50%, 0)', dot: 'before:translate-y-1/2' },
  { id: 'left', position: Position.Left, transform: 'translate(0, -50%)', dot: 'before:-translate-x-1/2' },
] as const;

/**
 * A clean card at rest. Hover, keyboard focus, selection or a connection in
 * flight reveals a dot on each side; selection swaps the grey border for one
 * jade box with resize corners. The caller's `renderNode` paints the fill.
 */
function EditableFlowGraphNodeView({ data, selected }: NodeProps<Node<EditableRenderData>>) {
  const connecting = useConnection((connection) => connection.inProgress);
  const shown = selected || connecting;
  const handle = `size-3! border-0! bg-transparent! transition-opacity pointer-coarse:size-6! before:absolute before:inset-0 before:rounded-full before:border-2 before:border-po-selected before:bg-po-bg ${
    shown ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 in-focus-visible:opacity-100'
  }`;
  return (
    <div className="group relative h-full">
      {data.render(data.node)}
      <div
        aria-hidden
        className={`pointer-events-none absolute inset-0 rounded-md ${
          selected ? 'border-2 border-po-selected' : 'border border-po-border in-focus-visible:border-po-selected'
        }`}
      />
      {data.resizable ? (
        <NodeResizer
          isVisible={selected}
          minWidth={40}
          minHeight={24}
          lineStyle={{ borderColor: 'transparent' }}
          handleClassName="size-2.5! rounded-full! border-2! border-po-selected! bg-po-bg! pointer-coarse:size-5!"
        />
      ) : null}
      {SIDES.map((side) => (
        <Handle
          key={side.id}
          id={side.id}
          type="source"
          position={side.position}
          className={`${handle} ${side.dot} ${data.attached.includes(side.id) ? 'before:opacity-0' : ''}`}
          style={{ transform: side.transform }}
        />
      ))}
    </div>
  );
}
const NODE_TYPES = { po: FlowGraphNodeView };
const EDITABLE_NODE_TYPES = { po: EditableFlowGraphNodeView };

const THEME = {
  '--xy-background-color': 'var(--po-bg)',
  '--xy-controls-button-background-color': 'var(--po-panel)',
  '--xy-controls-button-background-color-hover': 'var(--po-deep)',
  '--xy-controls-button-color': 'var(--po-text)',
  '--xy-controls-button-color-hover': 'var(--po-hi)',
  '--xy-controls-button-border-color': 'var(--po-border)',
  '--xy-controls-box-shadow': 'none',
} as CSSProperties;

const EDITABLE_THEME = {
  '--xy-background-color': 'var(--po-bg)',
  '--xy-edge-stroke-selected': 'var(--po-selected)',
  '--xy-selection-background-color': 'var(--po-tint-green)',
  '--xy-selection-border': '1px solid var(--po-selected)',
  '--xy-resize-background-color': 'var(--po-selected)',
  '--xy-connectionline-stroke': 'var(--po-selected)',
} as CSSProperties;

type SelectChange = NodeChange<Node<RenderData>> | EdgeChange;

/**
 * A pannable node graph for laid-out flows such as workflow runs. Read-only
 * unless `editable` is given.
 */
export function FlowGraph<TData>(props: FlowGraphProps<TData>) {
  return props.editable ? (
    <ReactFlowProvider>
      <EditableFlowGraph {...props} editable={props.editable} />
    </ReactFlowProvider>
  ) : (
    <ReactFlowProvider>
      <ReadOnlyFlowGraph {...props} />
    </ReactFlowProvider>
  );
}

function ReadOnlyFlowGraph<TData>({
  nodes,
  edges,
  renderNode,
  height = 720,
  selectedId,
  onSelectNode,
  centerOn,
  zoomOnScroll = false,
  fitMinZoom,
}: FlowGraphProps<TData>) {
  const flow = useReactFlow();
  const reducedMotion =
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const selectable = onSelectNode !== undefined;

  // `flow` and `reducedMotion` hold steady, so only a new point pans.
  useEffect(() => {
    if (centerOn)
      void flow.setCenter(centerOn.x, centerOn.y, {
        zoom: centerOn.zoom ?? flow.getZoom(),
        duration: reducedMotion ? 0 : 240,
      });
  }, [centerOn, flow, reducedMotion]);

  const flowNodes: Node<RenderData>[] = nodes.map((node) => ({
    id: node.id,
    parentId: node.parentId,
    position: node.position,
    type: 'po',
    ...(selectedId === undefined
      ? {}
      : {
          selected: node.id === selectedId,
          className: node.id === selectedId ? 'rounded-md ring-2 ring-po-selected' : undefined,
        }),
    style: { width: node.width, height: node.height },
    data: { node, render: renderNode as RenderData['render'] },
  }));
  const flowEdges: Edge[] = edges.map(({ tone = 'idle', ...edge }) => {
    const color = tone === 'active' ? 'var(--po-yellow)' : 'var(--po-dim)';
    return {
      ...edge,
      // Theme vars, not React Flow's white default, so labels sit on the panel in dark themes too.
      labelShowBg: true,
      labelBgPadding: [8, 3] as [number, number],
      labelBgBorderRadius: 10,
      labelStyle: { fill: 'var(--po-text)', fontSize: 11 },
      labelBgStyle: { fill: 'var(--po-panel)', stroke: 'var(--po-border)' },
      animated: tone === 'active',
      markerEnd: { type: MarkerType.ArrowClosed, color },
      style: {
        animation: reducedMotion ? 'none' : undefined,
        stroke: color,
        strokeDasharray: tone === 'pending' ? '5 5' : undefined,
      },
    };
  });
  return (
    <div className="min-h-0 w-full" style={{ height }}>
      <ReactFlow
        style={THEME}
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={NODE_TYPES}
        fitView
        fitViewOptions={fitMinZoom === undefined ? { padding: 0.15 } : { padding: 0.15, minZoom: fitMinZoom }}
        minZoom={0.2}
        maxZoom={1.5}
        nodesDraggable={false}
        zoomOnScroll={zoomOnScroll}
        preventScrolling={zoomOnScroll}
        nodesConnectable={false}
        elementsSelectable={selectable}
        nodesFocusable={selectable}
        onNodeClick={selectable ? (_event, node) => onSelectNode(node.id) : undefined}
        onPaneClick={selectable ? () => onSelectNode(null) : undefined}
        edgesFocusable={false}
        deleteKeyCode={null}
        ariaLabelConfig={{
          'node.a11yDescription.default': 'Read-only graph step.',
          'edge.a11yDescription.default': 'Read-only graph connection.',
        }}
        className="light"
        proOptions={{ hideAttribution: true }}
      >
        <Background color="var(--po-border)" gap={20} />
        {selectable ? <ZoomControl withRail={false} /> : <Controls position="bottom-left" showInteractive={false} />}
      </ReactFlow>
    </div>
  );
}

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Live = { position?: Point; size?: Size };

/** The side a connector leaves from and the side it lands on, by where the two cards sit. */
function connectorSides(source: Point, target: Point): { source: string; target: string } {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  if (Math.abs(dx) > Math.abs(dy)) {
    return dx >= 0 ? { source: 'right', target: 'left' } : { source: 'left', target: 'right' };
  }
  return dy >= 0 ? { source: 'bottom', target: 'top' } : { source: 'top', target: 'bottom' };
}

const sideOf = (id: string | null | undefined): FlowGraphSide | undefined => SIDES.find((side) => side.id === id)?.id;

/** Comment pins and other marks, in board coordinates; only this layer re-renders while zooming. */
function FlowOverlay({
  render,
  box,
}: {
  render: NonNullable<FlowGraphProps<unknown>['overlay']>;
  box: FlowGraphOverlayView['box'];
}) {
  const { zoom } = useViewport();
  return (
    <ViewportPortal>
      <div className="absolute left-0 top-0 z-[2000]">{render({ zoom, box })}</div>
    </ViewportPortal>
  );
}

/** Clear of the tool rail on the left and the zoom control at the bottom. */
function fitPadding(withRail: boolean) {
  return { top: '40px', right: '40px', bottom: '72px', left: withRail ? '96px' : '40px' } as const;
}

function ZoomControl({ withRail }: { withRail: boolean }) {
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow();
  const { zoom } = useViewport();
  const t = useT();
  const icon = 'pointer-coarse:size-9';
  return (
    <Panel
      position="bottom-right"
      className="flex items-center gap-0.5 rounded-lg border border-po-border bg-po-panel p-1 shadow-sm"
    >
      <Button
        variant="ghost"
        size="icon"
        className={icon}
        aria-label={t('webComponents.flowGraph.zoomOut', 'Zoom out')}
        title={t('webComponents.flowGraph.zoomOut', 'Zoom out')}
        onClick={() => zoomOut()}
      >
        <MinusIcon className="size-4" />
      </Button>
      <Button
        variant="ghost"
        size="xs"
        className="min-w-12 tabular-nums pointer-coarse:h-9"
        aria-label={t('webComponents.flowGraph.zoomLevel', 'Zoom {percent}%, reset to 100%', {
          percent: Math.round(zoom * 100),
        })}
        title={t('webComponents.flowGraph.resetZoom', 'Reset to 100%')}
        onClick={() => zoomTo(1)}
      >
        {Math.round(zoom * 100)}%
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={icon}
        aria-label={t('webComponents.flowGraph.zoomIn', 'Zoom in')}
        title={t('webComponents.flowGraph.zoomIn', 'Zoom in')}
        onClick={() => zoomIn()}
      >
        <PlusIcon className="size-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={icon}
        aria-label={t('webComponents.flowGraph.fit', 'Fit to screen')}
        title={t('webComponents.flowGraph.fit', 'Fit to screen')}
        onClick={() => fitView({ padding: fitPadding(withRail) })}
      >
        <FitIcon className="size-4" />
      </Button>
    </Panel>
  );
}

function EditableFlowGraph<TData>({
  nodes,
  edges,
  renderNode,
  height = 720,
  editable,
  children,
  overlay,
}: FlowGraphProps<TData> & { editable: FlowGraphEditable }) {
  const flow = useReactFlow();
  const t = useT();
  // Positions and sizes mid-drag or mid-resize; the caller's values win again once the gesture settles.
  const [live, setLive] = useState<Record<string, Live>>({});
  const liveRef = useRef(live);
  // React Flow's own measurements, handed back on every render as `applyNodeChanges` would. New node objects
  // without them make it hide each card and drop its connectors until it measures again: a flash per drag frame.
  const [measured, setMeasured] = useState<Record<string, Size>>({});
  const [ownSelection, setOwnSelection] = useState<string[]>([]);
  const selection = editable.selectedIds ?? ownSelection;
  // Node and edge selection changes arrive in separate calls within one event.
  const latestSelection = useRef(selection);
  useEffect(() => {
    latestSelection.current = selection;
  }, [selection]);
  const selected = new Set(selection);
  const reducedMotion =
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const place = editable.onPlace;

  // `flow` and `reducedMotion` hold steady, so only a new point pans.
  useEffect(() => {
    const point = editable.centerOn;
    if (point) void flow.setCenter(point.x, point.y, { zoom: flow.getZoom(), duration: reducedMotion ? 0 : 240 });
  }, [editable.centerOn, flow, reducedMotion]);

  const applySelect = (changes: SelectChange[]) => {
    const picks = changes.flatMap((change) => (change.type === 'select' ? [change] : []));
    if (picks.length === 0) return;
    const next = new Set(latestSelection.current);
    for (const change of picks) {
      if (change.selected) next.add(change.id);
      else next.delete(change.id);
    }
    const ids = [...next];
    const current = latestSelection.current;
    if (ids.length === current.length && ids.every((id) => current.includes(id))) return;
    latestSelection.current = ids;
    setOwnSelection(ids);
    editable.onSelect(ids);
  };

  const onNodesChange = (changes: NodeChange<Node<EditableRenderData>>[]) => {
    applySelect(changes);
    const sizes = changes.flatMap((change) =>
      change.type === 'dimensions' && change.dimensions ? [[change.id, change.dimensions] as const] : [],
    );
    if (sizes.length > 0) setMeasured((current) => ({ ...current, ...Object.fromEntries(sizes) }));
    // A resize reports its moved corner as a position change beside a `resizing` dimensions change.
    const resizing = new Set(
      changes.flatMap((change) => (change.type === 'dimensions' && change.resizing ? [change.id] : [])),
    );
    const moves: { id: string; position: Point }[] = [];
    const resized: FlowGraphNodeResize[] = [];
    let touched = false;
    const next = { ...liveRef.current };
    for (const change of changes) {
      if (change.type === 'position' && change.position) {
        touched = true;
        if (change.dragging || resizing.has(change.id)) {
          next[change.id] = { ...next[change.id], position: change.position };
        } else {
          delete next[change.id];
          moves.push({ id: change.id, position: change.position });
        }
      } else if (change.type === 'dimensions' && change.dimensions && change.resizing !== undefined) {
        touched = true;
        if (change.resizing) {
          next[change.id] = { ...next[change.id], size: change.dimensions };
        } else {
          const node = nodes.find((candidate) => candidate.id === change.id);
          resized.push({
            id: change.id,
            size: change.dimensions,
            position: next[change.id]?.position ?? node?.position ?? { x: 0, y: 0 },
          });
          delete next[change.id];
        }
      }
    }
    if (!touched) return;
    liveRef.current = next;
    setLive(next);
    if (moves.length > 0) {
      editable.onNodesMove(
        moves.map((move) => move.id),
        moves.map((move) => move.position),
      );
    }
    if (resized.length > 0) editable.onNodesResize?.(resized);
  };

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const box: FlowGraphOverlayView['box'] = (id) => {
    const first = byId.get(id);
    if (!first) return undefined;
    let x = 0;
    let y = 0;
    for (let current: FlowGraphNode<TData> | undefined = first; current;) {
      const position = live[current.id]?.position ?? current.position;
      x += position.x;
      y += position.y;
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    const size = live[first.id]?.size ?? first;
    return { x, y, width: size.width, height: size.height };
  };
  const centre = (id: string): Point | undefined => {
    const found = box(id);
    return found && { x: found.x + found.width / 2, y: found.y + found.height / 2 };
  };

  const flowEdges: Edge[] = edges.map(
    ({ tone = 'idle', label, shape = 'elbow', sourceHandle, targetHandle, ...edge }) => {
      const isSelected = selected.has(edge.id);
      const from = centre(edge.source);
      const to = centre(edge.target);
      const sides = from && to ? connectorSides(from, to) : undefined;
      return {
        ...edge,
        sourceHandle: sourceHandle ?? sides?.source,
        targetHandle: targetHandle ?? sides?.target,
        type: shape === 'straight' ? 'straight' : 'smoothstep',
        pathOptions: shape === 'straight' ? undefined : { borderRadius: 8 },
        label,
        labelShowBg: true,
        labelBgPadding: [8, 3] as [number, number],
        labelBgBorderRadius: 10,
        labelStyle: { fill: 'var(--po-text)', fontSize: 11 },
        labelBgStyle: {
          fill: 'var(--po-panel)',
          stroke: isSelected ? 'var(--po-selected)' : 'var(--po-border)',
        },
        selected: isSelected,
        animated: tone === 'active',
        interactionWidth: 24,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: isSelected ? 'var(--po-selected)' : tone === 'active' ? 'var(--po-yellow)' : 'var(--po-dim)',
        },
        // A variable, not `stroke`, so the selected and focus-visible jade from EDITABLE_THEME still wins.
        style: {
          '--xy-edge-stroke': tone === 'active' ? 'var(--po-yellow)' : 'var(--po-dim)',
          '--xy-edge-stroke-width': isSelected ? 2 : 1.5,
          animation: reducedMotion ? 'none' : undefined,
          strokeDasharray: tone === 'pending' ? '5 5' : undefined,
        } as CSSProperties,
      };
    },
  );

  const attached = new Map<string, string[]>();
  for (const edge of flowEdges) {
    for (const [id, side] of [
      [edge.source, edge.sourceHandle],
      [edge.target, edge.targetHandle],
    ] as const) {
      if (side) attached.set(id, [...(attached.get(id) ?? []), side]);
    }
  }
  const resizable = editable.onNodesResize !== undefined;
  const flowNodes: Node<EditableRenderData>[] = nodes.map((node) => {
    const size = live[node.id]?.size ?? node;
    return {
      id: node.id,
      parentId: node.parentId,
      position: live[node.id]?.position ?? node.position,
      type: 'po',
      selected: selected.has(node.id),
      style: { width: size.width, height: size.height },
      // Shown at its declared size until measured: React Flow hides an unmeasured card, and a hidden
      // card can't take focus, so a new note's field would open without the caret.
      initialWidth: size.width,
      initialHeight: size.height,
      measured: measured[node.id],
      data: { node, render: renderNode as RenderData['render'], resizable, attached: attached.get(node.id) ?? [] },
    };
  });
  return (
    <div
      className={`min-h-0 w-full ${place ? '[&_.react-flow__edge]:cursor-crosshair [&_.react-flow__node]:cursor-crosshair [&_.react-flow__pane]:cursor-crosshair' : ''}`}
      style={{ height }}
    >
      <ReactFlow
        style={EDITABLE_THEME}
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={EDITABLE_NODE_TYPES}
        onNodesChange={(changes) => onNodesChange([...changes])}
        onEdgesChange={(changes) => applySelect([...changes])}
        onConnect={(connection: Connection) =>
          editable.onConnect(connection.source, connection.target, {
            source: sideOf(connection.sourceHandle),
            target: sideOf(connection.targetHandle),
          })
        }
        nodesDraggable={!place}
        nodesConnectable={!place}
        elementsSelectable={!place}
        onNodeClick={place ? (_event, node) => place({ kind: 'node', id: node.id }) : undefined}
        onEdgeClick={(_event, edge) => (place ? place({ kind: 'edge', id: edge.id }) : editable.onEdgeClick?.(edge.id))}
        onEdgeDoubleClick={place ? undefined : (_event, edge) => editable.onEdgeDoubleClick?.(edge.id)}
        onPaneClick={
          place
            ? (event) => place({ kind: 'point', ...flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) })
            : undefined
        }
        isValidConnection={(connection) => connection.source !== connection.target}
        onDelete={({ nodes: removedNodes, edges: removedEdges }) => {
          if (removedNodes.length > 0) editable.onDeleteNodes(removedNodes.map((node) => node.id));
          if (removedEdges.length > 0) editable.onDeleteEdges(removedEdges.map((edge) => edge.id));
        }}
        connectionMode={ConnectionMode.Loose}
        connectionLineType={ConnectionLineType.SmoothStep}
        fitView
        fitViewOptions={{ padding: fitPadding(children !== undefined && children !== null) }}
        minZoom={0.1}
        maxZoom={4}
        panOnScroll
        zoomOnScroll={false}
        zoomOnPinch
        panOnDrag={[1, 2]}
        selectionOnDrag={!place}
        multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
        deleteKeyCode={['Delete', 'Backspace']}
        ariaLabelConfig={{
          'node.a11yDescription.default': t(
            'webComponents.flowGraph.nodeDescription',
            'Board card. Press Enter to select, arrow keys to move, Delete to remove.',
          ),
          'edge.a11yDescription.default': t(
            'webComponents.flowGraph.edgeDescription',
            'Board connector. Press Enter to select, Delete to remove.',
          ),
        }}
        className="light"
        proOptions={{ hideAttribution: true }}
      >
        <Background color="var(--po-border)" gap={20} />
        {children ? <Panel position="center-left">{children}</Panel> : null}
        <ZoomControl withRail={children !== undefined && children !== null} />
        {overlay ? <FlowOverlay render={overlay} box={box} /> : null}
      </ReactFlow>
    </div>
  );
}
