import { describe, expect, it } from 'vitest';

import {
  appendAuthorStrokePoint,
  authorStrokeBounds,
  authorAnnotationStroke,
  normalizedAuthorRectangle,
  validAuthorStroke,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorRegions';

describe('source-normalized Author rectangles', () => {
  const bounds = { left: 100, top: 50, right: 500, bottom: 250 };
  it('handles reverse drags and CSS scaling', () => {
    expect(normalizedAuthorRectangle(bounds, { left: 400, top: 200, right: 200, bottom: 100 })).toEqual({
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
    });
  });
  it('clips to media edges', () => {
    expect(normalizedAuthorRectangle(bounds, { left: 0, top: 0, right: 600, bottom: 300 })).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
  });
  it('bounds straight feedback strokes without losing their source location', () => {
    const points = [
      { x: 0.25, y: 0.4 },
      { x: 0.75, y: 0.4 },
    ];
    expect(authorStrokeBounds(points)).toEqual({ x: 0.25, y: 0.4, width: 0.5, height: 0.001 });
    expect(
      validAuthorStroke([
        { x: 0, y: 0 },
        { x: Infinity, y: 1 },
      ]),
    ).toBe(false);
    expect(validAuthorStroke(Array.from({ length: 129 }, () => ({ x: 0, y: 0 })))).toBe(false);
    expect(appendAuthorStrokePoint(points, { x: 10, y: -10 }).at(-1)).toEqual({ x: 1, y: 0 });
  });
  it('rejects missing intersections and nonfinite coordinates', () => {
    expect(normalizedAuthorRectangle(bounds, { left: 0, top: 0, right: 10, bottom: 10 })).toBeNull();
    expect(normalizedAuthorRectangle(bounds, { left: NaN, top: 0, right: 200, bottom: 100 })).toBeNull();
  });
});

describe('canvas tool strokes', () => {
  const points = [
    { x: 0.8, y: 0.9 },
    { x: 0.2, y: 0.1 },
  ];
  it('builds closed boxes from reverse drags and rejects zero-area boxes', () => {
    const box = authorAnnotationStroke('rectangle', points, 0.75)!;
    expect(box).toHaveLength(5);
    expect(box[0]).toEqual({ x: 0.2, y: 0.1 });
    expect(box.at(-1)).toEqual(box[0]);
    expect(authorStrokeBounds(box)).toEqual({ x: 0.2, y: 0.1, width: expect.closeTo(0.6), height: 0.8 });
    expect(
      authorAnnotationStroke(
        'rectangle',
        [
          { x: 0, y: 0 },
          { x: 1, y: 0 },
        ],
        1,
      ),
    ).toBeUndefined();
  });
  it('keeps arrow heads proportional on non-square images, inside normalized bounds', () => {
    const arrow = authorAnnotationStroke(
      'arrow',
      [
        { x: 0.1, y: 0.5 },
        { x: 0.9, y: 0.5 },
      ],
      2,
    )!;
    expect(arrow).toHaveLength(5);
    expect(arrow[0]).toEqual({ x: 0.1, y: 0.5 });
    expect(arrow[1]).toEqual({ x: 0.9, y: 0.5 });
    expect(arrow[2]).toEqual({ x: 0.88, y: 0.524 });
    expect(arrow[4]).toEqual({ x: 0.88, y: 0.476 });
    expect(
      validAuthorStroke(
        authorAnnotationStroke(
          'arrow',
          [
            { x: 1, y: 1 },
            { x: 0, y: 0 },
          ],
          0.2,
        ),
      ),
    ).toBe(true);
    expect(
      authorAnnotationStroke(
        'arrow',
        [
          { x: 0, y: 0 },
          { x: 0.5, y: 0.5 },
          { x: 0, y: 0 },
        ],
        1,
      ),
    ).toBeUndefined();
  });
  it('detaches draw/highlight points and rejects malformed or oversized geometry', () => {
    const stroke = authorAnnotationStroke('highlight', points, 1)!;
    expect(stroke).toEqual(points);
    expect(stroke[0]).not.toBe(points[0]);
    expect(validAuthorStroke([null, { x: 1, y: 1 }])).toBe(false);
    for (const tool of ['draw', 'highlight', 'rectangle', 'arrow'] as const) {
      expect(
        authorAnnotationStroke(
          tool,
          [
            { x: NaN, y: 0 },
            { x: 1, y: 1 },
          ],
          1,
        ),
      ).toBeUndefined();
      expect(authorAnnotationStroke(tool, points, Infinity)).toBeUndefined();
      expect(authorAnnotationStroke(tool, points, 0)).toBeUndefined();
      expect(
        authorAnnotationStroke(
          tool,
          Array.from({ length: 129 }, (_, i) => ({ x: i / 128, y: 0.5 })),
          1,
        ),
      ).toBeUndefined();
    }
  });
});
