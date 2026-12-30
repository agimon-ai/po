import { afterEach, expect, it, vi } from 'vitest';

import { initialCamera, moveCamera } from '../../src/extensions/(frontend)/template/_domain/pov';
import { startStageFrames } from '../../src/extensions/(frontend)/template/_views/stageFrames';
import { roomGeometry } from '../../src/extensions/(frontend)/template/_views/studioScene';

it('projects the same camp and restores the orbit on closing chat on phones and desktop', () => {
  const camera = moveCamera(initialCamera, 'right');
  for (const width of [390, 767, 768, 1440]) {
    const scene = (focus: number | null) => roomGeometry(width, 844, camera, focus, ['Po', 'Mira'], false).hits;
    const before = scene(null);
    expect(before[0]).toBeTruthy();
    expect(scene(0)[0]?.size).toBeGreaterThan(before[0]!.size);
    expect(scene(null)).toEqual(before);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('targets 30 fps, cancels when covered and freezes time during paused redraws', () => {
  vi.stubGlobal('performance', { now: () => 10 });
  const clock = { current: 1.4 };
  const draw = vi.fn();
  const request = vi.fn<(callback: FrameRequestCallback) => number>().mockReturnValue(42);
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', request);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const stop = startStageFrames(clock, false, draw, vi.fn());
  const now = performance.now();
  request.mock.calls[0][0](now + 10);
  expect(draw).toHaveBeenCalledTimes(1);
  request.mock.calls[1][0](now + 34);
  expect(draw).toHaveBeenCalledTimes(2);
  stop();
  expect(cancel).toHaveBeenCalledWith(42);
  const frozen = clock.current;
  request.mockClear();
  startStageFrames(clock, true, draw, vi.fn())();
  expect(draw).toHaveBeenLastCalledWith(frozen);
  expect(request).not.toHaveBeenCalled();
});

it('enters recovery on a draw failure without scheduling another frame', () => {
  const request = vi.fn();
  vi.stubGlobal('requestAnimationFrame', request);
  const recover = vi.fn();
  startStageFrames(
    { current: 1.4 },
    false,
    () => {
      throw new Error('Camp draw failed');
    },
    recover,
  )();
  expect(recover).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
});
