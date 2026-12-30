import { EventEmitter } from 'node:events';

import { Effect, Fiber, Stream } from 'effect';
import type { Page } from 'playwright';
import { describe, expect, it, vi } from 'vitest';

const decodeLenientCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('effect/encoding', async (importOriginal) => {
  const mod = await importOriginal<typeof import('effect/encoding')>();
  return {
    ...mod,
    Base64: {
      ...mod.Base64,
      decodeLenient: (input: string) => {
        decodeLenientCalls.count += 1;
        return mod.Base64.decodeLenient(input);
      },
    },
  };
});

import {
  DEFAULT_MAX_FRAME_BYTES,
  estimateDecodedBase64Bytes,
  LiveFrameSource,
  type LiveFrameSnapshot,
} from '../../src/services/LiveFrameSource';

type FrameListener = (payload: { data: string; sessionId: number }) => void;

function fakeChromiumPage() {
  const pageEmitter = new EventEmitter();
  const listeners = new Set<FrameListener>();
  const session = {
    on: vi.fn((event: string, listener: FrameListener) => {
      if (event === 'Page.screencastFrame') listeners.add(listener);
    }),
    off: vi.fn((event: string, listener: FrameListener) => {
      if (event === 'Page.screencastFrame') listeners.delete(listener);
    }),
    send: vi.fn().mockResolvedValue({}),
    detach: vi.fn().mockResolvedValue(undefined),
  };
  const newCDPSession = vi.fn().mockResolvedValue(session);
  vi.spyOn(pageEmitter, 'once');
  vi.spyOn(pageEmitter, 'off');
  const page = Object.assign(pageEmitter, {
    context: () => ({ newCDPSession }),
  }) as unknown as Page & EventEmitter;
  return {
    page,
    session,
    newCDPSession,
    listenerCount: () => listeners.size,
    paintRaw: (base64: string, sessionId = 1) => {
      for (const listener of listeners) {
        listener({ data: base64, sessionId });
      }
    },
    paint: (text: string, sessionId = 1) => {
      const base64 = Buffer.from(text).toString('base64');
      for (const listener of listeners) {
        listener({ data: base64, sessionId });
      }
    },
    close: () => pageEmitter.emit('close'),
  };
}

describe('estimateDecodedBase64Bytes', () => {
  it('computes exact decoded length for empty, unpadded, padded, and trailing-whitespace inputs', () => {
    expect(estimateDecodedBase64Bytes('')).toBe(0);
    expect(estimateDecodedBase64Bytes('YQ==')).toBe(1);
    expect(estimateDecodedBase64Bytes('YWI=')).toBe(2);
    expect(estimateDecodedBase64Bytes('YWJj')).toBe(3);
    expect(estimateDecodedBase64Bytes('YWJj\n')).toBe(3);
    const exact = Buffer.alloc(1024, 0xab).toString('base64');
    expect(estimateDecodedBase64Bytes(exact)).toBe(1024);
  });
});

describe('LiveFrameSource', () => {
  it('holds a subscription across idle expiry and ends it on invalidation without polling', async () => {
    const source = new LiveFrameSource({ quality: 60, idleMs: 10 });
    const { page, session } = fakeChromiumPage();
    const reader = Effect.runPromise(source.subscribe('watch', page).pipe(Stream.runCollect));
    await vi.waitFor(() => expect(page.listenerCount('close')).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(session.detach).not.toHaveBeenCalled();
    source.invalidate('watch');
    expect(await reader).toEqual([]);
    await vi.waitFor(() => expect(session.detach).toHaveBeenCalledOnce());
    expect(source.getActiveCount()).toBe(0);
    source.dispose();
  });

  it('rejects oversized fallback screenshots before caching', async () => {
    const source = new LiveFrameSource({ quality: 60, maxFrameBytes: 4 });
    const { page } = fakeChromiumPage();
    await expect(source.frame('p', page, async () => Buffer.alloc(5))).rejects.toThrow('byte limit');
    expect((await source.frame('p', page, async () => Buffer.alloc(4))).data).toHaveLength(4);
    source.dispose();
  });
  it('drops oversized CDP frames before base64 decode while still acking promptly', async () => {
    const onOversizedFrame = vi.fn();
    let clock = 0;
    const source = new LiveFrameSource({
      quality: 60,
      maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
      now: () => clock,
      onOversizedFrame,
    });
    const { page, session, paint, paintRaw } = fakeChromiumPage();
    const screenshot = vi.fn().mockResolvedValue(Buffer.from('shot'));

    const initial = await source.frame('p1', page, screenshot);
    paint('good', 1);
    clock = 10;
    const good = await source.frame('p1', page, screenshot);
    expect(new TextDecoder().decode(good.data)).toBe('good');

    const oversizedBase64 = 'A'.repeat(Math.ceil(((DEFAULT_MAX_FRAME_BYTES + 1) * 4) / 3));
    const callsBefore = decodeLenientCalls.count;
    paintRaw(oversizedBase64, 42);
    expect(decodeLenientCalls.count).toBe(callsBefore);

    expect(session.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 42 });
    expect(onOversizedFrame).toHaveBeenCalledTimes(1);
    expect(onOversizedFrame).toHaveBeenCalledWith('p1', expect.any(Number));
    expect(onOversizedFrame.mock.calls[0]![1]).toBeGreaterThan(DEFAULT_MAX_FRAME_BYTES);

    clock = 20;
    const after = await source.frame('p1', page, screenshot);
    expect(after.seq).toBe(good.seq);
    expect(after.seq).toBeGreaterThan(initial.seq);
    expect(new TextDecoder().decode(after.data)).toBe('good');
    source.dispose();
  });

  it('shares one RcMap producer across frame() and subscribe() and fans out via bounded sliding PubSub', async () => {
    const source = new LiveFrameSource({ quality: 60, pubsubCapacity: 1 });
    const { page, newCDPSession, session, paint } = fakeChromiumPage();

    await source.frame('p1', page, async () => Buffer.from('init'));
    expect(newCDPSession).toHaveBeenCalledTimes(1);

    const sub1Fiber = Effect.runFork(source.subscribe('p1', page).pipe(Stream.take(1), Stream.runCollect));
    const sub2Fiber = Effect.runFork(source.subscribe('p1', page).pipe(Stream.take(1), Stream.runCollect));

    // Wait briefly for both subscribers to attach to the shared PubSub.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(newCDPSession).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledWith('Page.startScreencast', { format: 'jpeg', quality: 60 });

    paint('fanout-frame', 9);
    const [res1, res2] = await Promise.all([
      Effect.runPromise(Fiber.join(sub1Fiber)),
      Effect.runPromise(Fiber.join(sub2Fiber)),
    ]);

    const items1: ReadonlyArray<LiveFrameSnapshot> = res1;
    const items2: ReadonlyArray<LiveFrameSnapshot> = res2;
    expect(items1).toHaveLength(1);
    expect(items2).toHaveLength(1);
    expect(new TextDecoder().decode(items1[0]!.data)).toBe('fanout-frame');
    expect(new TextDecoder().decode(items2[0]!.data)).toBe('fanout-frame');
    expect(items1[0]!.seq).toBe(items2[0]!.seq);
    source.dispose();
  });

  it('immediately clears active entry on synchronous invalidate() and ignores stale screenshot completion', async () => {
    const source = new LiveFrameSource({ quality: 60 });
    const { page, session, listenerCount } = fakeChromiumPage();

    await source.frame('p1', page, async () => Buffer.from('first'));
    expect(source.getActiveCount()).toBe(1);
    expect(page.listenerCount('close')).toBe(1);

    let resolveShot: (buf: Buffer) => void = () => {};
    source.expire('p1');
    const pendingShot = source.frame('p1', page, () => new Promise<Buffer>((resolve) => (resolveShot = resolve)));

    // Synchronous invalidation detaches listeners and drops active entry immediately.
    source.invalidate('p1');
    expect(source.getActiveCount()).toBe(0);
    expect(page.listenerCount('close')).toBe(0);

    resolveShot(Buffer.from('stale-shot'));
    await pendingShot;

    expect(source.getActiveCount()).toBe(0);
    await vi.waitFor(() => {
      expect(session.send).toHaveBeenCalledWith('Page.stopScreencast');
      expect(session.detach).toHaveBeenCalled();
      expect(listenerCount()).toBe(0);
    });
    source.dispose();
  });

  it('fences generations when a pageId is rebound to a new Page instance', async () => {
    const source = new LiveFrameSource({ quality: 60 });
    const p1a = fakeChromiumPage();
    const p1b = fakeChromiumPage();

    await source.frame('p1', p1a.page, async () => Buffer.from('a'));
    const genA = source.getGeneration('p1');
    expect(genA).toBeDefined();

    await source.frame('p1', p1b.page, async () => Buffer.from('b'));
    const genB = source.getGeneration('p1');
    expect(genB).toBeGreaterThan(genA!);

    // A late frame from the old page generation must not overwrite the new generation.
    p1a.paint('stale-from-a', 1);
    const current = await source.frame('p1', p1b.page, async () => Buffer.from('fallback'));
    expect(new TextDecoder().decode(current.data)).toBe('b');

    await vi.waitFor(() => expect(p1a.session.detach).toHaveBeenCalled());
    source.dispose();
  });

  it('falls back to screenshots when RcMap maxPages capacity is reached', async () => {
    const source = new LiveFrameSource({ quality: 60, maxPages: 1 });
    const p1 = fakeChromiumPage();
    const p2 = fakeChromiumPage();

    await source.frame('p1', p1.page, async () => Buffer.from('one'));
    const fallbackShot = vi.fn().mockResolvedValue(Buffer.from('two'));
    const res = await source.frame('p2', p2.page, fallbackShot);
    expect(new TextDecoder().decode(res.data)).toBe('two');
    expect(fallbackShot).toHaveBeenCalledTimes(1);
    expect(source.getActiveCount()).toBe(1);
    expect(p2.newCDPSession).not.toHaveBeenCalled();
    source.dispose();
  });

  it('falls back cleanly when Page.startScreencast rejects and detaches the CDP session', async () => {
    const source = new LiveFrameSource({ quality: 60 });
    const { page, session } = fakeChromiumPage();
    session.send.mockRejectedValueOnce(new Error('Screencast unsupported'));

    const shot = vi.fn().mockResolvedValue(Buffer.from('fallback'));
    const frame = await source.frame('p1', page, shot);
    expect(new TextDecoder().decode(frame.data)).toBe('fallback');
    expect(session.detach).toHaveBeenCalled();
    expect(page.listenerCount('close')).toBe(0);
    source.dispose();
  });

  it('detaches a late CDP session opened after invalidate() without starting screencast', async () => {
    const source = new LiveFrameSource({ quality: 60 });
    const { page, session, newCDPSession } = fakeChromiumPage();
    let resolveSession: (s: typeof session) => void = () => {};
    newCDPSession.mockImplementationOnce(() => new Promise((resolve) => (resolveSession = resolve)));

    const pending = source.frame('p1', page, async () => Buffer.from('shot'));
    source.invalidate('p1');
    resolveSession(session);
    await pending;

    expect(session.send).not.toHaveBeenCalledWith('Page.startScreencast', expect.anything());
    expect(session.detach).toHaveBeenCalled();
    source.dispose();
  });

  it('dispose() prevents new CDP sessions and falls back to screenshots', async () => {
    const source = new LiveFrameSource({ quality: 60 });
    const { page, newCDPSession } = fakeChromiumPage();
    source.dispose();

    const shot = vi.fn().mockResolvedValue(Buffer.from('after-dispose'));
    const frame = await source.frame('p1', page, shot);
    expect(new TextDecoder().decode(frame.data)).toBe('after-dispose');
    expect(newCDPSession).not.toHaveBeenCalled();
  });
});
