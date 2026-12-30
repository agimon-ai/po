import { EventEmitter } from 'node:events';
import type { Browser } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchBrowserWithFallback } from '../../src/utils/screenshot';
import { createStoryBrowser } from '../../src/utils/storyBrowser';

vi.mock('../../src/utils/screenshot', () => ({ launchBrowserWithFallback: vi.fn() }));

function chrome() {
  const events = new EventEmitter();
  const close = vi.fn(async () => {
    events.emit('disconnected');
  });
  return { browser: Object.assign(events, { close }) as unknown as Browser, close, events };
}

const idleMs = 30 * 60 * 1000;

describe('server story browser', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(launchBrowserWithFallback).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls injected admission once per process, including crash replacement', async () => {
    const first = chrome();
    const second = chrome();
    const launch = vi.fn().mockResolvedValueOnce(first.browser).mockResolvedValueOnce(second.browser);
    const owner = createStoryBrowser(launch);
    const leases = await Promise.all([owner.acquire(), owner.acquire()]);
    expect(launch).toHaveBeenCalledOnce();
    first.events.emit('disconnected');
    const next = await owner.acquire();
    expect(next.browser).toBe(second.browser);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launchBrowserWithFallback).not.toHaveBeenCalled();
    for (const lease of [...leases, next]) lease.release();
    await owner.dispose();
  });

  it('single-flights concurrent captures and waits for both releases before idle close', async () => {
    const instance = chrome();
    vi.mocked(launchBrowserWithFallback).mockResolvedValue(instance.browser);
    const owner = createStoryBrowser();
    const [a, b] = await Promise.all([owner.acquire(), owner.acquire()]);
    expect(a.browser).toBe(b.browser);
    expect(launchBrowserWithFallback).toHaveBeenCalledTimes(1);
    a.release();
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(instance.close).not.toHaveBeenCalled();
    b.release();
    b.release();
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    expect(instance.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(instance.close).toHaveBeenCalledTimes(1);
    await owner.dispose();
  });

  it.each(['acquire', 'dispose'] as const)('waits for retiring Chrome before %s completes', async (operation) => {
    const first = chrome();
    const next = chrome();
    let finish!: () => void;
    first.close.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            first.events.emit('disconnected');
            resolve();
          };
        }),
    );
    vi.mocked(launchBrowserWithFallback).mockResolvedValueOnce(first.browser).mockResolvedValue(next.browser);
    const owner = createStoryBrowser();
    const lease = await owner.acquire();
    lease.release();
    await vi.advanceTimersByTimeAsync(idleMs);
    let settled = false;
    const work = operation === 'acquire' ? owner.acquire() : owner.dispose();
    void work.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(launchBrowserWithFallback).toHaveBeenCalledTimes(1);
    finish();
    const result = await work;
    result?.release();
    await owner.dispose();
    expect(launchBrowserWithFallback).toHaveBeenCalledTimes(operation === 'acquire' ? 2 : 1);
  });

  it('retains ownership when idle close fails and retries on disposal', async () => {
    const instance = chrome();
    instance.close.mockRejectedValueOnce(new Error('close failed'));
    vi.mocked(launchBrowserWithFallback).mockResolvedValue(instance.browser);
    const owner = createStoryBrowser();
    const first = await owner.acquire();
    first.release();
    await vi.advanceTimersByTimeAsync(idleMs);
    const retry = await owner.acquire();
    expect(retry.browser).toBe(instance.browser);
    expect(launchBrowserWithFallback).toHaveBeenCalledTimes(1);
    retry.release();
    await owner.dispose();
    expect(instance.close).toHaveBeenCalledTimes(2);
  });

  it('relaunches after disconnect without stale callbacks clearing the replacement', async () => {
    const first = chrome();
    const next = chrome();
    vi.mocked(launchBrowserWithFallback).mockResolvedValueOnce(first.browser).mockResolvedValue(next.browser);
    const owner = createStoryBrowser();
    const a = await owner.acquire();
    first.events.emit('disconnected');
    const b = await owner.acquire();
    first.events.emit('disconnected');
    const c = await owner.acquire();
    expect(b.browser).toBe(next.browser);
    expect(c.browser).toBe(next.browser);
    expect(launchBrowserWithFallback).toHaveBeenCalledTimes(2);
    a.release();
    b.release();
    c.release();
    await owner.dispose();
    expect(next.close).toHaveBeenCalledTimes(1);
  });

  it('clears a rejected launch and permits a retry', async () => {
    const next = chrome();
    vi.mocked(launchBrowserWithFallback)
      .mockRejectedValueOnce(new Error('launch failed'))
      .mockResolvedValue(next.browser);
    const owner = createStoryBrowser();
    await expect(owner.acquire()).rejects.toThrow('launch failed');
    const lease = await owner.acquire();
    lease.release();
    await owner.dispose();
    expect(next.close).toHaveBeenCalledTimes(1);
  });

  it('disposal waits for capture cleanup and refuses new borrowers', async () => {
    const instance = chrome();
    vi.mocked(launchBrowserWithFallback).mockResolvedValue(instance.browser);
    const owner = createStoryBrowser();
    const lease = await owner.acquire();
    const disposed = owner.dispose();
    await expect(owner.acquire()).rejects.toThrow('shut down');
    expect(instance.close).not.toHaveBeenCalled();
    lease.release();
    await disposed;
    expect(instance.close).toHaveBeenCalledTimes(1);
  });

  it('closes a browser whose launch completes during disposal', async () => {
    const instance = chrome();
    let finish!: (browser: Browser) => void;
    vi.mocked(launchBrowserWithFallback).mockReturnValue(
      new Promise<Browser>((resolve) => {
        finish = resolve;
      }),
    );
    const owner = createStoryBrowser();
    const acquiring = owner.acquire();
    const rejected = expect(acquiring).rejects.toThrow('shut down');
    const disposed = owner.dispose();
    finish(instance.browser);
    await rejected;
    await disposed;
    expect(instance.close).toHaveBeenCalledTimes(1);
  });
});
