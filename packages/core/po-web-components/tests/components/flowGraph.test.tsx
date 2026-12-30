// @vitest-environment jsdom
import { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FlowGraph, type FlowGraphEdge, type FlowGraphNode } from '../../src/components/FlowGraph';

type Captured = Record<string, unknown> & {
  nodes: {
    id: string;
    position: { x: number; y: number };
    selected?: boolean;
    style: { width: number; height: number };
    measured?: { width: number; height: number };
    initialWidth?: number;
    initialHeight?: number;
    data: unknown;
  }[];
  edges: (Record<string, unknown> & {
    id: string;
    label?: string;
    selected?: boolean;
    style: Record<string, unknown>;
    markerEnd: { color: string };
  })[];
  nodeTypes: { po: ComponentType<{ data: unknown; selected?: boolean }> };
  children?: ReactNode;
};
const captured = vi.hoisted(() => ({
  props: undefined as undefined | Captured,
  connecting: false,
  flow: {
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    zoomTo: vi.fn(),
    fitView: vi.fn(),
    setCenter: vi.fn(),
    getZoom: () => 1.25,
    screenToFlowPosition: vi.fn((point: { x: number; y: number }) => ({ x: point.x / 2, y: point.y / 2 })),
  },
  buttons: new Map<string, () => void>(),
}));

// React Flow measures the DOM, which server rendering never reaches. Capture the props FlowGraph hands it.
vi.mock('@xyflow/react', async (original) => {
  const actual = await original<typeof import('@xyflow/react')>();
  return {
    ...actual,
    ReactFlow: (props: Captured & { children?: ReactNode }) => {
      captured.props = props;
      return <div data-testid="flow">{props.children}</div>;
    },
    Background: () => null,
    Controls: () => null,
    Panel: ({ position, children }: { position: string; children?: ReactNode }) => (
      <div data-panel={position}>{children}</div>
    ),
    NodeResizer: (props: { isVisible?: boolean }) => <i data-resizer={String(props.isVisible)} />,
    useConnection: (select: (connection: { inProgress: boolean }) => boolean) =>
      select({ inProgress: captured.connecting }),
    useReactFlow: () => captured.flow,
    useViewport: () => ({ x: 0, y: 0, zoom: 1.25 }),
    ViewportPortal: ({ children }: { children?: ReactNode }) => <div data-portal>{children}</div>,
    Handle: (props: { id?: string; type: string; className?: string; isConnectable?: boolean }) => (
      <span
        data-handle={props.id ?? props.type}
        data-connectable={String(props.isConnectable ?? true)}
        className={props.className}
      />
    ),
  };
});

// Server rendering cannot click, so keep each zoom button's handler by its label.
vi.mock('../../src/components/Button', () => ({
  Button: (props: { 'aria-label'?: string; onClick?: () => void; children?: ReactNode }) => {
    if (props['aria-label'] && props.onClick) captured.buttons.set(props['aria-label'], props.onClick);
    return <button type="button">{props.children}</button>;
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  captured.props = undefined;
  captured.connecting = false;
  captured.buttons.clear();
  vi.clearAllMocks();
});

const NODES: FlowGraphNode<{ label: string }>[] = [
  { id: 'a', position: { x: 0, y: 0 }, width: 100, height: 40, data: { label: 'A' } },
  { id: 'b', position: { x: 0, y: 100 }, width: 100, height: 40, data: { label: 'B' } },
];
const EDGES: FlowGraphEdge[] = [
  { id: 'a-b', source: 'a', target: 'b', tone: 'active', label: 'next' },
  { id: 'b-a', source: 'b', target: 'a', tone: 'pending' },
];

function props(): Captured {
  if (!captured.props) throw new Error('ReactFlow was not rendered');
  return captured.props;
}

function editableCallbacks(selectedIds?: string[]) {
  return {
    onNodesMove: vi.fn(),
    onConnect: vi.fn(),
    onDeleteNodes: vi.fn(),
    onDeleteEdges: vi.fn(),
    onSelect: vi.fn(),
    onNodesResize: vi.fn(),
    selectedIds,
  };
}

function renderNodeView(selected: boolean) {
  const node = props().nodes[0];
  const View = props().nodeTypes.po;
  return renderToStaticMarkup(<View data={node?.data} selected={selected} />);
}

describe('FlowGraph read-only default', () => {
  it('locks every editing affordance', () => {
    renderToStaticMarkup(<FlowGraph nodes={NODES} edges={EDGES} renderNode={(node) => node.data.label} />);
    expect(props()).toMatchObject({
      nodesDraggable: false,
      nodesConnectable: false,
      elementsSelectable: false,
      nodesFocusable: false,
      edgesFocusable: false,
      deleteKeyCode: null,
      zoomOnScroll: false,
      preventScrolling: false,
    });
    expect(props().onNodesChange).toBeUndefined();
    expect(props().onConnect).toBeUndefined();
    expect(props().edges[0]?.style).toMatchObject({ stroke: 'var(--po-yellow)' });
    expect(props().edges[1]?.style).toMatchObject({ stroke: 'var(--po-dim)', strokeDasharray: '5 5' });
  });

  it('keeps handles hidden and unconnectable', () => {
    renderToStaticMarkup(<FlowGraph nodes={NODES} edges={[]} renderNode={(node) => node.data.label} />);
    const html = renderNodeView(false);
    expect(html).toContain('data-connectable="false"');
    expect(html).toContain('opacity-0');
    expect(html).toContain('A');
  });
});

describe('FlowGraph read-only selection', () => {
  it('selects a clicked node, clears on a pane click, and still never moves or connects', () => {
    const onSelectNode = vi.fn();
    renderToStaticMarkup(
      <FlowGraph
        nodes={NODES}
        edges={EDGES}
        selectedId="b"
        onSelectNode={onSelectNode}
        renderNode={(node) => node.data.label}
      />,
    );
    expect(props()).toMatchObject({ nodesDraggable: false, nodesConnectable: false, elementsSelectable: true });
    expect(props().nodes.map((node) => node.selected)).toEqual([false, true]);
    (props().onNodeClick as (event: unknown, node: { id: string }) => void)({}, { id: 'a' });
    expect(onSelectNode).toHaveBeenLastCalledWith('a');
    (props().onPaneClick as (event: unknown) => void)({});
    expect(onSelectNode).toHaveBeenLastCalledWith(null);
    expect(captured.buttons.has('Fit to screen')).toBe(true);
  });

  it('leaves clicks unhandled without onSelectNode', () => {
    renderToStaticMarkup(<FlowGraph nodes={NODES} edges={EDGES} renderNode={(node) => node.data.label} />);
    expect(props().onNodeClick).toBeUndefined();
    expect(props().onPaneClick).toBeUndefined();
    expect(props().nodes.map((node) => node.selected)).toEqual([undefined, undefined]);
  });

  it('centres on a point instantly under reduced motion', async () => {
    const matchMedia = vi.fn(() => ({ matches: true }));
    vi.stubGlobal('matchMedia', matchMedia);
    captured.flow.setCenter.mockClear();
    const root = createRoot(document.createElement('div'));
    await act(async () =>
      root.render(
        <FlowGraph nodes={NODES} edges={EDGES} centerOn={{ x: 10, y: 20 }} renderNode={(node) => node.data.label} />,
      ),
    );
    expect(captured.flow.setCenter).toHaveBeenCalledWith(10, 20, { zoom: 1.25, duration: 0 });
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('centres at a requested zoom when centerOn carries one', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true })),
    );
    captured.flow.setCenter.mockClear();
    const root = createRoot(document.createElement('div'));
    await act(async () =>
      root.render(
        <FlowGraph
          nodes={NODES}
          edges={EDGES}
          centerOn={{ x: 10, y: 20, zoom: 0.6 }}
          renderNode={(node) => node.data.label}
        />,
      ),
    );
    expect(captured.flow.setCenter).toHaveBeenCalledWith(10, 20, { zoom: 0.6, duration: 0 });
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});

describe('FlowGraph re-render', () => {
  // New node objects without `measured` make React Flow hide every card and drop its connectors until it
  // measures again: the board flashed on every drag frame.
  it('hands React Flow back the sizes it measured when the caller answers with new node objects', async () => {
    const root = createRoot(document.createElement('div'));
    const editable = editableCallbacks();
    const draw = (nodes: FlowGraphNode<{ label: string }>[]) =>
      act(async () =>
        root.render(
          <FlowGraph nodes={nodes} edges={EDGES} editable={editable} renderNode={(node) => node.data.label} />,
        ),
      );
    await draw(NODES);
    expect(props().nodes.map((node) => node.measured)).toEqual([undefined, undefined]);
    // Unmeasured cards still show at their declared size: a hidden card can't take focus.
    expect(props().nodes.map((node) => [node.initialWidth, node.initialHeight])).toEqual([
      [100, 40],
      [100, 40],
    ]);
    const onNodesChange = props().onNodesChange as (changes: unknown[]) => void;
    await act(async () => onNodesChange([{ id: 'a', type: 'dimensions', dimensions: { width: 100, height: 40 } }]));
    // A drag frame: the caller saves the move and hands back fresh node objects.
    await draw(NODES.map((node) => ({ ...node, position: { ...node.position } })));
    expect(props().nodes.map((node) => node.measured)).toEqual([{ width: 100, height: 40 }, undefined]);
    await act(async () => root.unmount());
  });
});

describe('FlowGraph editable', () => {
  it('uses Miro-style canvas gestures and keeps wheel zoom off', () => {
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={EDGES} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    expect(props()).toMatchObject({
      zoomOnScroll: false,
      panOnScroll: true,
      zoomOnPinch: true,
      panOnDrag: [1, 2],
      selectionOnDrag: true,
      connectionMode: 'loose',
      deleteKeyCode: ['Delete', 'Backspace'],
    });
    expect(props().multiSelectionKeyCode).toContain('Shift');
    expect(props()).toMatchObject({ nodesDraggable: true, nodesConnectable: true, elementsSelectable: true });
    expect(props().onPaneClick).toBeUndefined();
  });

  it('keeps cards clean at rest and reveals four side dots on hover or focus', () => {
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    const html = renderNodeView(false);
    for (const side of ['top', 'right', 'bottom', 'left']) expect(html).toContain(`data-handle="${side}"`);
    expect(html).toContain('opacity-0 group-hover:opacity-100 in-focus-visible:opacity-100');
    expect(html).toContain('pointer-coarse:size-6!');
    expect(html).toContain('border border-po-border');
    expect(html).toContain('data-resizer="false"');
  });

  it('replaces the border with one jade box, resize corners and visible dots when selected', () => {
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    const html = renderNodeView(true);
    expect(html).toContain('border-2 border-po-selected');
    expect(html).not.toContain('border-po-border');
    expect(html).toContain('data-resizer="true"');
    expect(html).not.toContain('opacity-0');
  });

  it('hides the dot on a side a connector uses, so it never covers an arrowhead, but keeps it connectable', () => {
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={EDGES} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    // Node a sits above b, so both connectors use a's bottom side and none uses its top.
    const html = renderNodeView(true);
    const handle = (side: string) => html.match(new RegExp(`<span data-handle="${side}"[^>]*>`))?.[0] ?? '';
    expect(handle('bottom')).toContain('before:opacity-0');
    expect(handle('bottom')).toContain('data-connectable="true"');
    expect(handle('top')).not.toContain('before:opacity-0');
  });

  it('shows every dot while a connection is being drawn', () => {
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    captured.connecting = true;
    expect(renderNodeView(false)).not.toContain('opacity-0');
  });

  it('offers no resize corners without onNodesResize', () => {
    const { onNodesResize: _unused, ...editable } = editableCallbacks();
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editable} renderNode={(node) => node.data.label} />,
    );
    expect(renderNodeView(true)).not.toContain('data-resizer');
  });

  it('marks controlled selection on nodes and edges', () => {
    renderToStaticMarkup(
      <FlowGraph
        nodes={NODES}
        edges={EDGES}
        editable={editableCallbacks(['b', 'a-b'])}
        renderNode={(node) => node.data.label}
      />,
    );
    expect(props().nodes.map((node) => node.selected)).toEqual([false, true]);
    expect(props().edges.map((edge) => edge.selected)).toEqual([true, false]);
    expect(props().edges[0]?.style['--xy-edge-stroke-width']).toBe(2);
    expect(props().edges[0]?.markerEnd.color).toBe('var(--po-selected)');
  });

  it('draws elbow connectors by default, straight on request, with pill labels on the nearest sides', () => {
    const edges: FlowGraphEdge[] = [
      { id: 'a-b', source: 'a', target: 'b', label: 'next' },
      { id: 'b-c', source: 'b', target: 'c', shape: 'straight' },
      { id: 'c-a', source: 'c', target: 'a' },
    ];
    const nodes = [...NODES, { id: 'c', position: { x: 300, y: 100 }, width: 100, height: 40, data: { label: 'C' } }];
    renderToStaticMarkup(
      <FlowGraph nodes={nodes} edges={edges} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    const [down, across, back] = props().edges;
    expect(down).toMatchObject({
      type: 'smoothstep',
      pathOptions: { borderRadius: 8 },
      sourceHandle: 'bottom',
      targetHandle: 'top',
      label: 'next',
      labelShowBg: true,
      labelBgBorderRadius: 10,
      labelStyle: { fill: 'var(--po-text)', fontSize: 11 },
      labelBgStyle: { fill: 'var(--po-panel)', stroke: 'var(--po-border)' },
      markerEnd: { type: 'arrowclosed' },
    });
    expect(across).toMatchObject({ type: 'straight', sourceHandle: 'right', targetHandle: 'left' });
    expect(back).toMatchObject({ sourceHandle: 'left', targetHandle: 'right' });
  });

  it('keeps the sides a connector was saved with and fills only the missing one', () => {
    const edges: FlowGraphEdge[] = [{ id: 'a-b', source: 'a', target: 'b', sourceHandle: 'right' }];
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={edges} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    expect(props().edges[0]).toMatchObject({ sourceHandle: 'right', targetHandle: 'top' });
  });

  it('reports cards, connectors and empty spots in place mode instead of selecting or moving', () => {
    const onPlace = vi.fn();
    const html = renderToStaticMarkup(
      <FlowGraph
        nodes={NODES}
        edges={EDGES}
        editable={{ ...editableCallbacks(), onPlace }}
        renderNode={(node) => node.data.label}
      />,
    );
    expect(html).toContain('[&amp;_.react-flow__pane]:cursor-crosshair');
    expect(props()).toMatchObject({
      nodesDraggable: false,
      nodesConnectable: false,
      elementsSelectable: false,
      selectionOnDrag: false,
    });
    (props().onNodeClick as (event: unknown, node: { id: string }) => void)({}, { id: 'a' });
    (props().onEdgeClick as (event: unknown, edge: { id: string }) => void)({}, { id: 'a-b' });
    (props().onPaneClick as (event: { clientX: number; clientY: number }) => void)({ clientX: 40, clientY: 80 });
    expect(onPlace.mock.calls).toEqual([
      [{ kind: 'node', id: 'a' }],
      [{ kind: 'edge', id: 'a-b' }],
      [{ kind: 'point', x: 20, y: 40 }],
    ]);
  });

  it('draws the overlay in board coordinates with the zoom and each node box', () => {
    const nodes = [
      ...NODES,
      { id: 'child', parentId: 'b', position: { x: 10, y: 5 }, width: 20, height: 10, data: { label: 'C' } },
    ];
    const html = renderToStaticMarkup(
      <FlowGraph
        nodes={nodes}
        edges={[]}
        editable={editableCallbacks()}
        renderNode={(node) => node.data.label}
        overlay={({ zoom, box }) => (
          <em>{JSON.stringify({ zoom, child: box('child'), missing: box('none') ?? null })}</em>
        )}
      />,
    );
    expect(html).toContain('data-portal');
    expect(html).toContain(
      JSON.stringify({ zoom: 1.25, child: { x: 10, y: 105, width: 20, height: 10 }, missing: null }).replaceAll(
        '"',
        '&quot;',
      ),
    );
  });

  it('reports settled moves, including arrow nudges, but not mid-drag positions', () => {
    const editable = editableCallbacks();
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editable} renderNode={(node) => node.data.label} />,
    );
    const onNodesChange = props().onNodesChange as (changes: unknown[]) => void;
    onNodesChange([{ id: 'a', type: 'position', position: { x: 5, y: 5 }, dragging: true }]);
    expect(editable.onNodesMove).not.toHaveBeenCalled();
    onNodesChange([
      { id: 'a', type: 'position', position: { x: 10, y: 0 }, dragging: false },
      { id: 'b', type: 'position', position: { x: 10, y: 100 }, dragging: false },
    ]);
    expect(editable.onNodesMove).toHaveBeenCalledWith(
      ['a', 'b'],
      [
        { x: 10, y: 0 },
        { x: 10, y: 100 },
      ],
    );
    onNodesChange([{ id: 'a', type: 'dimensions', dimensions: { width: 100, height: 40 } }]);
    expect(editable.onNodesMove).toHaveBeenCalledTimes(1);
    expect(editable.onNodesResize).not.toHaveBeenCalled();
  });

  it('reports a resize once it settles, with the moved corner position, and not as a move', () => {
    const editable = editableCallbacks();
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editable} renderNode={(node) => node.data.label} />,
    );
    const onNodesChange = props().onNodesChange as (changes: unknown[]) => void;
    onNodesChange([
      { id: 'a', type: 'position', position: { x: -20, y: -10 } },
      { id: 'a', type: 'dimensions', resizing: true, dimensions: { width: 120, height: 50 } },
    ]);
    expect(editable.onNodesMove).not.toHaveBeenCalled();
    expect(editable.onNodesResize).not.toHaveBeenCalled();
    onNodesChange([{ id: 'a', type: 'dimensions', resizing: false, dimensions: { width: 120, height: 50 } }]);
    expect(editable.onNodesResize).toHaveBeenCalledWith([
      { id: 'a', size: { width: 120, height: 50 }, position: { x: -20, y: -10 } },
    ]);
    // A bottom-right corner leaves the position alone, so the caller's position comes back.
    onNodesChange([{ id: 'b', type: 'dimensions', resizing: false, dimensions: { width: 90, height: 40 } }]);
    expect(editable.onNodesResize).toHaveBeenLastCalledWith([
      { id: 'b', size: { width: 90, height: 40 }, position: { x: 0, y: 100 } },
    ]);
    expect(editable.onNodesMove).not.toHaveBeenCalled();
  });

  it('merges node and edge selection changes from one event', () => {
    const editable = editableCallbacks(['a']);
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={EDGES} editable={editable} renderNode={(node) => node.data.label} />,
    );
    const onNodesChange = props().onNodesChange as (changes: unknown[]) => void;
    const onEdgesChange = props().onEdgesChange as (changes: unknown[]) => void;
    onNodesChange([
      { id: 'a', type: 'select', selected: false },
      { id: 'b', type: 'select', selected: true },
    ]);
    onEdgesChange([{ id: 'a-b', type: 'select', selected: true }]);
    expect(editable.onSelect).toHaveBeenNthCalledWith(1, ['b']);
    expect(editable.onSelect).toHaveBeenNthCalledWith(2, ['b', 'a-b']);
    onEdgesChange([{ id: 'a-b', type: 'select', selected: true }]);
    expect(editable.onSelect).toHaveBeenCalledTimes(2);
  });

  it('selects an edge on its own and deletes it through onDeleteEdges', () => {
    const editable = editableCallbacks();
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={EDGES} editable={editable} renderNode={(node) => node.data.label} />,
    );
    (props().onEdgesChange as (changes: unknown[]) => void)([{ id: 'b-a', type: 'select', selected: true }]);
    expect(editable.onSelect).toHaveBeenCalledWith(['b-a']);
    const onDelete = props().onDelete as (input: { nodes: { id: string }[]; edges: { id: string }[] }) => void;
    onDelete({ nodes: [], edges: [{ id: 'b-a' }] });
    expect(editable.onDeleteEdges).toHaveBeenCalledWith(['b-a']);
    expect(editable.onDeleteNodes).not.toHaveBeenCalled();
  });

  it('reports connections and rejects self loops', () => {
    const editable = editableCallbacks();
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editable} renderNode={(node) => node.data.label} />,
    );
    const isValid = props().isValidConnection as (connection: { source: string; target: string }) => boolean;
    expect(isValid({ source: 'a', target: 'a' })).toBe(false);
    expect(isValid({ source: 'a', target: 'b' })).toBe(true);
    (props().onConnect as (connection: Record<string, string | null>) => void)({
      source: 'a',
      target: 'b',
      sourceHandle: 'bottom',
      targetHandle: null,
    });
    expect(editable.onConnect).toHaveBeenCalledWith('a', 'b', { source: 'bottom', target: undefined });
  });

  it('reports deleted nodes and edges separately', () => {
    const editable = editableCallbacks();
    renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={EDGES} editable={editable} renderNode={(node) => node.data.label} />,
    );
    const onDelete = props().onDelete as (input: { nodes: { id: string }[]; edges: { id: string }[] }) => void;
    onDelete({ nodes: [{ id: 'a' }], edges: [{ id: 'a-b' }, { id: 'b-a' }] });
    expect(editable.onDeleteNodes).toHaveBeenCalledWith(['a']);
    expect(editable.onDeleteEdges).toHaveBeenCalledWith(['a-b', 'b-a']);
    onDelete({ nodes: [], edges: [] });
    expect(editable.onDeleteNodes).toHaveBeenCalledTimes(1);
    expect(editable.onDeleteEdges).toHaveBeenCalledTimes(1);
  });

  it('pins children to the left and a zoom control with a percentage to the bottom right', () => {
    const html = renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editableCallbacks()} renderNode={(node) => node.data.label}>
        <nav>tools</nav>
      </FlowGraph>,
    );
    expect(html).toContain('<div data-panel="center-left"><nav>tools</nav></div>');
    expect(html).toContain('data-panel="bottom-right"');
    expect(html).toContain('125%');
    captured.buttons.get('Zoom out')?.();
    captured.buttons.get('Zoom in')?.();
    captured.buttons.get('Zoom 125%, reset to 100%')?.();
    captured.buttons.get('Fit to screen')?.();
    expect(captured.flow.zoomOut).toHaveBeenCalledOnce();
    expect(captured.flow.zoomIn).toHaveBeenCalledOnce();
    expect(captured.flow.zoomTo).toHaveBeenCalledWith(1);
    expect(captured.flow.fitView).toHaveBeenCalledWith({ padding: expect.objectContaining({ left: '96px' }) });
  });

  it('leaves no rail panel without children', () => {
    const html = renderToStaticMarkup(
      <FlowGraph nodes={NODES} edges={[]} editable={editableCallbacks()} renderNode={(node) => node.data.label} />,
    );
    expect(html).not.toContain('center-left');
    expect(props().fitViewOptions).toEqual({ padding: expect.objectContaining({ left: '40px' }) });
  });
});
