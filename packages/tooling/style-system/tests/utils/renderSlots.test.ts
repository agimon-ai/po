import { describe, expect, it } from 'vitest';

import { withRenderSlot } from '../../src/utils/renderSlots';

describe('withRenderSlot', () => {
  it('runs at most two tasks at once and frees slots after failures', async () => {
    let running = 0;
    let peak = 0;
    const task = (fail: boolean) => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      if (fail) throw new Error('boom');
      return 'ok';
    };
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => withRenderSlot(task(i % 2 === 0))));
    expect(peak).toBe(2);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
    expect(await withRenderSlot(async () => 'free')).toBe('free');
  });

  it('removes an aborted waiter from the queue without running its task', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = withRenderSlot(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = withRenderSlot(
      () =>
        new Promise<void>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    const controller = new AbortController();
    let cancelledRan = false;
    const cancelled = withRenderSlot(async () => {
      cancelledRan = true;
      return 'should-not-run';
    }, controller.signal);
    const follower = withRenderSlot(async () => 'follower');
    controller.abort(new Error('queue cancel'));
    await expect(cancelled).rejects.toThrow('queue cancel');
    releaseFirst();
    await first;
    await expect(follower).resolves.toBe('follower');
    releaseSecond();
    await second;
    expect(cancelledRan).toBe(false);
  });

  it('runs queued normal-priority tasks before low-priority tasks', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const order: string[] = [];
    const first = withRenderSlot(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = withRenderSlot(
      () =>
        new Promise<void>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    const low1 = withRenderSlot(
      async () => {
        order.push('low1');
      },
      undefined,
      { priority: 'low' },
    );
    const normal = withRenderSlot(
      async () => {
        order.push('normal');
      },
      undefined,
      { priority: 'normal' },
    );
    const low2 = withRenderSlot(
      async () => {
        order.push('low2');
      },
      undefined,
      { priority: 'low' },
    );
    releaseFirst();
    await first;
    await normal;
    releaseSecond();
    await second;
    await Promise.all([low1, low2]);
    expect(order).toEqual(['normal', 'low1', 'low2']);
  });
});
