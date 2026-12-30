/**
 * The board shapes and pure graph rules the server namespace and the browser and phone views share. These interfaces
 * mirror the TypeBox schema in src/schemas/canvasDocument.ts, which stays the validator; tests/unit/canvasView.test.ts
 * checks the two stay assignable both ways. Browser code may import this layer and not the schemas.
 */

import {
  CANVAS_ARTIFACT_PREFIX,
  CANVAS_MAX_REFERENCE_LENGTH,
  CANVAS_SPACE_PREFIX,
  CANVAS_TEMPORARY_PREFIX,
} from '../constants/infiniteCanvas';

export type CanvasBoardEdgeKind = 'link' | 'flow' | 'sequence';

export interface CanvasBoardNodeRef {
  path?: string;
  timeSeconds?: number;
  projectPath?: string;
  storyPath?: string;
  storyExport?: string;
  previewViewport?: { width: number; height: number };
  capture?: string;
}

export interface CanvasBoardNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  size?: { width: number; height: number };
  label?: string;
  ref?: CanvasBoardNodeRef;
  text?: string;
  data?: unknown;
}

export type CanvasBoardHandleSide = 'top' | 'right' | 'bottom' | 'left';

export interface CanvasBoardEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  kind?: CanvasBoardEdgeKind;
  sourceHandle?: CanvasBoardHandleSide;
  targetHandle?: CanvasBoardHandleSide;
}

export type CanvasBoardCommentStatus = 'open' | 'asked' | 'replied' | 'resolved';

export type CanvasBoardCommentAnchor =
  | { kind: 'node'; nodeId: string }
  | { kind: 'edge'; edgeId: string }
  | { kind: 'point'; x: number; y: number; detachedFrom?: string };

export interface CanvasBoardCommentMessage {
  author: 'person' | 'po';
  body: string;
  createdAt: string;
}

export interface CanvasBoardComment {
  id: string;
  anchor: CanvasBoardCommentAnchor;
  status: CanvasBoardCommentStatus;
  messages: CanvasBoardCommentMessage[];
}

export interface CanvasBoardDocument {
  version: 1;
  title?: string;
  viewport?: { x: number; y: number; zoom: number };
  nodes: CanvasBoardNode[];
  edges: CanvasBoardEdge[];
  comments?: CanvasBoardComment[];
}

export interface CanvasBoardBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const NOTE_SIZE = { width: 220, height: 140 } as const;
const CARD_SIZE = { width: 280, height: 200 } as const;

/** The size a card draws at when the file stores none. */
export function defaultNodeSize(type: string): { width: number; height: number } {
  return type === 'note' ? NOTE_SIZE : CARD_SIZE;
}

export function nodeBox(node: Pick<CanvasBoardNode, 'type' | 'position' | 'size'>): CanvasBoardBox {
  return { ...node.position, ...(node.size ?? defaultNodeSize(node.type)) };
}

/** The box around every card, or undefined for an empty board. */
export function boardBounds(
  nodes: readonly Pick<CanvasBoardNode, 'type' | 'position' | 'size'>[],
): CanvasBoardBox | undefined {
  if (nodes.length === 0) return undefined;
  const boxes = nodes.map(nodeBox);
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  const width = Math.max(...boxes.map((box) => box.x + box.width)) - x;
  const height = Math.max(...boxes.map((box) => box.y + box.height)) - y;
  return { x, y, width, height };
}

export interface CanvasBoardPoint {
  x: number;
  y: number;
}

/** A card Po places or moves keeps this much clear space around every other card. */
const CLEARANCE = 16;
/** Free spots are searched on a grid of this pitch, ring by ring out from the start. */
const SEARCH_STEP = 40;
const SEARCH_RINGS = 12;

/** Whether two boxes touch or come closer than `margin`; a margin of 0 asks whether they truly overlap. */
export function boxesOverlap(a: CanvasBoardBox, b: CanvasBoardBox, margin = CLEARANCE): boolean {
  return (
    a.x < b.x + b.width + margin &&
    b.x < a.x + a.width + margin &&
    a.y < b.y + b.height + margin &&
    b.y < a.y + a.height + margin
  );
}

/** Grid steps on ring `ring` around the start, nearest first. */
function ringSteps(ring: number): CanvasBoardPoint[] {
  const steps: CanvasBoardPoint[] = [];
  for (let x = -ring; x <= ring; x += 1)
    for (let y = -ring; y <= ring; y += 1) if (Math.max(Math.abs(x), Math.abs(y)) === ring) steps.push({ x, y });
  return steps.sort((a, b) => a.x * a.x + a.y * a.y - (b.x * b.x + b.y * b.y));
}

/**
 * The top-left nearest `start` where a box of `size` keeps clear of every `occupied` box, searched ring by ring.
 * Undefined when the board is crowded past the search radius.
 */
export function nearestFreeSpot(
  start: CanvasBoardPoint,
  size: { width: number; height: number },
  occupied: readonly CanvasBoardBox[],
): CanvasBoardPoint | undefined {
  for (let ring = 0; ring <= SEARCH_RINGS; ring += 1) {
    for (const step of ringSteps(ring)) {
      const candidate = { x: start.x + step.x * SEARCH_STEP, y: start.y + step.y * SEARCH_STEP };
      const box = { ...candidate, width: size.width, height: size.height };
      if (!occupied.some((other) => boxesOverlap(box, other))) return candidate;
    }
  }
  return undefined;
}

type PlacedNode = Pick<CanvasBoardNode, 'id' | 'type' | 'position' | 'size'>;

/**
 * After the `fixedIds` cards changed size, move each other card that now overlaps one of them and did not before to
 * the nearest free spot, in document order, or just right of every card when the board is too crowded to search.
 * Stacks that already existed stay as they are. Answers `after` itself when nothing has to move.
 */
export function resolveNodeOverlaps<T extends PlacedNode>(
  before: readonly PlacedNode[],
  after: readonly T[],
  fixedIds: readonly string[],
): readonly T[] {
  const fixed = after.filter((node) => fixedIds.includes(node.id)).map((node) => ({ id: node.id, box: nodeBox(node) }));
  const earlier = new Map(before.map((node) => [node.id, nodeBox(node)]));
  const moving = new Set(
    after
      .filter((node) => !fixedIds.includes(node.id))
      .filter((node) => {
        const box = nodeBox(node);
        const was = earlier.get(node.id);
        return fixed.some(
          (other) =>
            boxesOverlap(box, other.box, 0) && !(was && boxesOverlap(was, earlier.get(other.id) ?? other.box, 0)),
        );
      })
      .map((node) => node.id),
  );
  if (moving.size === 0) return after;
  const occupied = after.filter((node) => !moving.has(node.id)).map(nodeBox);
  return after.map((node) => {
    if (!moving.has(node.id)) return node;
    const box = nodeBox(node);
    const position = nearestFreeSpot(node.position, box, occupied) ?? {
      x: Math.max(...occupied.map((other) => other.x + other.width)) + CLEARANCE,
      y: node.position.y,
    };
    occupied.push({ ...position, width: box.width, height: box.height });
    return { ...node, position };
  });
}
function anchor(box: CanvasBoardBox, side: CanvasBoardHandleSide): CanvasBoardPoint {
  if (side === 'left') return { x: box.x, y: box.y + box.height / 2 };
  if (side === 'right') return { x: box.x + box.width, y: box.y + box.height / 2 };
  if (side === 'top') return { x: box.x + box.width / 2, y: box.y };
  return { x: box.x + box.width / 2, y: box.y + box.height };
}

/** Same rule as FlowGraph's connectorSides, so an export or the phone draws connectors where the board does. */
function connectorSides(
  source: CanvasBoardPoint,
  target: CanvasBoardPoint,
): [CanvasBoardHandleSide, CanvasBoardHandleSide] {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  if (Math.abs(dx) > Math.abs(dy)) return dx >= 0 ? ['right', 'left'] : ['left', 'right'];
  return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
}

const horizontal = (side: CanvasBoardHandleSide) => side === 'left' || side === 'right';

/**
 * The corner points a connector passes through, from the source card's side to the target's: a straight line for a
 * sequence, else a right-angled elbow. Undefined when either card is missing.
 */
export function edgeRoute(
  edge: Pick<CanvasBoardEdge, 'source' | 'target' | 'kind' | 'sourceHandle' | 'targetHandle'>,
  boxes: ReadonlyMap<string, CanvasBoardBox>,
): CanvasBoardPoint[] | undefined {
  const from = boxes.get(edge.source);
  const to = boxes.get(edge.target);
  if (!from || !to) return undefined;
  const centre = (box: CanvasBoardBox): CanvasBoardPoint => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  const [autoSource, autoTarget] = connectorSides(centre(from), centre(to));
  const sSide = edge.sourceHandle ?? autoSource;
  const tSide = edge.targetHandle ?? autoTarget;
  const s = anchor(from, sSide);
  const t = anchor(to, tSide);
  if (edge.kind === 'sequence') return [s, t];
  if (horizontal(sSide) && horizontal(tSide)) {
    const mx = (s.x + t.x) / 2;
    return [s, { x: mx, y: s.y }, { x: mx, y: t.y }, t];
  }
  if (!horizontal(sSide) && !horizontal(tSide)) {
    const my = (s.y + t.y) / 2;
    return [s, { x: s.x, y: my }, { x: t.x, y: my }, t];
  }
  return horizontal(sSide) ? [s, { x: t.x, y: s.y }, t] : [s, { x: s.x, y: t.y }, t];
}
const baseName = (path: string): string => {
  const clean = path.replace(/^artifact:/u, '').replace(/^@space:[^/]+\//u, '');
  return clean.slice(clean.lastIndexOf('/') + 1);
};

/** The name a person reads: the label, else the story export, file name, first note line, or id. */
export function canvasNodeTitle(node: CanvasBoardNode): string {
  const label = node.label?.trim();
  if (label) return label;
  if (node.ref?.storyExport) return node.ref.storyExport;
  if (node.ref?.storyPath) return baseName(node.ref.storyPath);
  if (node.ref?.path) return baseName(node.ref.path);
  const line = node.text
    ?.split('\n')
    .find((entry) => entry.trim())
    ?.trim();
  return line || node.id;
}

/** Start a thread with its first message; answers the new thread id. */
export function addComment<T extends CanvasBoardDocument>(
  document: T,
  anchor: CanvasBoardCommentAnchor,
  message: CanvasBoardCommentMessage,
  status: CanvasBoardCommentStatus = 'open',
): { document: T; id: string } {
  const comments = document.comments ?? [];
  const taken = new Set(comments.map((comment) => comment.id));
  let index = 1;
  while (taken.has(`comment-${index}`)) index += 1;
  const id = `comment-${index}`;
  return { document: { ...document, comments: [...comments, { id, anchor, status, messages: [message] }] }, id };
}

/** Append a message to a thread, change its status, or both. Answers the document unchanged when no thread has `id`. */
export function updateComment<T extends CanvasBoardDocument>(
  document: T,
  id: string,
  change: { status?: CanvasBoardCommentStatus; message?: CanvasBoardCommentMessage },
): T {
  if (!document.comments?.some((comment) => comment.id === id)) return document;
  return {
    ...document,
    comments: document.comments.map((comment) =>
      comment.id === id
        ? {
            ...comment,
            status: change.status ?? comment.status,
            messages: change.message ? [...comment.messages, change.message] : comment.messages,
          }
        : comment,
    ),
  };
}

export function removeComment<T extends CanvasBoardDocument>(document: T, id: string): T {
  if (!document.comments?.some((comment) => comment.id === id)) return document;
  return { ...document, comments: document.comments.filter((comment) => comment.id !== id) };
}

/**
 * Call before removing cards or connectors: threads on them, or on a connector that goes with a removed card, move to
 * the board point where they hung and name what they hung on, so removing a card never deletes a conversation.
 */
export function detachComments<T extends CanvasBoardDocument>(
  document: T,
  nodeIds: readonly string[],
  edgeIds: readonly string[] = [],
): T {
  if (!document.comments?.length) return document;
  const nodes = new Map(document.nodes.map((node) => [node.id, node]));
  const removedNodes = new Set(nodeIds);
  const removedEdges = new Set(edgeIds);
  const edges = new Map(
    document.edges
      .filter((edge) => removedEdges.has(edge.id) || removedNodes.has(edge.source) || removedNodes.has(edge.target))
      .map((edge) => [edge.id, edge]),
  );
  const pointFor = (anchor: CanvasBoardCommentAnchor): CanvasBoardCommentAnchor | undefined => {
    const node = anchor.kind === 'node' && removedNodes.has(anchor.nodeId) ? nodes.get(anchor.nodeId) : undefined;
    if (node) return { kind: 'point', ...node.position, detachedFrom: node.label ?? node.id };
    const edge = anchor.kind === 'edge' ? edges.get(anchor.edgeId) : undefined;
    const [from, to] = edge ? [nodes.get(edge.source), nodes.get(edge.target)] : [];
    if (!edge || !from || !to) return undefined;
    return {
      kind: 'point',
      x: (from.position.x + to.position.x) / 2,
      y: (from.position.y + to.position.y) / 2,
      detachedFrom: edge.label ?? edge.id,
    };
  };
  if (!document.comments.some((comment) => pointFor(comment.anchor))) return document;
  return {
    ...document,
    comments: document.comments.map((comment) => {
      const anchor = pointFor(comment.anchor);
      return anchor ? { ...comment, anchor } : comment;
    }),
  };
}

/** Remove cards and every connector on them. Their threads move to board points first, so the board stays valid. */
export function removeNodes<T extends CanvasBoardDocument>(document: T, ids: readonly string[]): T {
  if (ids.length === 0) return document;
  const removed = new Set(ids);
  const detached = detachComments(document, ids);
  return {
    ...detached,
    nodes: detached.nodes.filter((node) => !removed.has(node.id)),
    edges: detached.edges.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target)),
  };
}

/**
 * Chains of `sequence` edges in board order. Each chain starts at a node no sequence edge enters, follows the first
 * unused outgoing edge, and stops before revisiting a node. Branches and cycle-closing edges become further chains, so
 * every sequence edge between two nodes appears in exactly one chain.
 */
export function sequenceChains(
  edges: readonly Pick<CanvasBoardEdge, 'id' | 'source' | 'target' | 'kind'>[],
): string[][] {
  const sequence = edges.filter((edge) => edge.kind === 'sequence');
  const entered = new Set(sequence.map((edge) => edge.target));
  const used = new Set<string>();
  const chains: string[][] = [];
  const walk = (start: string) => {
    const chain = [start];
    const seen = new Set(chain);
    for (let current = start; ;) {
      const edge = sequence.find(
        (candidate) => candidate.source === current && !used.has(candidate.id) && !seen.has(candidate.target),
      );
      if (edge === undefined) break;
      used.add(edge.id);
      chain.push(edge.target);
      seen.add(edge.target);
      current = edge.target;
    }
    if (chain.length > 1) chains.push(chain);
  };
  for (const source of new Set(sequence.map((edge) => edge.source))) if (!entered.has(source)) walk(source);
  for (const edge of sequence) if (!used.has(edge.id)) walk(edge.source);
  return chains;
}

function relativeSegmentsValid(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith('/') &&
    value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/** A plain relative path: no absolute form, traversal, backslash, NUL, or URL scheme such as `file://`. */
export function isCanvasRelativePath(value: string): boolean {
  if (value.length > CANVAS_MAX_REFERENCE_LENGTH || value.includes('\0') || value.includes('\\')) return false;
  // `C:` and every `scheme:` form are refused; artifact and space prefixes are handled by the caller.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(value)) return false;
  return relativeSegmentsValid(value);
}

/** A node reference: a workspace-relative path, `artifact:<rel>`, `temporary:<rel>`, or `@space:<id>/<rel>`. */
export function isCanvasReferencePath(value: string): boolean {
  if (value.length > CANVAS_MAX_REFERENCE_LENGTH || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith(CANVAS_ARTIFACT_PREFIX)) return isCanvasRelativePath(value.slice(CANVAS_ARTIFACT_PREFIX.length));
  if (value.startsWith(CANVAS_TEMPORARY_PREFIX))
    return isCanvasRelativePath(value.slice(CANVAS_TEMPORARY_PREFIX.length));
  if (value.startsWith(CANVAS_SPACE_PREFIX)) {
    const rest = value.slice(CANVAS_SPACE_PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) return false;
    return /^[A-Za-z0-9_-]{1,64}$/u.test(rest.slice(0, slash)) && isCanvasRelativePath(rest.slice(slash + 1));
  }
  return isCanvasRelativePath(value);
}
