import { type ThemeConfig, themeCssVariables } from '@agimon-ai/po-theme';
import nordDark from '@agimon-ai/po-theme/themes/po-nord-dark.json' with { type: 'json' };
/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. `Playground` is the story the Po style-system extension renders
 * by default. `EditableBoard` and `EditableBoardDark` show the opt-in editing
 * mode.
 */
import { useState, type CSSProperties } from 'react';

import { BoxIcon, ConnectorIcon, NoteIcon, PointerIcon } from '../icons/icons';
import { Button } from './Button';
import { FlowGraph, type FlowGraphEdge, type FlowGraphNode } from './FlowGraph';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './Tooltip';

const NODES: FlowGraphNode<{ label: string }>[] = [
  { id: 'plan', position: { x: 120, y: 0 }, width: 200, height: 64, data: { label: 'plan' } },
  { id: 'build', position: { x: 0, y: 120 }, width: 200, height: 64, data: { label: 'build' } },
  { id: 'test', position: { x: 240, y: 120 }, width: 200, height: 64, data: { label: 'test' } },
  { id: 'ship', position: { x: 120, y: 240 }, width: 200, height: 64, data: { label: 'ship' } },
];

const EDGES: FlowGraphEdge[] = [
  { id: 'plan-build', source: 'plan', target: 'build' },
  { id: 'plan-test', source: 'plan', target: 'test', tone: 'active' },
  { id: 'build-ship', source: 'build', target: 'ship', tone: 'pending' },
  { id: 'test-ship', source: 'test', target: 'ship', tone: 'pending' },
];

const meta = {
  title: 'Components/FlowGraph',
  component: FlowGraph,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="w-[640px] bg-po-bg p-6">
      <FlowGraph
        height={400}
        nodes={NODES}
        edges={EDGES}
        renderNode={(node) => (
          <div className="flex h-full items-center justify-between rounded-lg border border-po-border bg-po-panel px-3 text-base text-po-hi">
            {node.data.label}
            <Button variant="link" size="sm" aria-label={`Open ${node.data.label}`}>
              ↗
            </Button>
          </div>
        )}
      />
    </div>
  ),
};

function SelectableGraph() {
  const [selected, setSelected] = useState<string | null>('test');
  return (
    <div className="w-[640px] bg-po-bg p-6">
      <FlowGraph
        height={400}
        nodes={NODES}
        edges={EDGES}
        selectedId={selected ?? undefined}
        onSelectNode={setSelected}
        centerOn={{ x: 220, y: 152 }}
        renderNode={(node) => (
          <div className="flex h-full items-center rounded-lg border border-po-border bg-po-panel px-3 text-base text-po-hi">
            {node.data.label}
          </div>
        )}
      />
    </div>
  );
}

/** Read-only, but a click selects a node and an empty-canvas click clears it. */
export const ReadOnlySelectable = {
  render: () => <SelectableGraph />,
};

type BoardCard = { label: string; kind: 'card' | 'note' };

const BOARD_NODES: FlowGraphNode<BoardCard>[] = [
  { id: 'brief', position: { x: 0, y: 40 }, width: 180, height: 72, data: { label: 'Brief', kind: 'card' } },
  {
    id: 'storyboard',
    position: { x: 280, y: 40 },
    width: 180,
    height: 72,
    data: { label: 'Storyboard', kind: 'card' },
  },
  { id: 'shots', position: { x: 280, y: 220 }, width: 180, height: 72, data: { label: 'Shot list', kind: 'card' } },
  { id: 'edit', position: { x: 560, y: 320 }, width: 180, height: 72, data: { label: 'Edit', kind: 'card' } },
  {
    id: 'note',
    position: { x: 0, y: 200 },
    width: 150,
    height: 110,
    data: { label: 'Keep the intro under 8 seconds', kind: 'note' },
  },
];

const BOARD_EDGES: FlowGraphEdge[] = [
  { id: 'brief-storyboard', source: 'brief', target: 'storyboard', label: 'outline' },
  { id: 'storyboard-shots', source: 'storyboard', target: 'shots', label: 'breakdown' },
  { id: 'shots-edit', source: 'shots', target: 'edit', tone: 'pending', label: 'cut' },
  { id: 'note-shots', source: 'note', target: 'shots', shape: 'straight' },
];

const RAIL_TOOLS = [
  { id: 'select', label: 'Select', icon: PointerIcon },
  { id: 'note', label: 'Note', icon: NoteIcon },
  { id: 'card', label: 'Card', icon: BoxIcon },
  { id: 'connector', label: 'Connector', icon: ConnectorIcon },
];

/** A look-only rail; the real tools arrive with the canvas board. */
function DemoToolRail() {
  const [tool, setTool] = useState('select');
  return (
    <TooltipProvider>
      <div
        role="toolbar"
        aria-label="Board tools"
        aria-orientation="vertical"
        className="flex flex-col gap-1 rounded-lg border border-po-border bg-po-panel p-1 shadow-sm"
      >
        {RAIL_TOOLS.map(({ id, label, icon: Icon }) => (
          <Tooltip key={id}>
            <TooltipTrigger asChild>
              <Button
                variant={tool === id ? 'primary' : 'ghost'}
                size="icon-md"
                aria-label={label}
                aria-pressed={tool === id}
                onClick={() => setTool(id)}
              >
                <Icon className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">{label}</TooltipContent>
          </Tooltip>
        ))}
      </div>
    </TooltipProvider>
  );
}

function EditableBoardDemo() {
  const [nodes, setNodes] = useState(BOARD_NODES);
  const [edges, setEdges] = useState(BOARD_EDGES);
  const [selectedIds, setSelectedIds] = useState<string[]>(['storyboard', 'shots-edit']);
  return (
    <FlowGraph
      height={460}
      nodes={nodes}
      edges={edges}
      editable={{
        selectedIds,
        onSelect: setSelectedIds,
        onNodesMove: (ids, positions) =>
          setNodes((current) =>
            current.map((node) => {
              const index = ids.indexOf(node.id);
              return index === -1 ? node : { ...node, position: positions[index] ?? node.position };
            }),
          ),
        onNodesResize: (changes) =>
          setNodes((current) =>
            current.map((node) => {
              const change = changes.find((candidate) => candidate.id === node.id);
              return change ? { ...node, ...change.size, position: change.position } : node;
            }),
          ),
        onConnect: (source, target) =>
          setEdges((current) => [...current, { id: `${source}-${target}`, source, target }]),
        onDeleteNodes: (ids) => setNodes((current) => current.filter((node) => !ids.includes(node.id))),
        onDeleteEdges: (ids) => setEdges((current) => current.filter((edge) => !ids.includes(edge.id))),
      }}
      renderNode={(node) =>
        node.data.kind === 'note' ? (
          <div className="flex h-full items-start rounded-md bg-po-tint-yellow p-3 text-sm text-po-hi">
            {node.data.label}
          </div>
        ) : (
          <div className="flex h-full items-center rounded-md bg-po-panel px-4 text-base font-medium text-po-hi">
            {node.data.label}
          </div>
        )
      }
    >
      <DemoToolRail />
    </FlowGraph>
  );
}

export const EditableBoard = {
  render: () => (
    <div className="w-[880px] bg-po-bg p-6">
      <EditableBoardDemo />
    </div>
  ),
};

const DARK = nordDark as ThemeConfig;

export const EditableBoardDark = {
  render: () => (
    <div
      style={{ ...themeCssVariables(DARK), colorScheme: DARK.scheme } as CSSProperties}
      className="w-[880px] bg-po-bg p-6"
    >
      <EditableBoardDemo />
    </div>
  ),
};
