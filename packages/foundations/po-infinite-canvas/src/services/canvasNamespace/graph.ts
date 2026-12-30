import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import {
  type CanvasDocument,
  type CanvasEdge,
  type CanvasEdgeKind,
  type CanvasNode,
  canvasEdgeKind,
} from '../../schemas/canvasDocument';
import {
  boardBounds,
  detachComments,
  nearestFreeSpot,
  nodeBox,
  resolveNodeOverlaps,
  sequenceChains,
  updateComment,
} from '../../types/canvasBoard';
import type { CanvasNodeInput, CanvasNodePatch, CanvasOutline } from './type';

const GAP = 40;
const GRID_COLUMNS = 4;

/** The board without layout noise, every ordered chain of `sequence` edges, and the threads still open. */
export function outlineCanvas(document: CanvasDocument): Omit<CanvasOutline, 'path' | 'sha256'> {
  return {
    nodes: document.nodes.map(({ id, type, label, ref }) => ({
      id,
      type,
      ...(label === undefined ? {} : { label }),
      ...(ref === undefined ? {} : { ref }),
    })),
    edges: document.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      ...(edge.label === undefined ? {} : { label: edge.label }),
      kind: canvasEdgeKind(edge),
    })),
    sequences: sequenceChains(document.edges),
    comments: (document.comments ?? []).filter((comment) => comment.status !== 'resolved'),
  };
}

function freshId(taken: Set<string>, prefix: string): string {
  for (let index = 1; ; index += 1) {
    const id = `${prefix}-${index}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

/** Where each of `sizes` starts when laid end to end with a gap between them. */
const offset = (sizes: readonly number[], index: number): number =>
  sizes.slice(0, index).reduce((sum, size) => sum + size + GAP, 0);

/**
 * Append nodes; those without a position go on a grid to the right of everything already on the board, each column
 * and row as large as its largest card, nudged clear of existing cards and the batch's explicitly placed ones.
 */
export function addNodes(document: CanvasDocument, inputs: readonly CanvasNodeInput[]): string[] {
  const taken = new Set(document.nodes.map((node) => node.id));
  const bounds = boardBounds(document.nodes);
  const startX = bounds ? bounds.x + bounds.width + GAP : 0;
  const top = bounds?.y ?? 0;
  const sizeOf = (input: CanvasNodeInput) => nodeBox({ ...input, position: { x: 0, y: 0 } });
  const columns: number[] = [];
  const rows: number[] = [];
  inputs
    .filter((input) => input.position === undefined)
    .forEach((input, index) => {
      const { width, height } = sizeOf(input);
      const column = index % GRID_COLUMNS;
      const row = Math.floor(index / GRID_COLUMNS);
      columns[column] = Math.max(columns[column] ?? 0, width);
      rows[row] = Math.max(rows[row] ?? 0, height);
    });
  const occupied = [
    ...document.nodes.map(nodeBox),
    ...inputs.flatMap((input) => (input.position ? [nodeBox({ ...input, position: input.position })] : [])),
  ];
  let placed = 0;
  return inputs.map((input) => {
    if (input.id !== undefined && taken.has(input.id))
      throw new CanvasFileError({ message: `Node id ${input.id} is taken.`, status: 409 });
    const id = input.id ?? freshId(taken, input.type);
    taken.add(id);
    let position = input.position;
    if (position === undefined) {
      const size = sizeOf(input);
      const slot = {
        x: startX + offset(columns, placed % GRID_COLUMNS),
        y: top + offset(rows, Math.floor(placed / GRID_COLUMNS)),
      };
      // A board crowded past the search radius puts the card just right of every occupied box.
      position = nearestFreeSpot(slot, size, occupied) ?? {
        x: Math.max(...occupied.map((box) => box.x + box.width)) + GAP,
        y: slot.y,
      };
      occupied.push({ ...position, width: size.width, height: size.height });
      placed += 1;
    }
    document.nodes.push({ ...input, id, position } as CanvasNode);
    return id;
  });
}

/** Replace the patched fields of one node; `null` removes an optional field. A size change moves cards it newly covers. */
export function updateNode(document: CanvasDocument, id: string, patch: CanvasNodePatch): void {
  const node = document.nodes.find((candidate) => candidate.id === id);
  if (node === undefined) throw new CanvasFileError({ message: `No node has id ${id}.`, status: 404 });
  const before = document.nodes.map((candidate) => ({ ...candidate }));
  const was = nodeBox(node);
  const fields = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete fields[key];
    else if (value !== undefined) fields[key] = value;
  }
  const now = nodeBox(node);
  if (now.width !== was.width || now.height !== was.height)
    document.nodes = [...resolveNodeOverlaps(before, document.nodes, [id])];
}

/** Remove nodes and every edge touching them; threads on them move to a board point. Answers the removed edge ids. */
export function removeNodes(document: CanvasDocument, ids: readonly string[]): string[] {
  const removedIds = new Set(ids);
  const missing = ids.filter((id) => !document.nodes.some((node) => node.id === id));
  if (missing.length) throw new CanvasFileError({ message: `No node has id ${missing.join(', ')}.`, status: 404 });
  const removedEdges = document.edges
    .filter((edge) => removedIds.has(edge.source) || removedIds.has(edge.target))
    .map((edge) => edge.id);
  Object.assign(document, detachComments(document, ids));
  document.nodes = document.nodes.filter((node) => !removedIds.has(node.id));
  document.edges = document.edges.filter((edge) => !removedIds.has(edge.source) && !removedIds.has(edge.target));
  return removedEdges;
}

/** Add one directed edge between existing nodes. */
export function connect(
  document: CanvasDocument,
  edge: { id?: string; source: string; target: string; label?: string; kind?: CanvasEdgeKind },
): string {
  for (const end of [edge.source, edge.target])
    if (!document.nodes.some((node) => node.id === end))
      throw new CanvasFileError({ message: `No node has id ${end}.`, status: 404 });
  const taken = new Set(document.edges.map((candidate) => candidate.id));
  if (edge.id !== undefined && taken.has(edge.id))
    throw new CanvasFileError({ message: `Edge id ${edge.id} is taken.`, status: 409 });
  const id = edge.id ?? freshId(taken, 'edge');
  document.edges.push({
    id,
    source: edge.source,
    target: edge.target,
    ...(edge.label === undefined ? {} : { label: edge.label }),
    ...(edge.kind === undefined ? {} : { kind: edge.kind }),
  });
  return id;
}

/** Remove edges by id, or every edge from `source` to `target`; answers the removed ids. */
export function disconnect(
  document: CanvasDocument,
  selector: { ids?: readonly string[]; source?: string; target?: string },
): string[] {
  const ids = selector.ids === undefined ? undefined : new Set(selector.ids);
  if (ids === undefined && (selector.source === undefined || selector.target === undefined))
    throw new CanvasFileError({ message: 'Name edge ids, or both source and target.', status: 400 });
  const matches = (edge: CanvasEdge) =>
    ids !== undefined ? ids.has(edge.id) : edge.source === selector.source && edge.target === selector.target;
  const removed = document.edges.filter(matches).map((edge) => edge.id);
  Object.assign(document, detachComments(document, [], removed));
  document.edges = document.edges.filter((edge) => !matches(edge));
  return removed;
}

/** Po answers a thread; it waits on the person again unless `resolve` closes it. */
export function replyToComment(document: CanvasDocument, id: string, body: string, resolve = false): void {
  if (!document.comments?.some((comment) => comment.id === id))
    throw new CanvasFileError({ message: `No comment has id ${id}.`, status: 404 });
  Object.assign(
    document,
    updateComment(document, id, {
      status: resolve ? 'resolved' : 'replied',
      message: { author: 'po', body, createdAt: new Date().toISOString() },
    }),
  );
}
