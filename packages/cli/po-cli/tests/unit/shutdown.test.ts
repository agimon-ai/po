import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createSessionFinalizers,
  disposeSession,
  waitForSessionShutdown,
  isCleanUserStop,
  stopSandboxProviders,
  withShutdownDeadline,
} from '../../src/builders/server/shutdown';

afterEach(() => vi.useRealTimers());
describe('shutdown deadlines', () => {
  it('joins a previously unregistered session beyond its wait deadline before releasing providers', async () => {
    vi.useFakeTimers();
    const finalizers = createSessionFinalizers();
    const pending = Promise.withResolvers<void>();
    const dispose = vi.fn(() => pending.promise);
    const cleanup = finalizers.run('one', dispose);
    const timeout = expect(waitForSessionShutdown('one', cleanup, 'host_shutdown')).rejects.toThrow('exceeded');
    const release = vi.fn();
    const shutdown = finalizers.drain().then(release);
    await vi.advanceTimersByTimeAsync(8000);
    await timeout;
    expect(release).not.toHaveBeenCalled();
    expect(finalizers.run('one', dispose)).toBe(cleanup);
    pending.resolve();
    await shutdown;
    expect(dispose).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });
  it.each(['sweep', 'host_shutdown'] as const)('allows three individually timely phases during %s', async (origin) => {
    vi.useFakeTimers();
    const phase = () => new Promise<void>((resolve) => setTimeout(resolve, 1_500));
    const notice = vi.fn();
    const cleanup = disposeSession('idle', phase, phase, phase, notice);
    const drain = waitForSessionShutdown('idle', cleanup, origin).catch((error: unknown) => error);
    const stop = expect(waitForSessionShutdown('idle', cleanup)).rejects.toThrow('exceeded 2000ms');
    await vi.advanceTimersByTimeAsync(4_500);
    await stop;
    expect(await drain).toBeUndefined();
    expect(notice).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['sweep', 'host_shutdown'] as const)('bounds a hung %s at eight seconds', async (origin) => {
    vi.useFakeTimers();
    const hung = new Promise<void>(() => {});
    const failed = vi.fn();
    const drain = waitForSessionShutdown('idle', hung, origin).catch(failed);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await drain;
    expect(failed).toHaveBeenCalledWith(new Error("Session 'idle' shutdown exceeded 8000ms"));
  });

  it('clears the deadline when a phase succeeds', async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    await withShutdownDeadline(close, 'fixture');
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves synchronous and asynchronous failures', async () => {
    const failure = new Error('close failed');
    await expect(
      withShutdownDeadline(() => {
        throw failure;
      }, 'fixture'),
    ).rejects.toBe(failure);
    await expect(withShutdownDeadline(() => Promise.reject(failure), 'fixture')).rejects.toBe(failure);
  });

  it.each(['resolve', 'reject', 'hang'])('bounds the wait but tracks every original disposal: %s', async (outcome) => {
    vi.useFakeTimers();
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const runtime = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    let closeApi!: () => void;
    const api = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          closeApi = resolve;
        }),
    );
    let clean!: () => void;
    const artifacts = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          clean = resolve;
        }),
    );
    const notice = vi.fn();
    const cleanup = disposeSession('one', runtime, api, artifacts, notice);
    const settled = vi.fn();
    void cleanup.then(settled, settled);
    const deadline = expect(waitForSessionShutdown('one', cleanup)).rejects.toThrow('exceeded 2000ms');
    await vi.advanceTimersByTimeAsync(2000);
    await deadline;
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('runtime shutdown exceeded 2000ms'));
    expect(api).toHaveBeenCalledOnce();
    if (outcome === 'resolve') finish();
    if (outcome === 'reject') fail(new Error('late runtime failure'));
    closeApi();
    await vi.advanceTimersByTimeAsync(0);
    expect(artifacts).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    clean();
    await vi.advanceTimersByTimeAsync(3000);
    if (outcome === 'resolve') await expect(cleanup).resolves.toBeUndefined();
    if (outcome === 'reject')
      await expect(cleanup).rejects.toMatchObject({ errors: [new Error('late runtime failure')] });
    if (outcome === 'hang') expect(settled).not.toHaveBeenCalled();
    expect(runtime).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows later cleanup after a stalled phase and observes its late rejection', async () => {
    vi.useFakeTimers();
    let rejectLate!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, reject) => {
      rejectLate = reject;
    });
    const phases: string[] = [];
    const shutdown = (async () => {
      try {
        await withShutdownDeadline(() => pending, 'session', 20);
      } catch (error) {
        phases.push((error as Error).message);
      }
      await withShutdownDeadline(
        () => {
          phases.push('MCP closed');
        },
        'MCP',
        20,
      );
    })();
    await vi.advanceTimersByTimeAsync(20);
    await shutdown;
    rejectLate(new Error('late failure'));
    await Promise.resolve();
    expect(phases).toEqual(['session exceeded 20ms', 'MCP closed']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('clean user stop', () => {
  const aborted = (reason?: unknown) => {
    const controller = new AbortController();
    controller.abort(reason);
    return controller.signal;
  };

  it('is a normal exit or a termination signal, never an idle restart or a crash', () => {
    // Exit 0 from the shutdown promise sets cleanShutdown.
    expect(isCleanUserStop(true, new AbortController().signal)).toBe(true);
    // SIGINT or SIGTERM aborts without a reason.
    expect(isCleanUserStop(false, aborted())).toBe(true);
    // An idle restart resolves exit 75: cleanShutdown stays false and nothing aborts.
    expect(isCleanUserStop(false, new AbortController().signal)).toBe(false);
    // The process guards stop with the reason 'crash'.
    expect(isCleanUserStop(false, aborted('crash'))).toBe(false);
  });

  it('runs every provider hook together and reports a failure without blocking the rest', async () => {
    const order: string[] = [];
    const notice = vi.fn();
    await stopSandboxProviders(
      [
        { id: 'plain' },
        {
          id: 'broken',
          onCleanStop: async () => {
            order.push('broken');
            throw new Error('engine gone');
          },
        },
        {
          id: 'container',
          onCleanStop: async () => {
            order.push('container');
          },
        },
      ],
      notice,
    );
    expect(order).toEqual(['broken', 'container']);
    expect(notice).toHaveBeenCalledExactlyOnceWith('Stopping the broken sandboxes failed: engine gone');
  });
});
