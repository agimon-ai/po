/**
 * Click point selection for trusted (CDP) input.
 *
 * The bounding-box center of an inline element that wraps across lines can
 * fall outside every line box, so a click there lands on the surrounding
 * block instead of the element. Prefer a point that hit-tests to the element.
 */

export interface ClickPoint {
  x: number;
  y: number;
}

export type HitTest = (x: number, y: number) => Element | null;

function centerOf(rect: DOMRect): ClickPoint {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function hitsElement(element: Element, hit: Element | null): boolean {
  return hit !== null && (hit === element || element.contains(hit));
}

/**
 * Resolve the viewport point to click for an element.
 *
 * An explicit position is an offset from the element's top-left corner,
 * matching Playwright's `position` option. Otherwise the bounding-box center
 * is used when it hits the element, then the center of the first line box
 * that does, then the bounding-box center as a last resort.
 */
export function resolveClickPoint(element: Element, hitTest: HitTest, position?: ClickPoint): ClickPoint {
  const bounds = element.getBoundingClientRect();
  if (position) {
    return { x: bounds.left + position.x, y: bounds.top + position.y };
  }

  const boundsCenter = centerOf(bounds);
  if (hitsElement(element, hitTest(boundsCenter.x, boundsCenter.y))) {
    return boundsCenter;
  }

  for (const rect of Array.from(element.getClientRects())) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    const point = centerOf(rect);
    if (hitsElement(element, hitTest(point.x, point.y))) {
      return point;
    }
  }

  return boundsCenter;
}

/**
 * Read a `{ x, y }` position from untrusted message params.
 */
export function parseClickPosition(value: unknown): ClickPoint | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { x, y } = value as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return undefined;
  }
  return { x, y };
}
