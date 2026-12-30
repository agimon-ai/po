import { EventEmitter } from 'node:events';

import type { Page } from 'playwright';
import { describe, expect, it, vi } from 'vitest';

import { SessionViewScreencast } from '../../src/services/SessionViewScreencast';

type FrameListener = (payload: { data: string; sessionId: number }) => void;

function fakeChromiumPage() {
  const pageEmitter = new EventEmitter();
  let onFrame: FrameListener | undefined;
  const session = {
    on: vi.fn((event: string, listener: FrameListener) => {
      if (event === 'Page.screencastFrame') onFrame = listener;
    }),
    send: vi.fn().mockResolvedValue({}),
    detach: vi.fn().mockResolvedValue(undefined),
  };
  vi.spyOn(pageEmitter, 'once');
  vi.spyOn(pageEmitter, 'off');
  const page = Object.assign(pageEmitter, {
    context: () => ({ newCDPSession: vi.fn().mockResolvedValue(session) }),
  }) as unknown as Page & EventEmitter;
  return {
    page,
    session,
    paint: (text: string, sessionId = 1) => onFrame?.({ data: Buffer.from(text).toString('base64'), sessionId }),
    close: () => pageEmitter.emit('close'),
  };
}

describe('SessionViewScreencast', () => {
  it('starts a jpeg screencast, acks every frame, and serves the latest without a screenshot', async () => {
    let clock = 0;
    const cast = new SessionViewScreencast({ quality: 60, now: () => clock });
    const { page, session, paint } = fakeChromiumPage();
    const screenshot = vi.fn().mockResolvedValue(Buffer.from('shot'));

    const first = await cast.frame('p1', page, screenshot);
    expect(session.send).toHaveBeenCalledWith('Page.startScreencast', { format: 'jpeg', quality: 60 });
    // No screencast frame yet, so the first fetch screenshots.
    expect(new TextDecoder().decode(first.data)).toBe('shot');

    paint('a', 7);
    paint('b', 8);
    expect(session.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 7 });
    expect(session.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 8 });

    clock = 100;
    const latest = await cast.frame('p1', page, screenshot);
    expect(new TextDecoder().decode(latest.data)).toBe('b');
    expect(latest.seq).toBeGreaterThan(first.seq);
    expect(screenshot).toHaveBeenCalledTimes(1);
  });

  it('replaces a stale frame with a screenshot and keeps the number when the bytes match', async () => {
    let clock = 0;
    const cast = new SessionViewScreencast({ quality: 60, staleMs: 1000, now: () => clock });
    const { page, paint } = fakeChromiumPage();
    const screenshot = vi.fn().mockResolvedValue(Buffer.from('still'));

    await cast.frame('p1', page, screenshot);
    paint('still');
    const painted = await cast.frame('p1', page, screenshot);

    // A hidden window stops painting: past staleMs the next fetch screenshots.
    clock = 1500;
    const refreshed = await cast.frame('p1', page, screenshot);
    expect(screenshot).toHaveBeenCalledTimes(2);
    expect(refreshed.seq).toBe(painted.seq);
  });

  it('never reuses a number after the screencast stops and restarts', async () => {
    let clock = 0;
    const cast = new SessionViewScreencast({ quality: 60, now: () => clock });
    const { page, session, close } = fakeChromiumPage();

    const before = await cast.frame('p1', page, async () => Buffer.from('one'));
    close();
    await vi.waitFor(() => expect(session.detach).toHaveBeenCalled());
    expect(session.send).toHaveBeenCalledWith('Page.stopScreencast');

    clock = 5000;
    const after = await cast.frame('p1', page, async () => Buffer.from('two'));
    expect(after.seq).toBeGreaterThan(before.seq);
  });

  it('stops after idleMs without a fetch', async () => {
    vi.useFakeTimers();
    try {
      const cast = new SessionViewScreencast({ quality: 60, idleMs: 2000 });
      const { page, session } = fakeChromiumPage();
      await cast.frame('p1', page, async () => Buffer.from('x'));

      await vi.advanceTimersByTimeAsync(1999);
      expect(session.send).not.toHaveBeenCalledWith('Page.stopScreencast');
      await vi.advanceTimersByTimeAsync(1);
      expect(session.send).toHaveBeenCalledWith('Page.stopScreencast');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a session whose stream was stopped while it was starting', async () => {
    vi.useFakeTimers();
    try {
      const cast = new SessionViewScreencast({ quality: 60, idleMs: 10 });
      const { page, session } = fakeChromiumPage();
      let started: () => void = () => {};
      session.send.mockImplementation(async (method: string) => {
        if (method === 'Page.startScreencast') await new Promise<void>((resolve) => (started = resolve));
        return {};
      });
      const pending = cast.frame('p1', page, async () => Buffer.from('x'));
      await vi.advanceTimersByTimeAsync(10);
      started();
      await pending;
      expect(session.send).toHaveBeenCalledWith('Page.stopScreencast');
      expect(session.detach).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('detaches close listeners across repeated idle stops and restarts', async () => {
    vi.useFakeTimers();
    try {
      const cast = new SessionViewScreencast({ quality: 60, idleMs: 500 });
      const { page } = fakeChromiumPage();

      for (let i = 0; i < 5; i++) {
        await cast.frame('p1', page, async () => Buffer.from('frame-' + i));
        expect(page.listenerCount('close')).toBe(1);
        await vi.advanceTimersByTimeAsync(500);
        expect(page.listenerCount('close')).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('detaches close listeners on ack-failure stop and restarts cleanly', async () => {
    const cast = new SessionViewScreencast({ quality: 60 });
    const { page, session, paint } = fakeChromiumPage();
    session.send.mockImplementation(async (method: string) => {
      if (method === 'Page.screencastFrameAck') throw new Error('ack failed');
      return {};
    });

    for (let i = 0; i < 4; i++) {
      await cast.frame('p1', page, async () => Buffer.from('frame-' + i));
      expect(page.listenerCount('close')).toBe(1);
      paint('bad-' + i, i + 1);
      await vi.waitFor(() => expect(page.listenerCount('close')).toBe(0));
    }
  });

  it('falls back to screenshots on a page without CDP', async () => {
    const cast = new SessionViewScreencast({ quality: 60 });
    const page = {
      context: () => ({
        newCDPSession: vi.fn().mockRejectedValue(new Error('CDP session is only available in Chromium')),
      }),
    } as unknown as Page;
    const screenshot = vi.fn().mockResolvedValue(Buffer.from('shot'));

    const frame = await cast.frame('p1', page, screenshot);
    expect(new TextDecoder().decode(frame.data)).toBe('shot');
  });
});
