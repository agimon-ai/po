import { describe, expect, it, vi } from 'vitest';

import { captureRegion, screenshotHandler } from '../../src/extension/tools/handlers/capture.js';

describe('captureRegion', () => {
  const capture = { width: 2560, height: 1600 };

  it('scales CSS pixels to device pixels', () => {
    expect(captureRegion({ x: 10, y: 20, width: 300, height: 80 }, 2, capture)).toEqual({
      x: 20,
      y: 40,
      width: 600,
      height: 160,
    });
  });

  it('rounds outward so a fractional box is never cut short', () => {
    expect(captureRegion({ x: 10.4, y: 0.6, width: 100.2, height: 10.2 }, 1.5, capture)).toEqual({
      x: 15,
      y: 0,
      width: 151,
      height: 17,
    });
  });

  it('keeps only the part on screen', () => {
    expect(captureRegion({ x: -50, y: 1500, width: 200, height: 300 }, 1, capture)).toEqual({
      x: 0,
      y: 1500,
      width: 150,
      height: 100,
    });
  });

  it('returns nothing for a box wholly off screen', () => {
    expect(captureRegion({ x: 0, y: 1700, width: 100, height: 100 }, 1, capture)).toBeUndefined();
    expect(captureRegion({ x: -200, y: 0, width: 100, height: 100 }, 1, capture)).toBeUndefined();
  });
});

it('captures the requested tab without reading the active window', async () => {
  const sendCommand = vi.fn().mockResolvedValue({ data: 'cG5n' });
  const detach = vi.fn();
  vi.stubGlobal('chrome', { debugger: { attach: vi.fn(), sendCommand, detach } });
  try {
    const result = await screenshotHandler({}, {} as never, 19);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 19 }, 'Page.captureScreenshot', { format: 'png' });
    expect(result.content).toEqual([{ type: 'image', data: 'cG5n', mimeType: 'image/png' }]);
    expect(detach).toHaveBeenCalledWith({ tabId: 19 });
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('revealClip wait cleanup', () => {
  const offScreenClip = { x: 0, y: 1200, width: 100, height: 100 };

  async function captureRevealClip() {
    let injected:
      | ((clip: typeof offScreenClip) => Promise<{ width: number; height: number; dx: number; dy: number }>)
      | undefined;
    const executeScript = vi.fn(async ({ func }) => {
      injected = func;
      return [{ result: undefined }];
    });
    vi.stubGlobal('chrome', { scripting: { executeScript } });
    await screenshotHandler({ clip: offScreenClip }, {} as never, 19);
    expect(injected).toBeTypeOf('function');
    return injected!;
  }

  it('clears the fallback timer when both animation frames win', async () => {
    try {
      const revealClip = await captureRevealClip();
      const frames = new Map<number, FrameRequestCallback>();
      let nextFrameId = 1;
      const timerCallbacks = new Map<number, () => void>();
      const clearTimeoutSpy = vi.fn();
      const cancelFrameSpy = vi.fn();

      vi.stubGlobal('window', { innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, scrollBy: vi.fn() });
      vi.stubGlobal(
        'setTimeout',
        vi.fn((callback: () => void) => {
          const id = 42;
          timerCallbacks.set(id, callback);
          return id;
        }),
      );
      vi.stubGlobal('clearTimeout', clearTimeoutSpy);
      vi.stubGlobal(
        'requestAnimationFrame',
        vi.fn((callback: FrameRequestCallback) => {
          const id = nextFrameId++;
          frames.set(id, callback);
          return id;
        }),
      );
      vi.stubGlobal('cancelAnimationFrame', cancelFrameSpy);

      const pending = revealClip(offScreenClip);
      frames.get(1)!(16);
      frames.get(2)!(32);
      await pending;

      expect(clearTimeoutSpy).toHaveBeenCalledWith(42);
      expect(cancelFrameSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('cancels the pending animation frame when the timeout wins', async () => {
    try {
      const revealClip = await captureRevealClip();
      const frames = new Map<number, FrameRequestCallback>();
      let nextFrameId = 1;
      let timerCallback: (() => void) | undefined;
      const clearTimeoutSpy = vi.fn();
      const cancelFrameSpy = vi.fn();

      vi.stubGlobal('window', { innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, scrollBy: vi.fn() });
      vi.stubGlobal(
        'setTimeout',
        vi.fn((callback: () => void) => {
          timerCallback = callback;
          return 77;
        }),
      );
      vi.stubGlobal('clearTimeout', clearTimeoutSpy);
      vi.stubGlobal(
        'requestAnimationFrame',
        vi.fn((callback: FrameRequestCallback) => {
          const id = nextFrameId++;
          frames.set(id, callback);
          return id;
        }),
      );
      vi.stubGlobal('cancelAnimationFrame', cancelFrameSpy);

      const pending = revealClip(offScreenClip);
      frames.get(1)!(16);
      timerCallback!();
      await pending;

      expect(cancelFrameSpy).toHaveBeenCalledWith(2);
      expect(clearTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
