import type { AuthorNormalizedPoint, AuthorNormalizedRect } from './authorViewportTypes';

export const AUTHOR_STROKE_POINT_LIMIT = 128;

/** Keep freehand evidence small and source-relative. Reject malformed geometry rather than degrading it into a crop. */
export function validAuthorStroke(value: unknown): value is readonly AuthorNormalizedPoint[] {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= AUTHOR_STROKE_POINT_LIMIT &&
    value.every(
      (point: unknown) =>
        typeof point === 'object' &&
        point !== null &&
        Number.isFinite((point as AuthorNormalizedPoint).x) &&
        Number.isFinite((point as AuthorNormalizedPoint).y) &&
        (point as AuthorNormalizedPoint).x >= 0 &&
        (point as AuthorNormalizedPoint).x <= 1 &&
        (point as AuthorNormalizedPoint).y >= 0 &&
        (point as AuthorNormalizedPoint).y <= 1,
    ) &&
    value.some((point: AuthorNormalizedPoint) => point.x !== value[0]?.x || point.y !== value[0]?.y)
  );
}

export function authorStrokeBounds(points: readonly AuthorNormalizedPoint[]): AuthorNormalizedRect | null {
  if (!validAuthorStroke(points)) return null;
  const left = Math.min(...points.map((point) => point.x));
  const top = Math.min(...points.map((point) => point.y));
  const right = Math.max(...points.map((point) => point.x));
  const bottom = Math.max(...points.map((point) => point.y));
  const x = Math.max(0, Math.min(left, 1 - 0.001));
  const y = Math.max(0, Math.min(top, 1 - 0.001));
  return {
    x,
    y,
    width: Math.min(1 - x, Math.max(right - x, 0.001)),
    height: Math.min(1 - y, Math.max(bottom - y, 0.001)),
  };
}

export function appendAuthorStrokePoint(
  points: readonly AuthorNormalizedPoint[],
  point: AuthorNormalizedPoint,
): readonly AuthorNormalizedPoint[] {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return points;
  const next = { x: Math.max(0, Math.min(1, point.x)), y: Math.max(0, Math.min(1, point.y)) };
  if (points.length >= AUTHOR_STROKE_POINT_LIMIT) return points;
  const last = points.at(-1);
  return last?.x === next.x && last.y === next.y ? points : [...points, next];
}

export interface AuthorClientRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Clamp a drag to the source element, including drags made in reverse. */
export function normalizedAuthorRectangle(
  bounds: AuthorClientRect,
  drag: AuthorClientRect,
): AuthorNormalizedRect | null {
  const width = bounds.right - bounds.left;
  const height = bounds.bottom - bounds.top;
  if (![...Object.values(bounds), ...Object.values(drag)].every(Number.isFinite) || width <= 0 || height <= 0)
    return null;
  const left = Math.max(bounds.left, Math.min(drag.left, drag.right));
  const right = Math.min(bounds.right, Math.max(drag.left, drag.right));
  const top = Math.max(bounds.top, Math.min(drag.top, drag.bottom));
  const bottom = Math.min(bounds.bottom, Math.max(drag.top, drag.bottom));
  if (right <= left || bottom <= top) return null;
  return {
    x: (left - bounds.left) / width,
    y: (top - bounds.top) / height,
    width: (right - left) / width,
    height: (bottom - top) / height,
  };
}

/** Shapes share the existing bounded stroke contract, including reverse drags and image aspect ratios. */
export function authorAnnotationStroke(
  tool: 'draw' | 'rectangle' | 'arrow' | 'highlight',
  points: readonly AuthorNormalizedPoint[],
  aspectRatio: number,
): AuthorNormalizedPoint[] | undefined {
  if (!validAuthorStroke(points) || !Number.isFinite(aspectRatio) || aspectRatio <= 0) return undefined;
  const first = points[0]!;
  const last = points.at(-1)!;
  if (tool === 'rectangle') {
    const rect = normalizedAuthorRectangle(
      { left: 0, top: 0, right: 1, bottom: 1 },
      { left: first.x, top: first.y, right: last.x, bottom: last.y },
    );
    return rect
      ? [
          { x: rect.x, y: rect.y },
          { x: rect.x + rect.width, y: rect.y },
          { x: rect.x + rect.width, y: rect.y + rect.height },
          { x: rect.x, y: rect.y + rect.height },
          { x: rect.x, y: rect.y },
        ]
      : undefined;
  }
  if (tool !== 'arrow') return points.map((point) => ({ ...point }));
  const dx = (last.x - first.x) * aspectRatio;
  const dy = last.y - first.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return undefined;
  const head = Math.min(0.04, length / 3);
  const wing = (side: number) => ({
    x: Math.max(0, Math.min(1, last.x - (((dx + side * dy * 0.6) / length) * head) / aspectRatio)),
    y: Math.max(0, Math.min(1, last.y - ((dy - side * dx * 0.6) / length) * head)),
  });
  return [{ ...first }, { ...last }, wing(1), { ...last }, wing(-1)];
}
