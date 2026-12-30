/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode, useLayoutEffect } from 'react';
import type { GestureResponderEvent, PressableProps, ViewProps } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ views: [] as ViewProps[], pins: [] as PressableProps[] }));
vi.mock('react-native', () => ({
  View: (props: ViewProps) => {
    if (props.onLayout) {
      calls.views.length = 0;
      calls.pins.length = 0;
    }
    calls.views.push(props);
    return createElement('div', null, props.children);
  },
  Pressable: (props: PressableProps) => {
    calls.pins.push(props);
    return createElement('div', null, props.children as ReactNode);
  },
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
vi.mock('../src/lib/fonts', () => ({ fontOf: () => 'sans' }));
vi.mock('../src/lib/haptics', () => ({ selectionTick: vi.fn() }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (factory: (theme: object) => object) =>
      factory({
        colors: { magenta: 'rose', bg: 'background' },
        fontFamily: { sans: {} },
        fontSize: { sm: 13 },
        fontWeight: { semibold: '600' },
      }),
  },
}));

import { AnnotationSurface, type AnnotationSurfaceProps } from '../src/components/AnnotationSurface';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
let root: ReturnType<typeof createRoot>;
let props: AnnotationSurfaceProps;
const event = (x: number, y: number, touches = 1) =>
  ({
    nativeEvent: { locationX: x, locationY: y, touches: Array.from({ length: touches }, () => ({})) },
  }) as unknown as GestureResponderEvent;
const responder = () => calls.views.findLast((view) => view.onResponderGrant)!;
async function render(next: Partial<AnnotationSurfaceProps> = {}) {
  props = { ...props, ...next };
  calls.views.length = 0;
  calls.pins.length = 0;
  await act(async () => root.render(createElement(AnnotationSurface, props)));
}
async function gesture(
  kind: 'onResponderGrant' | 'onResponderMove' | 'onResponderRelease' | 'onResponderTerminate' | 'onResponderStart',
  x = 0,
  y = 0,
  touches = 1,
) {
  await act(async () => {
    responder()[kind]!(event(x, y, touches));
  });
}
async function layout(width = 100, height = 200) {
  await act(async () => {
    calls.views.findLast((view) => view.onLayout)!.onLayout!({
      nativeEvent: { layout: { width, height, x: 0, y: 0 } },
    } as Parameters<NonNullable<ViewProps['onLayout']>>[0]);
  });
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  props = { children: 'content', marks: [], accessibilityLabel: 'Page' };
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
});

it('clamps controlled viewport requests and publishes Fit before passive effects', async () => {
  const onViewportChange = vi.fn();
  await render({ zoomable: true, onViewportChange });
  await layout();
  await render({ viewport: { zoom: 20, originX: -999, originY: 50 } });
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 4, originX: -300, originY: 0 });
  await render({ viewport: { zoom: 1, originX: -10, originY: -10 } });
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 1, originX: 0, originY: 0 });
});

it('publishes programmatic focus before the parent capture layout effect', async () => {
  const onViewportChange = vi.fn();
  const observed = vi.fn();
  function CaptureParent({ viewport }: Pick<AnnotationSurfaceProps, 'viewport'>) {
    useLayoutEffect(() => {
      observed(onViewportChange.mock.lastCall?.[0]);
    }, [viewport]);
    return createElement(AnnotationSurface, { ...props, zoomable: true, viewport, onViewportChange });
  }
  await act(async () => root.render(createElement(CaptureParent, {})));
  await layout();
  await act(async () =>
    root.render(createElement(CaptureParent, { viewport: { zoom: 3, originX: -40, originY: -90 } })),
  );
  expect(observed).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 3, originX: -40, originY: -90 });
});

it('anchors off-centre pinch in frame coordinates and rebases one-finger navigation without placing notes', async () => {
  const onPlace = vi.fn();
  const onDraw = vi.fn();
  const onViewportChange = vi.fn();
  await render({ zoomable: true, navigation: true, onPlace, onDraw, onViewportChange });
  await layout();
  const frame = () => calls.views.find((view) => view.onLayout)!;
  const touches = (xs: number[], y = 60) =>
    ({
      nativeEvent: {
        touches: xs.map((x) => ({
          pageX: x + 500,
          pageY: y + 900,
          locationX: x,
          locationY: y,
        })),
      },
    }) as unknown as GestureResponderEvent;
  expect(frame().onStartShouldSetResponderCapture!(touches([20]))).toBe(true);
  await act(async () => frame().onResponderGrant!(touches([10, 30])));
  await act(async () => frame().onResponderMove!(touches([0, 40])));
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 2, originX: -20, originY: -60 });
  // Lifting a finger rebases, it does not jump or become a drawing gesture.
  await act(async () => frame().onResponderEnd!(touches([20])));
  await act(async () => frame().onResponderMove!(touches([10], 50)));
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 2, originX: -30, originY: -70 });
  calls.pins[0]!.onPressIn!(event(10, 50));
  calls.pins[0]!.onPress!(event(10, 50));
  await act(async () => frame().onResponderRelease!(touches([])));
  calls.pins[0]!.onPress!(event(10, 50));
  expect(onPlace).not.toHaveBeenCalled();
  expect(onDraw).not.toHaveBeenCalled();
  const surface = calls.views.find((view) => view.accessibilityLabel === 'Page')!;
  surface.onAccessibilityAction!({ nativeEvent: { actionName: 'noteWholeImage' } } as Parameters<
    NonNullable<ViewProps['onAccessibilityAction']>
  >[0]);
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.5, y: 0.5 });
});

it('renders bounded persisted and live highlights as translucent thick rose overlays and sanitizes external geometry', async () => {
  const onViewportChange = vi.fn();
  await render({
    zoomable: true,
    viewport: { zoom: NaN, originX: Infinity, originY: NaN },
    onViewportChange,
    onDraw: vi.fn(),
    drawingHighlight: true,
    marks: [
      {
        id: 'h',
        label: '1',
        x: NaN,
        y: Infinity,
        highlight: true,
        points: [
          { x: -1, y: 0 },
          { x: 2, y: 1 },
          { x: NaN, y: 0 },
        ],
      },
    ],
  });
  await layout();
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 1, originX: 0, originY: 0 });
  const highlights = () =>
    calls.views.filter((view) => Array.isArray(view.style) && view.style.some((style) => style?.opacity === 0.3));
  expect(highlights()).toHaveLength(1);
  expect(highlights()[0].style).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ height: 16, opacity: 0.3 }),
      expect.objectContaining({ backgroundColor: 'rose' }),
    ]),
  );
  await gesture('onResponderGrant', 10, 20);
  await gesture('onResponderMove', 30, 40);
  expect(highlights()).toHaveLength(2);
  expect(calls.pins.at(-1)!.style).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ left: 0, top: 0 }),
      expect.objectContaining({ width: 44, height: 44 }),
    ]),
  );
});

it('normalizes and clamps a released stroke, keeps live rose segments, and caps long input at 128 points', async () => {
  const onDraw = vi.fn();
  const onPlace = vi.fn();
  await render({ onDraw, onPlace });
  await layout();
  // Keep a native hit-testable view as a precaution against Fabric flattening.
  expect(responder().collapsable).toBe(false);
  await gesture('onResponderGrant', -10, 300);
  await gesture('onResponderMove', 50, 100);
  expect(calls.views.some((view) => Array.isArray(view.style) && view.style[0]?.backgroundColor === 'rose')).toBe(true);
  await gesture('onResponderRelease', 200, -5);
  expect(onDraw).toHaveBeenLastCalledWith([
    { x: 0, y: 1 },
    { x: 0.5, y: 0.5 },
    { x: 1, y: 0 },
  ]);
  expect(onPlace).not.toHaveBeenCalled();
  await gesture('onResponderGrant', 0, 0);
  for (let i = 1; i < 300; i++) await gesture('onResponderMove', i / 3, i / 2);
  await gesture('onResponderRelease', 100, 200);
  const points = onDraw.mock.lastCall![0] as { x: number; y: number }[];
  expect(points).toHaveLength(128);
  expect(points[0]).toEqual({ x: 0, y: 0 });
  expect(points.at(-1)).toEqual({ x: 1, y: 1 });
  expect(points.every((point) => [point.x, point.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1))).toBe(true);
});

it('never submits taps, termination, invalid input, multiple touches, unknown layout or resized strokes', async () => {
  const onDraw = vi.fn();
  await render({ onDraw });
  await gesture('onResponderGrant', 5, 5);
  await gesture('onResponderRelease', 10, 10);
  await layout();
  await gesture('onResponderGrant', 5, 5);
  await gesture('onResponderRelease', 5, 5);
  for (const invalid of [NaN, Infinity, -Infinity]) {
    await gesture('onResponderGrant', 5, 5);
    await gesture('onResponderMove', invalid, 30);
    await gesture('onResponderRelease', 40, 40);
  }
  await gesture('onResponderGrant', 5, 5);
  await gesture('onResponderMove', 20, 20);
  await gesture('onResponderStart', 20, 20, 2);
  await gesture('onResponderRelease', 30, 30);
  await gesture('onResponderGrant', 5, 5);
  await gesture('onResponderMove', 20, 20, 2);
  await gesture('onResponderRelease', 30, 30);
  await gesture('onResponderGrant', 5, 5);
  await gesture('onResponderMove', 20, 20);
  await gesture('onResponderTerminate');
  await gesture('onResponderRelease', 30, 30);
  await gesture('onResponderGrant', 5, 5);
  await gesture('onResponderMove', 20, 20);
  await layout(200, 200);
  await gesture('onResponderRelease', 30, 30);
  expect(onDraw).not.toHaveBeenCalled();
});

it('does not take a responder in note mode, preserves placement fallback and 44pt accessible pins', async () => {
  const onPlace = vi.fn();
  const onSelectMark = vi.fn();
  await render({ onPlace, onSelectMark, marks: [{ id: 'a', x: 0.2, y: 0.4, label: '1', description: 'My note' }] });
  expect(responder()).toBeUndefined();
  const surface = calls.pins[0];
  surface.onPress!(event(NaN, NaN));
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.5, y: 0.5 });
  await layout();
  calls.pins.at(-2)!.onPress!(event(25, 100));
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.25, y: 0.5 });
  const pin = calls.pins.at(-1)!;
  expect(pin.accessibilityRole).toBe('button');
  expect(pin.accessibilityLabel).toBe('Note 1: My note');
  expect(pin.style).toEqual(expect.arrayContaining([expect.objectContaining({ width: 44, height: 44 })]));
  pin.onPress!(event(0, 0));
  expect(onSelectMark).toHaveBeenCalledWith('a');
});

it('uses normalized press-start coordinates when a browser click has no native touch location', async () => {
  const onPlace = vi.fn();
  await render({ zoomable: true, onPlace, viewport: { zoom: 2, originX: -50, originY: -100 } });
  await layout();
  calls.pins[0]!.onPressIn!(event(25, 50));
  calls.pins[0]!.onPress!(event(NaN, NaN));
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.375, y: 0.375 });
  calls.pins[0]!.onPress!(event(NaN, NaN));
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.5, y: 0.5 });
});

it('maps pinch and two-finger pan back to source coordinates, moves pins without shrinking targets, and resets on layout', async () => {
  const onPlace = vi.fn();
  const onViewportChange = vi.fn();
  await render({ zoomable: true, onPlace, onViewportChange, marks: [{ id: 'a', x: 0.25, y: 0.4, label: '1' }] });
  await layout();
  const zoomEvent = (left: number, right: number, y = 100) =>
    ({
      nativeEvent: {
        touches: [
          { pageX: left, pageY: y },
          { pageX: right, pageY: y },
        ],
      },
    }) as unknown as GestureResponderEvent;
  const frame = () => calls.views.find((view) => view.onLayout)!;
  const content = () => calls.views.findLast((view) => view.style && 'transform' in view.style)!;
  expect(content().pointerEvents).toBe('auto');
  expect(frame().onStartShouldSetResponderCapture!(event(0, 0, 1))).toBe(false);
  expect(frame().onStartShouldSetResponderCapture!(zoomEvent(25, 75))).toBe(true);
  await act(async () => {
    frame().onResponderGrant!(zoomEvent(25, 75));
  });
  await act(async () => {
    frame().onResponderMove!(zoomEvent(0, 100));
  });
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 2, originX: -50, originY: -100 });
  expect(content().pointerEvents).toBe('none');
  await act(async () => {
    frame().onResponderMove!(zoomEvent(25, 125, 120));
    // Geometry is published before React commits, for the asynchronous capture fence.
    expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 2, originX: -25, originY: -80 });
  });
  await act(async () => {
    frame().onResponderRelease!(event(0, 0));
  });
  calls.pins[0]!.onPressIn!(event(25, 100));
  calls.pins[0]!.onPress!(event(25, 100));
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.25, y: 0.45 });
  expect(calls.pins.at(-1)!.style).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ width: 44, height: 44 }),
      expect.objectContaining({ left: 25, top: expect.closeTo(80, 5) }),
    ]),
  );
  await layout(200, 400);
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 200, height: 400, zoom: 1, originX: 0, originY: 0 });
  expect(content().pointerEvents).toBe('auto');
  calls.pins[0]!.onPressIn!(event(25, 100));
  calls.pins[0]!.onPress!(event(25, 100));
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.125, y: 0.25 });
});

it('caps zoom, bounds panning, cancels an active stroke for pinch and exposes whole-image placement', async () => {
  const onDraw = vi.fn();
  const onPlace = vi.fn();
  const onViewportChange = vi.fn();
  await render({ zoomable: true, onDraw, onPlace, onViewportChange });
  await layout();
  await gesture('onResponderGrant', 10, 20);
  await gesture('onResponderMove', 30, 40);
  const pinchEvent = (span: number, x = 0) =>
    ({
      nativeEvent: {
        touches: [
          { pageX: x, pageY: 0 },
          { pageX: x + span, pageY: 0 },
        ],
      },
    }) as unknown as GestureResponderEvent;
  const frame = () => calls.views.find((view) => view.onLayout)!;
  await act(async () => {
    frame().onResponderGrant!(pinchEvent(10));
  });
  await act(async () => {
    frame().onResponderMove!(pinchEvent(1000, 1000));
  });
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 4, originX: 0, originY: 0 });
  await gesture('onResponderRelease', 50, 60);
  expect(onDraw).not.toHaveBeenCalled();
  await act(async () => {
    frame().onResponderTerminate!(event(0, 0));
  });
  await render({ onDraw: undefined });
  // The surface's own element sits behind the content, so readable text and controls inside stay reachable.
  expect(calls.pins[0]!.accessible).toBe(false);
  const surface = calls.views.find((view) => view.accessibilityLabel === 'Page')!;
  expect(surface.pointerEvents).toBe('none');
  expect(surface.accessibilityRole).toBe('button');
  expect(surface.accessibilityActions).toEqual([
    { name: 'activate' },
    { name: 'noteWholeImage', label: 'Note on whole image' },
  ]);
  const perform = (actionName: string) =>
    surface.onAccessibilityAction!({ nativeEvent: { actionName } } as Parameters<
      NonNullable<ViewProps['onAccessibilityAction']>
    >[0]);
  onPlace.mockClear();
  perform('activate');
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.5, y: 0.5 });
  onPlace.mockClear();
  perform('noteWholeImage');
  expect(onPlace).toHaveBeenLastCalledWith({ x: 0.5, y: 0.5 });
  await render({ zoomable: false });
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 1, originX: 0, originY: 0 });
});

it('keeps a stroke across callback re-renders, cancels when drawing is disabled, and bounds persisted rendering', async () => {
  const onDraw = vi.fn();
  await render({ onDraw });
  await layout();
  await gesture('onResponderGrant', 1, 1);
  await gesture('onResponderMove', 20, 20);
  // Callers pass inline callbacks; a re-render mid-drag must not drop the stroke.
  const replacement = vi.fn();
  await render({ onDraw: replacement });
  await gesture('onResponderRelease', 30, 30);
  expect(onDraw).not.toHaveBeenCalled();
  expect(replacement).toHaveBeenCalledOnce();
  await gesture('onResponderGrant', 1, 1);
  await gesture('onResponderMove', 20, 20);
  await render({ onDraw: undefined });
  await render({ onDraw: replacement });
  await gesture('onResponderRelease', 30, 30);
  expect(replacement).toHaveBeenCalledOnce();
  await render({
    onDraw: undefined,
    marks: [{ id: 'a', x: 0, y: 0, label: '1', points: Array.from({ length: 1000 }, (_, i) => ({ x: i, y: i })) }],
  });
  expect(responder()).toBeUndefined();
  expect(
    calls.views.filter((view) => Array.isArray(view.style) && view.style[0]?.backgroundColor === 'rose'),
  ).toHaveLength(127);
});

it('keeps an active pinch when a controlled parent echoes each reported transform', async () => {
  const onViewportChange = vi.fn();
  await render({ zoomable: true, onViewportChange, viewport: { zoom: 1, originX: 0, originY: 0 } });
  await layout();
  const pinch = (span: number) =>
    ({
      nativeEvent: {
        touches: [
          { pageX: 50 - span / 2, pageY: 100, locationX: 50 - span / 2, locationY: 100 },
          { pageX: 50 + span / 2, pageY: 100, locationX: 50 + span / 2, locationY: 100 },
        ],
      },
    }) as unknown as GestureResponderEvent;
  const frame = () => calls.views.find((view) => view.onLayout)!;
  await act(async () => frame().onResponderGrant!(pinch(20)));
  await act(async () => frame().onResponderMove!(pinch(40)));
  await render({ viewport: onViewportChange.mock.lastCall![0] });
  await act(async () => frame().onResponderMove!(pinch(60)));
  expect(onViewportChange).toHaveBeenLastCalledWith({ width: 100, height: 200, zoom: 3, originX: -100, originY: -200 });
});
