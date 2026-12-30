import { describe, expect, it, vi } from 'vitest';

import { createSessionAvatarController } from '../../src/web/lib/sessionAvatarController';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createSessionAvatarController', () => {
  it('handles StrictMode mount/dispose/remount, revokes late fulfills, and ignores late rejects', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    let call = 0;
    const signals: AbortSignal[] = [];
    const load = vi.fn((_id: string, _v: string, signal: AbortSignal) => {
      signals.push(signal);
      call += 1;
      return call === 1 ? first.promise : second.promise;
    });
    const revoke = vi.fn();
    const states: Array<Readonly<Record<string, string>>> = [];
    const controller = createSessionAvatarController({
      load,
      revoke,
      onChange: (next) => states.push(next),
    });

    controller.mount();
    controller.sync([{ key: 'h1:ada:v1', version: 'v1', candidates: ['s1'] }]);
    expect(load).toHaveBeenCalledTimes(1);

    // StrictMode unmount disposes, aborts first request, and emits {}.
    controller.dispose();
    expect(signals[0]?.aborted).toBe(true);
    expect(states.at(-1)).toEqual({});

    // Remount starts a fresh request.
    controller.mount();
    controller.sync([{ key: 'h1:ada:v1', version: 'v1', candidates: ['s1'] }]);
    expect(load).toHaveBeenCalledTimes(2);

    // Late fulfill from disposed epoch is revoked immediately and never published.
    first.resolve('blob:stale');
    await Promise.resolve();
    await Promise.resolve();
    expect(revoke).toHaveBeenCalledWith('blob:stale');
    expect(states.at(-1)).toEqual({});

    // Active fulfill publishes URL.
    second.resolve('blob:live');
    await Promise.resolve();
    await Promise.resolve();
    expect(states.at(-1)).toEqual({ 'h1:ada:v1': 'blob:live' });

    // Dispose revokes live URL.
    controller.dispose();
    expect(revoke).toHaveBeenCalledWith('blob:live');
    expect(states.at(-1)).toEqual({});
  });

  it('hands off across candidates on error or stall timeout, schedules bounded retries, and resets budget on new candidate', async () => {
    const timers: Array<{ delay: number; fn: () => void; cancelled: boolean }> = [];
    const schedule = (fn: () => void, delay: number) => {
      const entry = { delay, fn, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    };

    const requests: Array<{ id: string; d: ReturnType<typeof deferred<string>>; signal: AbortSignal }> = [];
    const load = vi.fn((id: string, _v: string, signal: AbortSignal) => {
      const d = deferred<string>();
      requests.push({ id, d, signal });
      return d.promise;
    });
    const revoke = vi.fn();
    const states: Array<Readonly<Record<string, string>>> = [];

    const controller = createSessionAvatarController({
      load,
      revoke,
      onChange: (next) => states.push(next),
      schedule,
      retryDelaysMs: [100, 200],
      loadTimeoutMs: 500,
    });

    controller.mount();
    controller.sync([{ key: 'local:ada:v1', version: 'v1', candidates: ['s1', 's2'] }]);
    expect(requests.map((r) => r.id)).toEqual(['s1']);

    // s1 stalls -> timeout fires -> aborts s1 and hands off to s2.
    const timeout1 = timers.find((t) => t.delay === 500 && !t.cancelled)!;
    timeout1.fn();
    expect(requests[0]!.signal.aborted).toBe(true);
    expect(requests.map((r) => r.id)).toEqual(['s1', 's2']);

    // Stale s1 rejection after timeout is ignored.
    requests[0]!.d.reject(new Error('late error'));
    await Promise.resolve();
    expect(requests).toHaveLength(2);

    // s2 rejects -> schedules first retry (100ms).
    requests[1]!.d.reject(new Error('503'));
    await Promise.resolve();
    await Promise.resolve();
    const retry1 = timers.find((t) => t.delay === 100 && !t.cancelled)!;
    expect(retry1).toBeDefined();

    // Retry fires -> tries s1 then s2 again.
    retry1.fn();
    expect(requests.map((r) => r.id)).toEqual(['s1', 's2', 's1']);
    requests[2]!.d.reject(new Error('503'));
    await Promise.resolve();
    await Promise.resolve();
    expect(requests.map((r) => r.id)).toEqual(['s1', 's2', 's1', 's2']);
    requests[3]!.d.reject(new Error('503'));
    await Promise.resolve();
    await Promise.resolve();

    // Second retry (200ms) -> exhausts retries.
    const retry2 = timers.find((t) => t.delay === 200 && !t.cancelled)!;
    expect(retry2).toBeDefined();
    retry2.fn();
    requests[4]!.d.reject(new Error('503'));
    await Promise.resolve();
    await Promise.resolve();
    requests[5]!.d.reject(new Error('503'));
    await Promise.resolve();
    await Promise.resolve();

    // New candidate s3 arrives -> resets retry budget and immediately loads s3!
    controller.sync([{ key: 'local:ada:v1', version: 'v1', candidates: ['s1', 's2', 's3'] }]);
    expect(requests.at(-1)?.id).toBe('s3');
    requests.at(-1)!.d.resolve('blob:from-s3');
    await Promise.resolve();
    await Promise.resolve();
    expect(states.at(-1)).toEqual({ 'local:ada:v1': 'blob:from-s3' });

    // Pruning revokes URL and emits {}.
    controller.sync([]);
    expect(revoke).toHaveBeenCalledWith('blob:from-s3');
    expect(states.at(-1)).toEqual({});
  });

  it('recovers an exhausted portrait once without reloading the same profile on another host', async () => {
    const load = vi
      .fn<(id: string) => Promise<string>>()
      .mockRejectedValueOnce(new TypeError('workspace unavailable'))
      .mockResolvedValueOnce('blob:paired')
      .mockResolvedValueOnce('blob:local');
    const onChange = vi.fn();
    const controller = createSessionAvatarController({ load, onChange, retryDelaysMs: [] });
    const wanted = [
      { key: 'local:po:v1', version: 'v1', candidates: ['s1'] },
      { key: 'paired:po:v1', version: 'v1', candidates: ['paired:s1'] },
    ];
    controller.mount();
    controller.sync(wanted);
    await Promise.resolve();
    expect(onChange).toHaveBeenLastCalledWith({ 'paired:po:v1': 'blob:paired' });
    controller.sync(wanted);
    expect(load).toHaveBeenCalledTimes(2);
    controller.recover();
    controller.recover();
    await Promise.resolve();
    controller.recover();
    expect(load.mock.calls.map(([id]) => id)).toEqual(['s1', 'paired:s1', 's1']);
    expect(onChange).toHaveBeenLastCalledWith({ 'paired:po:v1': 'blob:paired', 'local:po:v1': 'blob:local' });
    controller.dispose();
  });
});
