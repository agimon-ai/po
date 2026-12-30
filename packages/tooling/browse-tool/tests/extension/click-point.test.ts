import { describe, expect, it } from 'vitest';

import { parseClickPosition, resolveClickPoint } from '../../src/extension/content/click-point';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

function toRect(box: Box): DOMRect {
  return {
    ...box,
    x: box.left,
    y: box.top,
    right: box.left + box.width,
    bottom: box.top + box.height,
    toJSON: () => box,
  };
}

function boxContains(box: Box, x: number, y: number): boolean {
  return x >= box.left && x <= box.left + box.width && y >= box.top && y <= box.top + box.height;
}

function createInlineLink(lines: Box[]) {
  const left = Math.min(...lines.map((line) => line.left));
  const top = Math.min(...lines.map((line) => line.top));
  const right = Math.max(...lines.map((line) => line.left + line.width));
  const bottom = Math.max(...lines.map((line) => line.top + line.height));
  const child = {} as Element;
  const link = {
    getBoundingClientRect: () => toRect({ left, top, width: right - left, height: bottom - top }),
    getClientRects: () => lines.map(toRect),
    contains: (other: Element | null) => other === child,
  } as unknown as Element;
  const paragraph = {} as Element;
  const hitTest = (x: number, y: number): Element | null =>
    lines.some((line) => boxContains(line, x, y)) ? link : paragraph;
  return { link, child, paragraph, hitTest };
}

describe('resolveClickPoint', () => {
  it('keeps the bounding-box center when it hits the element', () => {
    const { link, hitTest } = createInlineLink([{ left: 10, top: 20, width: 100, height: 20 }]);

    expect(resolveClickPoint(link, hitTest)).toEqual({ x: 60, y: 30 });
  });

  it('uses the first line box that hit-tests to a wrapped link', () => {
    const { link, hitTest } = createInlineLink([
      { left: 300, top: 100, width: 200, height: 20 },
      { left: 0, top: 124, width: 120, height: 20 },
    ]);

    expect(resolveClickPoint(link, hitTest)).toEqual({ x: 400, y: 110 });
  });

  it('accepts a hit on a descendant of the element', () => {
    const { link, child } = createInlineLink([
      { left: 300, top: 100, width: 200, height: 20 },
      { left: 0, top: 124, width: 120, height: 20 },
    ]);
    const hitTest = (_x: number, y: number): Element | null => (y < 120 ? child : null);

    expect(resolveClickPoint(link, hitTest)).toEqual({ x: 400, y: 110 });
  });

  it('skips empty line boxes', () => {
    const { link, hitTest } = createInlineLink([
      { left: 300, top: 100, width: 0, height: 20 },
      { left: 0, top: 124, width: 120, height: 20 },
    ]);

    expect(resolveClickPoint(link, hitTest)).toEqual({ x: 60, y: 134 });
  });

  it('falls back to the bounding-box center when no point hits the element', () => {
    const { link, paragraph } = createInlineLink([
      { left: 300, top: 100, width: 200, height: 20 },
      { left: 0, top: 124, width: 120, height: 20 },
    ]);

    expect(resolveClickPoint(link, () => paragraph)).toEqual({ x: 250, y: 122 });
  });

  it('offsets an explicit position from the element top-left corner', () => {
    const { link, hitTest } = createInlineLink([
      { left: 300, top: 100, width: 200, height: 20 },
      { left: 0, top: 124, width: 120, height: 20 },
    ]);

    expect(resolveClickPoint(link, hitTest, { x: 5, y: 30 })).toEqual({ x: 5, y: 130 });
  });
});

describe('parseClickPosition', () => {
  it('accepts finite x and y numbers', () => {
    expect(parseClickPosition({ x: 4, y: 8 })).toEqual({ x: 4, y: 8 });
  });

  it.each([undefined, null, 'x', { x: 1 }, { x: '1', y: 2 }, { x: Number.NaN, y: 2 }])('rejects %j', (value) => {
    expect(parseClickPosition(value)).toBeUndefined();
  });
});
