import {
  boardBounds,
  type CanvasBoardBox,
  type CanvasBoardNode,
  type CanvasBoardPoint,
} from '../../../../../types/canvasBoard';
/**
 * Viewport math for the phone's spatial board, free of React Native so it runs in plain tests.
 *
 * DESIGN PATTERNS:
 * - A viewport maps a board point to the screen as `point * zoom + (x, y)`.
 * - Pure: each helper answers a new value.
 */

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2.5;
/** The board opens no smaller than this, so card titles stay readable. */
export const OPEN_ZOOM = 0.7;
/** Below this cards draw as compact title-only tiles. */
export const COMPACT_ZOOM = 0.55;
/** Board units one nudge moves a card. */
export const NUDGE_STEP = 20;
const PADDING = 24;

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasScreenSize {
  width: number;
  height: number;
}

export type CanvasNudge = 'left' | 'right' | 'up' | 'down';

export const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

export const isCompact = (zoom: number): boolean => zoom < COMPACT_ZOOM;

export const toScreen = (viewport: CanvasViewport, point: CanvasBoardPoint): CanvasBoardPoint => ({
  x: point.x * viewport.zoom + viewport.x,
  y: point.y * viewport.zoom + viewport.y,
});

export const toBoard = (viewport: CanvasViewport, point: CanvasBoardPoint): CanvasBoardPoint => ({
  x: (point.x - viewport.x) / viewport.zoom,
  y: (point.y - viewport.y) / viewport.zoom,
});

/** The viewport that shows all of `box`, centred across and pinned to the top, never past `maxZoom`. */
export function fitViewport(box: CanvasBoardBox, size: CanvasScreenSize, maxZoom = 1): CanvasViewport {
  const fit = Math.min(
    (size.width - PADDING * 2) / Math.max(box.width, 1),
    (size.height - PADDING * 2) / Math.max(box.height, 1),
  );
  const zoom = clampZoom(Math.min(maxZoom, fit));
  return {
    zoom,
    x: size.width / 2 - (box.x + box.width / 2) * zoom,
    // Top-aligned so a short board reads from the top instead of floating mid-screen.
    y: PADDING - box.y * zoom,
  };
}

/**
 * Where the board opens on `nodes`, the first connected group: fitted when that stays readable, else at OPEN_ZOOM with its top-left
 * corner in view, so the person starts reading at the first card rather than a zoomed-out overview.
 */
export function openViewport(
  nodes: readonly Pick<CanvasBoardNode, 'type' | 'position' | 'size'>[],
  size: CanvasScreenSize,
): CanvasViewport {
  const box = boardBounds(nodes);
  if (!box) return { x: size.width / 2, y: size.height / 2, zoom: 1 };
  const fitted = fitViewport(box, size);
  if (fitted.zoom >= OPEN_ZOOM) return fitted;
  return { zoom: OPEN_ZOOM, x: PADDING - box.x * OPEN_ZOOM, y: PADDING * 2 - box.y * OPEN_ZOOM };
}

/** Zoom by `factor` keeping the board point under `focus` fixed on screen. */
export function pinchFocusPoint(
  a: CanvasBoardPoint,
  b: CanvasBoardPoint,
  stageOrigin: CanvasBoardPoint | undefined,
  stageSize: CanvasScreenSize,
): CanvasBoardPoint {
  if (stageOrigin) {
    const x = (a.x + b.x) / 2 - stageOrigin.x;
    const y = (a.y + b.y) / 2 - stageOrigin.y;
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  return { x: stageSize.width / 2, y: stageSize.height / 2 };
}

export function zoomAround(viewport: CanvasViewport, factor: number, focus: CanvasBoardPoint): CanvasViewport {
  const zoom = clampZoom(viewport.zoom * factor);
  const board = toBoard(viewport, focus);
  return { zoom, x: focus.x - board.x * zoom, y: focus.y - board.y * zoom };
}

/** The viewport that centres `point` at the current zoom. */
export function centreOn(viewport: CanvasViewport, point: CanvasBoardPoint, size: CanvasScreenSize): CanvasViewport {
  return { ...viewport, x: size.width / 2 - point.x * viewport.zoom, y: size.height / 2 - point.y * viewport.zoom };
}

export function nudge(position: CanvasBoardPoint, direction: CanvasNudge, step = NUDGE_STEP): CanvasBoardPoint {
  if (direction === 'left') return { x: position.x - step, y: position.y };
  if (direction === 'right') return { x: position.x + step, y: position.y };
  if (direction === 'up') return { x: position.x, y: position.y - step };
  return { x: position.x, y: position.y + step };
}

/** A drag of `delta` screen points as a board position, rounded so the file stays tidy. */
export function dragTo(position: CanvasBoardPoint, delta: CanvasBoardPoint, zoom: number): CanvasBoardPoint {
  return { x: Math.round(position.x + delta.x / zoom), y: Math.round(position.y + delta.y / zoom) };
}
