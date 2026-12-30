import { expect, it, vi } from 'vitest';

import type { PoWakeAlarm } from '../../../src/schemas/wakeAlarm';
import { withWakeAlarm } from '../../../src/services/wakeAlarm';
import { withWakeAlarm as withEdgeAlarm } from '../../../src/services/wakeAlarm/index.edge';

it('clamps Node timers against the injected clock and cancels on disarm, replacement and stop', async () => {
  vi.useFakeTimers();
  try {
    const handler = vi.fn(async () => undefined);
    let alarm!: PoWakeAlarm;
    const stop = await withWakeAlarm(
      { follow: vi.fn() },
      async (value) => {
        alarm = value;
        return value.onAlarm(handler);
      },
      undefined,
      () => 100,
    );
    await alarm.arm(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledOnce();
    await alarm.arm(105);
    await alarm.arm(Number.MAX_SAFE_INTEGER);
    await vi.advanceTimersByTimeAsync(2147483646);
    expect(handler).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(handler).toHaveBeenCalledTimes(2);
    await alarm.arm(101);
    await alarm.arm(undefined);
    expect(vi.getTimerCount()).toBe(0);
    await alarm.arm(101);
    await stop();
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      withWakeAlarm({ follow: vi.fn() }, async (value) => {
        await value.arm(1);
        throw new Error('activation');
      }),
    ).rejects.toThrow('activation');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

function edgeScope() {
  let bind!: () => void;
  let detach: (() => void) | undefined;
  const stop = vi.fn(() => detach?.());
  const follow = (_key: unknown, attach: (alarm: PoWakeAlarm) => () => void) => {
    bind = () => {
      detach?.();
      detach = attach({ arm: vi.fn(), onAlarm: vi.fn() });
    };
    bind();
    return stop;
  };
  return { scope: { follow } as Parameters<typeof withEdgeAlarm>[0], rebind: () => bind(), stop };
}

it('withdraws each edge binding and reports later activation failure once', async () => {
  const f = edgeScope();
  const first = vi.fn();
  const second = vi.fn();
  const error = vi.fn();
  const start = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockRejectedValueOnce('failed');
  const stop = await withEdgeAlarm(f.scope, start, error);
  f.rebind();
  f.rebind();
  await stop();
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(error).toHaveBeenCalledExactlyOnceWith('failed');
});

it('stops following on initial edge activation failure', async () => {
  const f = edgeScope();
  const error = vi.fn();
  await expect(
    withEdgeAlarm(
      f.scope,
      async () => {
        throw new Error('activation');
      },
      error,
    ),
  ).rejects.toThrow('activation');
  expect(f.stop).toHaveBeenCalledOnce();
  expect(error).not.toHaveBeenCalled();
});
