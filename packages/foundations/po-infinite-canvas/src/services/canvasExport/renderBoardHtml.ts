import { CanvasFileError } from '../../dataTypes/CanvasFileError';
import { canvasEdgeKind } from '../../schemas/canvasDocument';
import {
  boardBounds,
  canvasNodeTitle,
  edgeRoute,
  nodeBox,
  type CanvasBoardBox,
  type CanvasBoardDocument,
  type CanvasBoardEdge,
  type CanvasBoardNode,
} from '../../types/canvasBoard';
import type { CanvasExportContent, CanvasExportSelection } from './type';

/** Chromium's texture limit and a pixel budget that keeps one PNG well under the capture timeout. */
const MAX_SIDE = 8192;
const MAX_PIXELS = 32_000_000;
const CORNER_RADIUS = 8;

interface Point {
  x: number;
  y: number;
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`);

const boxesOverlap = (a: CanvasBoardBox, b: CanvasBoardBox): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Which cards to draw and the board rectangle to frame: an area as given, else the padded box around the cards. */
export function resolveExportSelection(
  document: CanvasBoardDocument,
  request: { area?: CanvasBoardBox; nodeIds?: readonly string[]; padding: number },
): CanvasExportSelection {
  if (request.area && request.nodeIds)
    throw new CanvasFileError({ message: 'Pass area or nodeIds, not both.', status: 400 });
  if (request.area) {
    if (request.area.width <= 0 || request.area.height <= 0)
      throw new CanvasFileError({ message: 'The area needs a positive width and height.', status: 400 });
    const area = request.area;
    return { nodes: document.nodes.filter((node) => boxesOverlap(nodeBox(node), area)), bounds: area };
  }
  let nodes = document.nodes;
  if (request.nodeIds) {
    const byId = new Map(document.nodes.map((node) => [node.id, node]));
    const missing = request.nodeIds.filter((id) => !byId.has(id));
    if (missing.length)
      throw new CanvasFileError({ message: `No node has the id ${missing.join(', ')}.`, status: 400 });
    nodes = [...new Set(request.nodeIds)].map((id) => byId.get(id)!);
  }
  const box = boardBounds(nodes);
  if (box === undefined) throw new CanvasFileError({ message: 'The board has no cards to export.', status: 400 });
  const pad = request.padding;
  return {
    nodes,
    bounds: { x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad },
  };
}

/** The requested scale, lowered until the image fits the side and pixel limits. */
export function fitScale(bounds: CanvasBoardBox, scale: number): number {
  return Math.min(
    scale,
    MAX_SIDE / bounds.width,
    MAX_SIDE / bounds.height,
    Math.sqrt(MAX_PIXELS / (bounds.width * bounds.height)),
  );
}

/** An SVG path through the points with each corner rounded. */
function roundedPath(points: readonly Point[]): string {
  const [first, ...rest] = points;
  let path = `M${first!.x},${first!.y}`;
  for (let index = 0; index < rest.length; index += 1) {
    const corner = rest[index]!;
    const next = rest[index + 1];
    if (next === undefined) {
      path += ` L${corner.x},${corner.y}`;
      break;
    }
    const previous = points[index]!;
    const radius = Math.min(
      CORNER_RADIUS,
      Math.hypot(corner.x - previous.x, corner.y - previous.y) / 2,
      Math.hypot(next.x - corner.x, next.y - corner.y) / 2,
    );
    const toward = (from: Point, to: Point): Point => {
      const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
      return { x: from.x + ((to.x - from.x) / length) * radius, y: from.y + ((to.y - from.y) / length) * radius };
    };
    const enter = toward(corner, previous);
    const leave = toward(corner, next);
    path += ` L${enter.x},${enter.y} Q${corner.x},${corner.y} ${leave.x},${leave.y}`;
  }
  return path;
}

function edgeMarkup(
  edge: CanvasBoardEdge,
  boxes: ReadonlyMap<string, CanvasBoardBox>,
): { path: string; label: string } {
  const points = edgeRoute(edge, boxes)!;
  // A link is dashed and a flow solid, as on the board.
  const dashed = canvasEdgeKind(edge) === 'link' ? ' class="link"' : '';
  const path = `<path${dashed} d="${roundedPath(points)}" marker-end="url(#arrow)"/>`;
  if (!edge.label) return { path, label: '' };
  // The label sits on the middle of the path's middle segment, as React Flow places it.
  const middle = Math.floor((points.length - 1) / 2);
  const a = points[middle]!;
  const b = points[middle + 1]!;
  return {
    path,
    label: `<div class="label" style="left:${(a.x + b.x) / 2}px;top:${(a.y + b.y) / 2}px">${escapeHtml(edge.label)}</div>`,
  };
}

export const isHtmlCard = (node: CanvasBoardNode): boolean =>
  node.type !== 'note' && node.type !== 'story' && /\.html?$/iu.test(node.ref?.path ?? '');

function refCaption(node: CanvasBoardNode): string {
  if (node.ref?.storyPath)
    return node.ref.storyExport ? `${node.ref.storyPath} > ${node.ref.storyExport}` : node.ref.storyPath;
  return node.ref?.path ?? node.type;
}

function nodeMarkup(node: CanvasBoardNode, content: CanvasExportContent | undefined): string {
  const box = nodeBox(node);
  const place = `left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px`;
  if (node.type === 'note')
    return `<div class="note" style="${place}">${escapeHtml(node.text ?? canvasNodeTitle(node))}</div>`;
  const html = isHtmlCard(node);
  const caption = html && content?.image ? 'Saved HTML capture: ' + refCaption(node) : refCaption(node);
  const body = content?.image
    ? `<img alt="" src="${escapeHtml(content.image)}">`
    : `<p>${escapeHtml(content?.text ?? (html ? 'HTML capture unavailable' : node.type))}</p>`;
  return (
    `<div class="card" style="${place}"><header>${escapeHtml(canvasNodeTitle(node))}</header>` +
    `<div class="body">${body}</div><footer>${escapeHtml(caption)}</footer></div>`
  );
}

const STYLE = `
* { box-sizing: border-box; margin: 0; }
html, body { background: var(--po-bg); font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
#root { position: relative; overflow: hidden; background: var(--po-bg); }
.board { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
svg { position: absolute; overflow: visible; left: 0; top: 0; }
svg path { fill: none; stroke: var(--po-dim); stroke-width: 1.5; }
svg path.link { stroke-dasharray: 5 5; }
#arrow path { fill: var(--po-dim); stroke: none; }
.note, .card { position: absolute; border-radius: 6px; overflow: hidden; }
.note { background: var(--po-tint-yellow); color: var(--po-hi); padding: 12px; font-size: 16px; line-height: 1.375; white-space: pre-wrap; }
.card { display: flex; flex-direction: column; background: var(--po-panel); border: 1px solid var(--po-border-soft); color: var(--po-text); }
.card header { height: 32px; flex: none; padding: 0 10px; border-bottom: 1px solid var(--po-border-soft); font-size: 13px; font-weight: 600; line-height: 31px; color: var(--po-hi); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.card .body { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; background: var(--po-deep); }
.card .body img { width: 100%; height: 100%; object-fit: contain; }
.card .body p { padding: 12px; font-size: 12px; color: var(--po-dim); white-space: pre-wrap; overflow: hidden; max-height: 100%; }
.card footer { height: 24px; flex: none; padding: 0 10px; border-top: 1px solid var(--po-border-soft); font-size: 11px; line-height: 23px; color: var(--po-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.label { position: absolute; transform: translate(-50%, -50%); padding: 3px 8px; border-radius: 10px; background: var(--po-panel); border: 1px solid var(--po-border); color: var(--po-text); font-size: 11px; white-space: nowrap; }
`;

/**
 * One self-contained page that draws the selection at `scale`: no script, no network (the CSP allows only inline
 * styles and data: images), every board string escaped. The page is `width` by `height` CSS pixels.
 */
export function renderBoardHtml(input: {
  document: CanvasBoardDocument;
  selection: CanvasExportSelection;
  scale: number;
  themeCss: string;
  content: ReadonlyMap<string, CanvasExportContent>;
}): { html: string; width: number; height: number } {
  const { bounds, nodes } = input.selection;
  const width = Math.max(1, Math.round(bounds.width * input.scale));
  const height = Math.max(1, Math.round(bounds.height * input.scale));
  const boxes = new Map(nodes.map((node) => [node.id, nodeBox(node)]));
  const edges = input.document.edges
    .filter((edge) => edge.source !== edge.target && boxes.has(edge.source) && boxes.has(edge.target))
    .map((edge) => edgeMarkup(edge, boxes));
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>${input.themeCss}${STYLE}</style></head><body>
<div id="root" style="width:${width}px;height:${height}px"><div class="board" style="transform:scale(${input.scale}) translate(${-bounds.x}px,${-bounds.y}px)">
<svg width="1" height="1"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>${edges.map((edge) => edge.path).join('')}</svg>
${nodes.map((node) => nodeMarkup(node, input.content.get(node.id))).join('\n')}
${edges.map((edge) => edge.label).join('')}
</div></div></body></html>`;
  return { html, width, height };
}
