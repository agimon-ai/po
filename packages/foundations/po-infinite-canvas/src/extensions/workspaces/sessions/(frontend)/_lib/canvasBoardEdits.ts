import {
  CANVAS_ARTIFACT_PREFIX,
  CANVAS_FILE_SUFFIX,
  CANVAS_MAX_NOTE_LENGTH,
  CANVAS_TEMPORARY_PREFIX,
} from '../../../../../constants/infiniteCanvas';
import {
  boardBounds,
  type CanvasBoardComment,
  type CanvasBoardDocument,
  type CanvasBoardEdge,
  type CanvasBoardNode,
  type CanvasBoardNodeRef,
  defaultNodeSize,
  detachComments,
  nearestFreeSpot,
  nodeBox,
  resolveNodeOverlaps,
} from '../../../../../types/canvasBoard';
/**
 * Board edits the web canvas makes that the shared relationship model does not
 * cover: placing a new card, and reading where the person is looking.
 *
 * DESIGN PATTERNS:
 * - Pure and immutable, like canvasView: each edit answers a new document.
 */

/** The node types the tool rail adds. */
export type CanvasAddableType = 'artifact' | 'story' | 'frame' | 'note';

/** The board a missing file opens as, titled from its file name; the first edit creates the file. */
export function emptyBoard(path: string): CanvasBoardDocument {
  const unprefixed = path.startsWith(CANVAS_ARTIFACT_PREFIX)
    ? path.slice(CANVAS_ARTIFACT_PREFIX.length)
    : path.startsWith(CANVAS_TEMPORARY_PREFIX)
      ? path.slice(CANVAS_TEMPORARY_PREFIX.length)
      : path;
  const name = unprefixed.split('/').at(-1) ?? unprefixed;
  const title = name.endsWith(CANVAS_FILE_SUFFIX) ? name.slice(0, -CANVAS_FILE_SUFFIX.length) : name;
  return { version: 1, ...(title ? { title } : {}), nodes: [], edges: [] };
}

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasSize {
  width: number;
  height: number;
}

/** A fresh note's text, selected when its editor opens so typing replaces it. */
export const NEW_NOTE_TEXT = 'New note';
const TRANSFORM = /translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\(\s*([\d.]+)\s*\)/u;

/**
 * The board point under screen offset (`x`, `y`) inside the canvas, read from the
 * viewport transform (`translate(x px, y px) scale(z)`). Undefined when the
 * transform is not drawn yet.
 */
export function viewportPoint(transform: string, x: number, y: number): CanvasPoint | undefined {
  const match = TRANSFORM.exec(transform);
  if (!match) return undefined;
  const [panX, panY, zoom] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!Number.isFinite(panX) || !Number.isFinite(panY) || !(zoom > 0)) return undefined;
  return { x: (x - panX) / zoom, y: (y - panY) / zoom };
}

/** The board point at the centre of what is on screen. */
export function viewportCentre(transform: string, width: number, height: number): CanvasPoint | undefined {
  return viewportPoint(transform, width / 2, height / 2);
}

/** The middle of every card, for when the viewport cannot be read. */
export function boardCentre(document: CanvasBoardDocument): CanvasPoint {
  const box = boardBounds(document.nodes);
  return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : { x: 0, y: 0 };
}

function freshId(document: CanvasBoardDocument, prefix: string): string {
  const taken = new Set(document.nodes.map((node) => node.id));
  let index = 1;
  while (taken.has(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

export interface CanvasNewNode {
  type: CanvasAddableType;
  label?: string;
  text?: string;
  ref?: CanvasBoardNodeRef;
}

type Box = CanvasPoint & CanvasSize;

/** Add a card centred on `centre`, or at the nearest spot that keeps clear of every card already there. */
export function addCanvasNode(
  document: CanvasBoardDocument,
  input: CanvasNewNode,
  centre: CanvasPoint,
): { document: CanvasBoardDocument; id: string } {
  const size = defaultNodeSize(input.type);
  const start = { x: Math.round(centre.x - size.width / 2), y: Math.round(centre.y - size.height / 2) };
  // ponytail: a board crowded past the search radius stacks the card on the centre; widen the search if that bites.
  const position = nearestFreeSpot(start, size, document.nodes.map(nodeBox)) ?? start;
  const id = freshId(document, input.type);
  const label = input.label?.trim();
  const node: CanvasBoardNode = {
    id,
    type: input.type,
    position,
    // A reference card draws at the default size until Fit to preview sizes it to its media.
    ...(input.ref === undefined ? { size } : {}),
    ...(label ? { label } : {}),
    ...(input.text === undefined ? {} : { text: input.text }),
    ...(input.ref === undefined ? {} : { ref: input.ref }),
  };
  return { document: { ...document, nodes: [...document.nodes, node] }, id };
}

/** Set a note's text, capped at the file's limit. Blank or unchanged text answers the same document: nothing to save. */
export function setNoteText(document: CanvasBoardDocument, nodeId: string, text: string): CanvasBoardDocument {
  const capped = text.slice(0, CANVAS_MAX_NOTE_LENGTH);
  const node = document.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined || capped.trim() === '' || capped === node.text) return document;
  return {
    ...document,
    nodes: document.nodes.map((candidate) => (candidate.id === nodeId ? { ...candidate, text: capped } : candidate)),
  };
}

/** One card's new size, and its new top-left when a corner drag moved it. An undefined size restores the default. */
export interface CanvasNodeResize {
  id: string;
  size: CanvasBoardNode['size'];
  media?: boolean;
  position?: CanvasBoardNode['position'];
}

/**
 * Apply size changes, then move any other card a change newly covers to the nearest free spot.
 * Answers the same document when nothing changed: nothing to save, no undo step.
 */
export function resizeCanvasNodes(
  document: CanvasBoardDocument,
  changes: readonly CanvasNodeResize[],
): CanvasBoardDocument {
  let changed = false;
  const resized: string[] = [];
  const nodes = document.nodes.map((node) => {
    const change = changes.find((entry) => entry.id === node.id);
    if (!change) return node;
    let position = change.position ?? node.position;
    let size = change.size;
    if (size && change.media) {
      const minimum = cardChromeHeight(node) + FIT_MIN_HEIGHT;
      if (size.height < minimum) {
        // A top-edge drag keeps the opposite edge fixed, even at the minimum.
        if (position.y !== node.position.y) position = { ...position, y: position.y + size.height - minimum };
        size = { ...size, height: minimum };
      }
    }
    const sameSize = node.size?.width === size?.width && node.size?.height === size?.height;
    if (sameSize && position.x === node.position.x && position.y === node.position.y) return node;
    changed = true;
    const { size: _size, ...rest } = node;
    const next = { ...rest, position, ...(size ? { size } : {}) };
    const was = nodeBox(node);
    const now = nodeBox(next);
    // Only a card that grew or shrank pushes neighbours; a reported position alone just moves it.
    if (was.width !== now.width || was.height !== now.height) resized.push(node.id);
    return next;
  });
  if (!changed) return document;
  return resized.length
    ? { ...document, nodes: [...resolveNodeOverlaps(document.nodes, nodes, resized)] }
    : { ...document, nodes };
}

/** Set an explicit card size, or restore its type's default without changing its position. */
export function resizeCanvasNode(
  document: CanvasBoardDocument,
  nodeId: string,
  size: CanvasBoardNode['size'],
): CanvasBoardDocument {
  return resizeCanvasNodes(document, [{ id: nodeId, size }]);
}

/** The header and path footer CanvasNodeCard draws around a reference card's preview. */
function cardChromeHeight(node: CanvasBoardNode): number {
  return node.ref?.path || node.ref?.storyPath ? 56 : 32;
}

/** Below this width the header actions no longer fit together. */
export const MIN_PREVIEW_WIDTH = 120;
/** A fitted preview stays between these heights; past them the media shows whole inside the bound. */
const FIT_MIN_HEIGHT = 80;
const FIT_MAX_HEIGHT = 640;

/** Fit at the current usable width, refusing stale media if the reference has changed. */
export function fitCanvasNodeToMedia(
  document: CanvasBoardDocument,
  nodeId: string,
  ref: CanvasBoardNode['ref'],
  media: CanvasSize,
): CanvasBoardDocument {
  const node = document.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined || ref === undefined) return document;
  if (JSON.stringify(node.ref) !== JSON.stringify(ref)) return document;
  if (!(Number.isFinite(media.width) && Number.isFinite(media.height) && media.width > 0 && media.height > 0))
    return document;
  const width =
    node.size && Number.isFinite(node.size.width) && node.size.width >= MIN_PREVIEW_WIDTH
      ? node.size.width
      : defaultNodeSize(node.type).width;
  const body = Math.min(FIT_MAX_HEIGHT, Math.max(FIT_MIN_HEIGHT, Math.round((width * media.height) / media.width)));
  return resizeCanvasNodes(document, [{ id: nodeId, size: { width, height: body + cardChromeHeight(node) } }]);
}

/** What undo and redo restore: the cards, connectors, and title. Threads stay live and are never rolled back. */
export type CanvasBoardSnapshot = Pick<CanvasBoardDocument, 'title' | 'nodes' | 'edges'>;

export function boardSnapshot(document: CanvasBoardDocument): CanvasBoardSnapshot {
  return { title: document.title, nodes: document.nodes, edges: document.edges };
}

/** True when an edit changed what undo tracks, so comment-only edits add no undo step. */
export function snapshotChanged(before: CanvasBoardDocument, after: CanvasBoardDocument): boolean {
  return before.title !== after.title || before.nodes !== after.nodes || before.edges !== after.edges;
}

/**
 * Restore a snapshot onto the live board. Threads on cards or connectors the snapshot lacks move to board points first,
 * so the result always passes the file's schema.
 */
export function applyBoardHistory(current: CanvasBoardDocument, snapshot: CanvasBoardSnapshot): CanvasBoardDocument {
  const nodeIds = new Set(snapshot.nodes.map((node) => node.id));
  const edgeIds = new Set(snapshot.edges.map((edge) => edge.id));
  const detached = detachComments(
    current,
    current.nodes.filter((node) => !nodeIds.has(node.id)).map((node) => node.id),
    current.edges.filter((edge) => !edgeIds.has(edge.id)).map((edge) => edge.id),
  );
  const { title: _title, ...rest } = detached;
  return {
    ...rest,
    ...(snapshot.title === undefined ? {} : { title: snapshot.title }),
    nodes: snapshot.nodes,
    edges: snapshot.edges,
  };
}
/** The file Author opens for a card: a story's file inside its project, else the referenced path. */
export function openablePath(node: CanvasBoardNode): string | undefined {
  const ref = node.ref;
  if (ref === undefined) return undefined;
  if (ref.projectPath && ref.storyPath) {
    const projectPrefix = `${ref.projectPath}/`;
    return ref.storyPath.startsWith(projectPrefix) ? ref.storyPath : `${projectPrefix}${ref.storyPath}`;
  }
  return ref.path;
}

export interface CanvasCommentPin {
  comment: CanvasBoardComment;
  /** Board point the pin centres on. */
  x: number;
  y: number;
  /** Screen pixels to shift by, so pins on one card or connector sit side by side at any zoom. */
  shift: CanvasPoint;
}

const PIN_GAP = 32;
/** Lifts a connector's pins clear of its label pill. */
const EDGE_PIN_LIFT = 24;
/** Moves a card's pins out past its top-right corner, clear of the card's own Open-in-Author button. */
const NODE_PIN_OFFSET = 20;

/**
 * Where each shown thread's pin sits: just outside a card's top-right corner, a connector's midpoint, or its board point. `box`
 * answers a card's live box, so pins follow a drag in flight. Threads whose card or connector is gone are skipped.
 */
export function commentPins(
  comments: readonly CanvasBoardComment[],
  edges: readonly CanvasBoardEdge[],
  box: (nodeId: string) => Box | undefined,
): CanvasCommentPin[] {
  const seen = new Map<string, number>();
  const next = (key: string) => {
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    return index;
  };
  return comments.flatMap((comment): CanvasCommentPin[] => {
    const anchor = comment.anchor;
    if (anchor.kind === 'point') return [{ comment, x: anchor.x, y: anchor.y, shift: { x: 0, y: 0 } }];
    if (anchor.kind === 'node') {
      const card = box(anchor.nodeId);
      if (!card) return [];
      return [
        {
          comment,
          x: card.x + card.width,
          y: card.y,
          shift: { x: NODE_PIN_OFFSET, y: next(anchor.nodeId) * PIN_GAP - NODE_PIN_OFFSET },
        },
      ];
    }
    const edge = edges.find((candidate) => candidate.id === anchor.edgeId);
    const [from, to] = edge ? [box(edge.source), box(edge.target)] : [];
    if (!from || !to) return [];
    return [
      {
        comment,
        x: (from.x + from.width / 2 + to.x + to.width / 2) / 2,
        y: (from.y + from.height / 2 + to.y + to.height / 2) / 2,
        shift: { x: next(anchor.edgeId) * PIN_GAP, y: -EDGE_PIN_LIFT },
      },
    ];
  });
}
