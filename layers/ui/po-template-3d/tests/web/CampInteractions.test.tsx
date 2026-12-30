// @vitest-environment jsdom
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi, afterEach } from 'vitest';

import { JourneySceneView } from '../../src/extensions/(frontend)/template/_views/JourneySceneView';
import type { Room } from '../../src/extensions/(frontend)/template/_views/studioScene';

let deliver: (s: { id: string; from: string; to: string }) => void;
vi.mock('../../src/extensions/(frontend)/template/_scene/useCampSignals', () => ({
  useCampSignals: (callback: typeof deliver) => {
    deliver = callback;
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function mount() {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as WebGL2RenderingContext);
  const el = document.createElement('div');
  const root = createRoot(el);
  const select = vi.fn();
  const sessions = ['A', 'B'].map((id) => ({ id, assistant: id, title: id, running: false, profile: 'Pip' }));
  const draw = vi.fn<(r: Room) => void>();
  const createRenderer = () => ({ draw, dispose: vi.fn() });
  function render(blocked = false, reduced = true, selected = false) {
    flushSync(() =>
      root.render(
        <JourneySceneView
          width={800}
          height={600}
          compact
          chatSize={200}
          dockHeight={80}
          sessions={sessions}
          selected={selected ? sessions[0] : null}
          select={select}
          preferences={{ day: true, paused: reduced, reduced }}
          covered={false}
          blocked={blocked}
          createRenderer={createRenderer}
          onSettings={vi.fn()}
          liveSignals
        />,
      ),
    );
  }
  render();
  const canvas = el.querySelector('canvas')!;
  const send = (name: string, props: object) => {
    const e = Object.assign(new Event(name, { bubbles: true, cancelable: true }), props);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      act(() => {
        canvas.dispatchEvent(e);
      });
    } finally {
      vi.unstubAllGlobals();
    }
    return e.defaultPrevented;
  };
  const touch = (name: string, x: number, y: number, span: number) =>
    send('touch' + name, {
      touches: [x - span / 2, x + span / 2].map((clientX) => ({ clientX, clientY: y, target: canvas })),
    });
  return { el, select, render, send, touch, room: () => draw.mock.calls.at(-1)![0], close: () => root.unmount() };
}
it('keeps a ground point under a translating pinch, zooms out with a fixed midpoint and cancels cleanly', () => {
  const { el, select, touch, send, room, close } = mount();
  try {
    const initial = room();
    touch('start', 340, 230, 100);
    touch('move', 360, 260, 150);
    expect(room().scale).toBeCloseTo(initial.scale * 1.5);
    expect(room().ox).toBeCloseTo(-40 + (60 + initial.ox) * 1.5);
    expect(room().oy).toBeCloseTo(-40 + (70 + initial.oy) * 1.5);
    touch('move', 360, 260, 100);
    expect(room().scale).toBeCloseTo(initial.scale);
    expect(room().ox).toBeCloseTo(initial.ox + 20);
    touch('move', 370, 250, 100);
    expect(room().oy).toBeCloseTo(initial.oy + 20);
    send('touchcancel', { touches: [] });
    touch('move', 270, 350, 50);
    expect(room().ox).toBeCloseTo(initial.ox + 30);
    el.querySelector('.journey-actor')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(select).not.toHaveBeenCalled();
    touch('start', 370, 250, 100);
    touch('move', 370, 250, 80);
    send('touchend', { touches: [] });
    expect(room().scale).toBeCloseTo(initial.scale * 0.8);
  } finally {
    close();
  }
});
it('supports precision scroll, pinch, Safari gestures, zoom limits and inert overlays', () => {
  const { send, render, room, close } = mount();
  try {
    const initial = room();
    const wheel = (deltaY: number, ctrlKey = false) =>
      send('wheel', { deltaMode: 0, ctrlKey, deltaY, deltaX: 0, clientX: 400, clientY: 300 });
    expect(wheel(12)).toBe(true);
    expect(room().oy).toBeCloseTo(initial.oy - 12);
    expect(wheel(-240, true)).toBe(true);
    expect(room().scale).toBeCloseTo(initial.scale * 3);
    for (const [type, scale] of [
      ['gesturestart', 1],
      ['gesturechange', 0.5],
      ['gestureend', 0.5],
    ] as const)
      send(type, { scale, clientX: 400, clientY: 300 });
    expect(room().scale).toBeCloseTo(initial.scale * 1.5);
    render(true);
    expect(wheel(10, true)).toBe(false);
    render(false, true, true);
    const selected = room().scale;
    wheel(-130, true);
    expect(room().scale).toBeCloseTo(selected * 1.1);
  } finally {
    close();
  }
});
it('ignores unknown endpoints and loops, reprojects one arc per route and expires without replay', () => {
  vi.useFakeTimers();
  const { el, send, render, close } = mount();
  try {
    function pulse(id: string, to: string) {
      flushSync(() => deliver({ id, from: 'A', to }));
    }
    pulse('1', 'missing');
    pulse('2', 'A');
    expect(el.querySelector('[data-camp-signal]')).toBeNull();
    pulse('3', 'B');
    pulse('4', 'B');
    expect(el.querySelectorAll('[data-camp-signal]')).toHaveLength(1);
    const path = () => el.querySelector('[data-camp-signal] path')?.getAttribute('d');
    const before = path();
    expect(before).toContain(' Q ');
    expect(el.querySelector('animate')).toBeNull();
    send('wheel', { deltaMode: 0, deltaX: 18, deltaY: 4 });
    expect(path()).not.toEqual(before);
    render(false, false);
    expect(el.querySelector('animate')).not.toBeNull();
    flushSync(() => {
      vi.advanceTimersByTime(2601);
    });
    expect(path()).toBeUndefined();
  } finally {
    close();
  }
});
