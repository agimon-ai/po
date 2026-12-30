import { describe, expect, it } from 'vitest';

import {
  clampZoom,
  dragTo,
  fitViewport,
  isCompact,
  MAX_ZOOM,
  MIN_ZOOM,
  nudge,
  OPEN_ZOOM,
  openViewport,
  pinchFocusPoint,
  toBoard,
  toScreen,
  zoomAround,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasSpatial';

const phone = { width: 390, height: 600 };
const card = (x: number, y = 0) => ({ type: 'frame', position: { x, y } });

describe('canvasSpatial', () => {
  it('clamps zoom to the 0.25x to 2.5x range', () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(9)).toBe(MAX_ZOOM);
    expect(clampZoom(1.2)).toBe(1.2);
  });

  it('maps screen and board points as inverses', () => {
    const viewport = { x: 40, y: -12, zoom: 0.8 };
    const point = { x: 123, y: 456 };
    const back = toBoard(viewport, toScreen(viewport, point));
    expect(back.x).toBeCloseTo(point.x);
    expect(back.y).toBeCloseTo(point.y);
  });

  it('fits a small group centred across, pinned to the top, without enlarging past 1x', () => {
    const viewport = fitViewport({ x: 0, y: 0, width: 280, height: 200 }, phone);
    expect(viewport.zoom).toBe(1);
    expect(toScreen(viewport, { x: 140, y: 0 })).toEqual({ x: 195, y: 24 });
  });

  it('opens a wide group at a readable zoom from its first card', () => {
    const viewport = openViewport([card(0), card(320), card(640), card(960)], phone);
    expect(viewport.zoom).toBe(OPEN_ZOOM);
    expect(toScreen(viewport, { x: 0, y: 0 }).x).toBe(24);
  });

  it('places the live midpoint in stage coordinates or falls back to its centre', () => {
    const a = { x: 70, y: 180 };
    const b = { x: 290, y: 240 };
    expect(pinchFocusPoint(a, b, { x: 20, y: 90 }, phone)).toEqual({ x: 160, y: 120 });
    expect(pinchFocusPoint(a, b, undefined, phone)).toEqual({ x: 195, y: 300 });
    expect(pinchFocusPoint(a, b, { x: NaN, y: 90 }, phone)).toEqual({ x: 195, y: 300 });
  });

  it('keeps the focus point fixed while zooming', () => {
    const viewport = { x: 10, y: 20, zoom: 1 };
    const focus = { x: 200, y: 300 };
    const zoomed = zoomAround(viewport, 2, focus);
    expect(zoomed.zoom).toBe(2);
    expect(toScreen(zoomed, toBoard(viewport, focus))).toEqual(focus);
  });

  it('switches to compact cards below 0.55x', () => {
    expect(isCompact(0.5)).toBe(true);
    expect(isCompact(0.7)).toBe(false);
  });

  it('nudges and drags in board units', () => {
    expect(nudge({ x: 0, y: 0 }, 'left')).toEqual({ x: -20, y: 0 });
    expect(nudge({ x: 0, y: 0 }, 'down')).toEqual({ x: 0, y: 20 });
    expect(dragTo({ x: 100, y: 100 }, { x: 50, y: -25 }, 0.5)).toEqual({ x: 200, y: 50 });
  });
});
