import type {
  DynamicWorkflowAgent,
  DynamicWorkflowGroup,
  DynamicWorkflowItem,
  DynamicWorkflowPhase,
  DynamicWorkflowShape,
  DynamicWorkflowRun,
  DynamicWorkflowStatus,
} from '../../../../../types/dynamicWorkflow';

type Translate = (key: string, english: string, vars?: Readonly<Record<string, string | number>>) => string;

export const WORKFLOW_STATUS = {
  pending: { label: 'Pending', tone: 'neutral' },
  running: { label: 'Running', tone: 'running' },
  completed: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'error' },
  stopped: { label: 'Stopped', tone: 'neutral' },
  skipped: { label: 'Skipped', tone: 'neutral' },
} as const satisfies Record<DynamicWorkflowStatus, { label: string; tone: string }>;

export function workflowStatusLabel(t: Translate, status: DynamicWorkflowStatus): string {
  switch (status) {
    case 'pending':
      return t('workflow.dynamic.state.pending', 'Pending');
    case 'running':
      return t('workflow.dynamic.state.running', 'Running');
    case 'completed':
      return t('workflow.dynamic.state.completed', 'Done');
    case 'failed':
      return t('workflow.dynamic.state.failed', 'Failed');
    case 'stopped':
      return t('workflow.dynamic.state.stopped', 'Stopped');
    case 'skipped':
      return t('workflow.dynamic.state.skipped', 'Skipped');
  }
}

export function groupSummary(group: DynamicWorkflowGroup, t: Translate): string {
  const count = (status: DynamicWorkflowStatus) => group.counts[status];
  const parts = [
    t('workflow.dynamic.runningOf', '{count} of {total} running', { count: count('running'), total: group.total }),
    t('workflow.dynamic.completed', '{count} done', { count: count('completed') }),
  ];
  if (count('failed')) parts.push(t('workflow.dynamic.failed', '{count} failed', { count: count('failed') }));
  if (count('stopped')) parts.push(t('workflow.dynamic.stopped', '{count} stopped', { count: count('stopped') }));
  if (count('skipped')) parts.push(t('workflow.dynamic.skipped', '{count} skipped', { count: count('skipped') }));
  return parts.join(' · ');
}

export function activitySummary(runs: DynamicWorkflowRun[], t: Translate): string {
  if (!runs.length) return t('workflow.dynamic.appears', 'Workflows appear here when Po starts them.');
  return t('workflow.dynamic.summary', '{running} running · {finished} finished', {
    running: runs.filter((run) => run.status === 'running').length,
    finished: runs.filter((run) => run.status !== 'running' && run.status !== 'pending').length,
  });
}

/** One line for the dynamic workflows a workflow step's agent started, e.g. `2 dynamic runs · 1 failed`. */
export function stepRunsSummary(runs: readonly DynamicWorkflowRun[], t: Translate): { text: string; failed: number } {
  const running = runs.filter((run) => run.status === 'running').length;
  const failed = runs.filter((run) => run.status === 'failed').length;
  const parts = [
    runs.length === 1
      ? t('workflow.dynamic.runs.one', '{count} dynamic run', { count: runs.length })
      : t('workflow.dynamic.runs.many', '{count} dynamic runs', { count: runs.length }),
  ];
  if (running) parts.push(t('workflow.dynamic.running', '{count} running', { count: running }));
  return { text: parts.join(' · '), failed };
}

export function workflowDuration(startedAt?: number, finishedAt?: number, now = 0, t?: Translate): string {
  if (startedAt === undefined) return t?.('workflow.artifacts.pending', 'Not started') ?? 'Not started';
  const seconds = Math.max(0, Math.floor(((finishedAt ?? now) - startedAt) / 1000));
  if (seconds < 60) return t?.('workflow.duration.seconds', '{seconds}s', { seconds }) ?? `${seconds}s`;
  return (
    t?.('workflow.duration.minutesSeconds', '{minutes}m {seconds}s', {
      minutes: Math.floor(seconds / 60),
      seconds: seconds % 60,
    }) ?? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  );
}

export interface DynamicWorkflowViewProps {
  runs: DynamicWorkflowRun[];
  unlinkedAgents?: DynamicWorkflowAgent[];
  now?: number;
  connected?: boolean;
  defaultExpandedKeys?: string[];
  onOpenAgent: (runId: string, session?: true) => void;
}

export interface DynamicWorkflowActivityProps {
  runs: DynamicWorkflowRun[];
  unlinkedAgents?: DynamicWorkflowAgent[];
  connected?: boolean;
  onOpen: () => void;
}

export const MAX_GRAPH_ITEM_CELLS = 24;

export const statusDot = (status: DynamicWorkflowStatus) =>
  status === 'completed' ? 'green' : status === 'running' ? 'yellow' : status === 'failed' ? 'red' : 'neutral';

export function activityCounts(run: DynamicWorkflowRun) {
  // Root rows describe direct steps, not foreach items.
  const groups = run.groups.filter((group) => group.concurrency !== undefined);
  const total = groups.reduce((sum, group) => sum + group.total, 0);
  const count = (status: DynamicWorkflowStatus) => groups.reduce((sum, group) => sum + group.counts[status], 0);
  return { total, running: count('running'), done: count('completed'), failed: count('failed') };
}

export interface WorkflowGraphNode {
  id: string;
  parentId?: string;
  position: { x: number; y: number };
  width: number;
  height: number;
  data: {
    label: string;
    kind: DynamicWorkflowShape['kind'];
    status: DynamicWorkflowStatus;
    phase?: DynamicWorkflowPhase;
    group?: DynamicWorkflowGroup;
  };
}
export interface WorkflowGraphEdge {
  id: string;
  source: string;
  target: string;
  status: DynamicWorkflowStatus;
}

/** DOM-free series-parallel layout. All child coordinates are relative to their foreach parent. */
export function workflowGraph(run: DynamicWorkflowRun, t?: Translate) {
  type Box = {
    nodes: WorkflowGraphNode[];
    edges: WorkflowGraphEdge[];
    width: number;
    height: number;
    entry: string[];
    exit: string[];
  };
  const edge = (source: string, target: string, nodes: WorkflowGraphNode[]): WorkflowGraphEdge => ({
    id: `${source}->${target}`,
    source,
    target,
    status: nodes.find((node) => node.id === target)?.data.status ?? 'pending',
  });
  const aggregate = (statuses: DynamicWorkflowStatus[]): DynamicWorkflowStatus =>
    statuses.includes('running')
      ? 'running'
      : statuses.includes('failed')
        ? 'failed'
        : statuses.length &&
            statuses.some((status) => status === 'completed') &&
            statuses.every((status) => status === 'completed' || status === 'skipped')
          ? 'completed'
          : statuses.includes('stopped')
            ? 'stopped'
            : statuses.length && statuses.every((status) => status === 'skipped')
              ? 'skipped'
              : 'pending';
  const layout = (shape: DynamicWorkflowShape, item?: DynamicWorkflowItem, parentId?: string): Box => {
    const id = `${parentId ?? run.key}:${shape.key}`;
    if (shape.kind === 'step') {
      const phase = item?.phases.find((phase) => phase.key === shape.key);
      return {
        nodes: [
          {
            id,
            parentId,
            position: { x: 0, y: 0 },
            width: 200,
            height: phase?.error ? 88 : 64,
            data: { label: shape.label, kind: shape.kind, status: phase?.status ?? 'pending', phase },
          },
        ],
        edges: [],
        width: 200,
        height: phase?.error ? 88 : 64,
        entry: [id],
        exit: [id],
      };
    }
    if (shape.kind === 'foreach') {
      const group = run.groups.find((group) =>
        item ? group.key === `${item.key}/${shape.key}` : group.key.endsWith(`/${shape.key}`),
      );
      const representative = group?.items.find((row) => row.status === 'running') ?? group?.items[0];
      const inner = combine(
        shape.children.map((child) => layout(child, representative, id)),
        false,
      );
      const width = Math.max(360, inner.width + 48);
      const cellRows = Math.ceil(Math.min(group?.items.length ?? 0, MAX_GRAPH_ITEM_CELLS) / 8);
      const height = inner.height + 112 + cellRows * 40 + (group && group.total > MAX_GRAPH_ITEM_CELLS ? 32 : 0);
      const status = group
        ? aggregate(
            Object.entries(group.counts)
              .filter(([, count]) => count > 0)
              .map(([status]) => status as DynamicWorkflowStatus),
          )
        : 'pending';
      const node: WorkflowGraphNode = {
        id,
        parentId,
        position: { x: 0, y: 0 },
        width,
        height,
        data: { label: shape.label, kind: shape.kind, status, group },
      };
      inner.nodes.forEach((node) => {
        if (node.parentId === id) {
          node.position.x += (width - inner.width) / 2;
          node.position.y += 72;
        }
      });
      return { nodes: [node, ...inner.nodes], edges: inner.edges, width, height, entry: [id], exit: [id] };
    }
    const children = shape.children.map((child) => layout(child, item, parentId));
    const box = combine(children, shape.kind !== 'sequence');
    if (shape.kind !== 'branch') return box;
    box.nodes.forEach((node) => {
      if (node.parentId === parentId) node.position.y += 144;
    });
    const status = aggregate(
      children.flatMap((child) =>
        child.nodes.filter((node) => node.parentId === parentId).map((node) => node.data.status),
      ),
    );
    const node: WorkflowGraphNode = {
      id,
      parentId,
      position: { x: (box.width - 160) / 2, y: 0 },
      width: 160,
      height: 96,
      data: { label: t?.('workflow.extra.branch', 'Branch') ?? 'Branch', kind: 'branch', status },
    };
    box.edges.push(...box.entry.map((target) => edge(id, target, box.nodes)));
    return { ...box, nodes: [node, ...box.nodes], height: box.height + 144, entry: [id] };
  };
  function combine(boxes: Box[], horizontal: boolean): Box {
    const width = horizontal
      ? boxes.reduce((sum, box) => sum + box.width, 0) + Math.max(0, boxes.length - 1) * 48
      : Math.max(200, ...boxes.map((box) => box.width));
    const nodes: WorkflowGraphNode[] = [],
      edges: WorkflowGraphEdge[] = [];
    let offset = 0;
    boxes.forEach((box, index) => {
      const roots = new Set(box.nodes.map((node) => node.id));
      box.nodes.forEach((node) => {
        if (!node.parentId || !roots.has(node.parentId)) {
          node.position.x += horizontal ? offset : (width - box.width) / 2;
          node.position.y += horizontal ? 0 : offset;
        }
      });
      nodes.push(...box.nodes);
      edges.push(...box.edges);
      if (!horizontal && index)
        for (const source of boxes[index - 1].exit)
          for (const target of box.entry) edges.push(edge(source, target, box.nodes));
      offset += (horizontal ? box.width : box.height) + 48;
    });
    return {
      nodes,
      edges,
      width,
      height: horizontal ? Math.max(0, ...boxes.map((box) => box.height)) : Math.max(0, offset - 48),
      entry: horizontal ? boxes.flatMap((box) => box.entry) : (boxes[0]?.entry ?? []),
      exit: horizontal ? boxes.flatMap((box) => box.exit) : (boxes.at(-1)?.exit ?? []),
    };
  }
  const root = run.groups
    .flatMap((group) => group.items)
    .find((item) =>
      item.phases.some((phase) => {
        const direct = (shape: DynamicWorkflowShape): boolean =>
          shape.kind === 'foreach' ? false : shape.key === phase.key || shape.children.some(direct);
        return direct(run.shape);
      }),
    );
  return layout(run.shape, root);
}
