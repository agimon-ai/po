// @vitest-environment jsdom
import { sessionStoreFor } from '@agimon-ai/po-web-dashboard';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';

import { bounds, type Journey } from '../../src/extensions/(frontend)/template/_views/Journey.fixture';
import { cast } from '../../src/extensions/(frontend)/template/_views/JourneyNavigation.fixture';
import { JourneyScene } from '../../src/extensions/(frontend)/template/_views/JourneyScene.fixture';
import type { Room } from '../../src/extensions/(frontend)/template/_views/studioScene';

const { draw, renderer } = vi.hoisted(() => {
  const draw = vi.fn<(room: Room, clock: number) => void>();
  return { draw, renderer: vi.fn(() => ({ draw, dispose: vi.fn() })) };
});
vi.mock('../../src/extensions/(frontend)/template/_views/JourneySceneRenderer.fixture', () => ({
  createJourneyRenderer: renderer,
}));

it('holds the displayed pose under sheets and keeps the canvas, renderer and compass through retargeting', () => {
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as WebGL2RenderingContext);
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    frame = undefined;
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const sessions = cast(5).map((session, i) => ({
    ...session,
    running: i === 0,
    approvals: i === 2 ? 2 : 0,
    feedback: i === 3 ? 1 : 0,
    cue: i === 0 ? 'Checking tests' : i === 1 ? 'zzz' : undefined,
  }));
  const noop = () => {};
  const select = vi.fn();
  function render(slot: number, panel: Journey['panel'] = null, reduced = false, paused = true) {
    flushSync(() =>
      root.render(
        <JourneyScene
          {...bounds(390, 844)}
          sessions={sessions}
          selected={sessions[slot]}
          panel={panel}
          preferences={{ day: panel === 'settings', reduced, paused, dark: true, opacity: 1 }}
          recipient=""
          opening={false}
          draft=""
          subject={null}
          graphicsLost={false}
          preview={noop}
          retryGraphics={noop}
          setDraft={noop}
          setRunning={noop}
          select={select}
          create={noop}
          open={noop}
          back={noop}
        />,
      ),
    );
  }
  const last = () => draw.mock.calls.at(-1)![0];
  const tick = (now: number) => flushSync(() => frame!(now));
  try {
    render(0);
    const initialDraws = draw.mock.calls.length;
    for (let i = 0; i < 20; i++) render(0);
    expect(draw.mock.calls.length - initialDraws).toBe(0);
    expect(Array.from(container.querySelectorAll('[data-pet-attention]'), (node) => node.textContent)).toEqual([
      '2Approval',
      '1Feedback',
    ]);
    expect(container.querySelector('[data-pet-cue="working"]')?.textContent).toBe('Checking tests…');
    expect(container.querySelector('[data-pet-cue="sleep"]')?.textContent).toBe('zzz');
    expect(container.querySelectorAll('[data-pet-cue]')).toHaveLength(2);
    expect(container.querySelectorAll('.journey-sleep > span')).toHaveLength(3);
    expect(container.querySelector('[data-drifting]')).toBeNull();
    const store = sessionStoreFor(sessions[0]!.id);
    const previous = store.state;
    const cue = container.querySelector('[data-pet-cue="working"]');
    try {
      flushSync(() =>
        store.setState((state) => ({
          ...state,
          streaming: true,
          entries: [
            {
              kind: 'tool',
              id: 't',
              toolCallId: 't',
              name: 'exec',
              running: true,
              args: {},
              argSummary: 'private',
              output: 'private',
              result: null,
              isError: false,
            },
          ],
        })),
      );
      expect(cue?.textContent).toBe('exec…');
      flushSync(() =>
        store.setState((state) => ({
          ...state,
          entries: [{ kind: 'assistant', id: 'a', text: 'Running checks', streaming: true, thinking: 'private' }],
        })),
      );
      expect(cue?.textContent).toBe('Running checks…');
    } finally {
      flushSync(() => store.setState(() => previous));
    }
    const canvas = container.querySelector('canvas');
    const dial = container.querySelector<HTMLButtonElement>('[aria-label="Camera options"]')!;
    const start = last().ox;
    render(1, 'sessions');
    expect(frame).toBeUndefined();
    expect(last().ox).toBe(start);
    render(1);
    tick(2000);
    expect(last().ox).toBe(start);
    tick(2070);
    expect(last().ox).not.toBe(start);
    tick(2140);
    expect(last().ox).toBeCloseTo(0);
    expect(last().ox).not.toBe(start);
    render(2);
    tick(2400);
    expect(last().ox).toBeCloseTo(0);
    expect(last().focus).toBe(2);
    tick(2680);
    expect(last().ox).toBeCloseTo(0);
    expect(frame).toBeDefined();
    tick(2750);
    tick(2820);
    tick(2890);
    render(2, 'settings');
    expect(last().night).toBe(false);
    expect(container.querySelector('section')!.hasAttribute('inert')).toBe(true);
    render(1, null, true);
    expect(last().ox).toBeCloseTo(-start);
    expect(frame).toBeUndefined();
    expect(container.querySelector('canvas')).toBe(canvas);
    expect(container.querySelector('[aria-label="Camera options"]')).toBe(dial);
    const right = container.querySelector<HTMLButtonElement>('[aria-label="Pan right"]')!;
    const origin = last().ox;
    flushSync(() => right.click());
    expect(last().ox).toBeLessThan(origin);
    const originY = last().oy;
    const up = container.querySelector<HTMLButtonElement>('[aria-label="Pan up"]')!;
    flushSync(() => up.click());
    expect(last().oy).toBeGreaterThan(originY);
    for (const key of ['ArrowLeft', 'ArrowDown']) {
      flushSync(() => {
        dial.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    }
    expect(last().ox).toBeCloseTo(origin);
    expect(last().oy).toBeCloseTo(originY);
    expect(last().angle).toBeCloseTo(0);
    flushSync(() => {
      right.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
    });
    expect(last().angle).toBeCloseTo(Math.PI / 12);
    flushSync(() => dial.click());
    expect(last().angle).toBeCloseTo(Math.PI / 12);
    const options = container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Camera options"] button');
    expect(options).toHaveLength(3);
    flushSync(() => options[1].click());
    expect(last().angle).toBeCloseTo(Math.PI / 6);
    flushSync(() => options[2].click());
    expect(last().angle).toBeCloseTo(Math.PI / 12);
    flushSync(() => options[0].click());
    expect(dial.getAttribute('aria-expanded')).toBe('false');
    expect(last().ox).toBeCloseTo(origin);
    expect(last().angle).toBeCloseTo(0);
    const actor = container.querySelector<HTMLButtonElement>('[aria-label="Tuck · Build"]')!;
    actor.click();
    actor.querySelector('span')!.click();
    expect(select.mock.calls).toEqual([['tuck'], ['tuck']]);
    const baseScale = last().scale;
    const key = (key: string) =>
      flushSync(() => {
        dial.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    key('+');
    key('+');
    key('+');
    expect(last().scale).toBeCloseTo(baseScale * 1.1);
    key('-');
    expect(last().scale).toBeCloseTo(baseScale);
    // With camera travel settled, release just the animation clock.
    const now = vi.spyOn(performance, 'now').mockReturnValue(3000);
    render(1, null, false, true);
    render(1, null, false, false);
    tick(3100);
    const time = draw.mock.calls.at(-1)![1];
    expect(time).toBeCloseTo(1.5);
    render(1, 'sessions', false, false);
    now.mockReturnValue(8000);
    render(2, null, false, false);
    expect(draw.mock.calls.at(-1)![1]).toBe(time);
    expect(context).toHaveBeenCalledTimes(1);
    expect(renderer).toHaveBeenCalledTimes(1);
  } finally {
    root.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
