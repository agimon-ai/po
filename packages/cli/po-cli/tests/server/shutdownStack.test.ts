import { describe, expect, it, vi } from 'vitest';

import { isCleanUserStop, stopSandboxProviders } from '../../src/builders/server/shutdown';
import { createShutdownStack, runBoundedShutdownStep } from '../../src/builders/server/shutdownStack';

describe('shutdownStack', () => {
  it('shares one budget across stalled steps even when inner timeouts are disabled', async () => {
    const notice = vi.fn();
    const later = vi.fn();
    const stack = createShutdownStack({ notice, deadline: performance.now() + 30 });
    stack.push('blocked', () => new Promise<void>(() => {}), { timeoutMs: null });
    stack.push('later', later);
    await stack.runOrdered();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('blocked'));
    expect(later).toHaveBeenCalledOnce();
  });
  it('does not stop sandboxes on a crash or a restart without a termination signal', () => {
    expect(isCleanUserStop(false, AbortSignal.abort('crash'))).toBe(false);
    expect(isCleanUserStop(false, new AbortController().signal)).toBe(false);
    expect(isCleanUserStop(false, AbortSignal.abort('SIGTERM'))).toBe(true);
    expect(isCleanUserStop(true, new AbortController().signal)).toBe(true);
  });

  it('reports failed clean-stop hooks without skipping another provider', async () => {
    const notice = vi.fn();
    const onCleanStop = vi.fn(async () => undefined);
    await stopSandboxProviders(
      [
        { id: 'no-hook' },
        { id: 'engine', onCleanStop: () => Promise.reject(new Error('engine offline')) },
        { id: 'old-engine', onCleanStop: () => Promise.reject(new Error('engine offline')) },
        { id: 'healthy', onCleanStop },
      ],
      notice,
    );
    expect(onCleanStop).toHaveBeenCalledOnce();
    expect(notice.mock.calls).toEqual([
      ['Stopping the engine sandboxes failed: engine offline'],
      ['Stopping the old-engine sandboxes failed: engine offline'],
    ]);
  });

  it('runs registered steps in LIFO order with runLifo', async () => {
    const order: string[] = [];
    const notices: string[] = [];
    const stack = createShutdownStack({ notice: (message) => notices.push(message) });

    stack.push('first', () => {
      order.push('first');
    });
    stack.push('second', async () => {
      order.push('second');
    });
    stack.push('third', () => {
      order.push('third');
    });

    await stack.runLifo();

    expect(order).toEqual(['third', 'second', 'first']);
    expect(notices).toEqual([]);
  });

  it('runs registered steps in FIFO order with runOrdered and drains the stack', async () => {
    const order: string[] = [];
    const stack = createShutdownStack({ notice: () => {} });

    stack.push('first', () => {
      order.push('first');
    });
    stack.push('second', () => {
      order.push('second');
    });

    await stack.runOrdered();
    await stack.runOrdered();

    expect(order).toEqual(['first', 'second']);
  });

  it('isolates step failures so remaining steps still execute', async () => {
    const order: string[] = [];
    const notices: string[] = [];
    const stack = createShutdownStack({ notice: (message) => notices.push(message) });

    stack.push('step one', () => {
      order.push('one');
    });
    stack.push('failing step', () => {
      order.push('failing');
      throw new Error('boom');
    });
    stack.push('step three', () => {
      order.push('three');
    });

    await stack.runOrdered();

    expect(order).toEqual(['one', 'failing', 'three']);
    expect(notices).toEqual(['failing step failed: boom']);
  });

  it('bounds hanging steps with a timeout and continues to later steps', async () => {
    const order: string[] = [];
    const notices: string[] = [];
    const stack = createShutdownStack({
      notice: (message) => notices.push(message),
      defaultTimeoutMs: 25,
    });

    stack.push('hanging step', () => new Promise<void>(() => {}));
    stack.push('after hang', () => {
      order.push('after hang');
    });

    await stack.runOrdered();

    expect(order).toEqual(['after hang']);
    expect(notices).toEqual(['hanging step failed: hanging step exceeded 25ms']);
  });

  it('supports null timeoutMs for steps with their own internal deadlines', async () => {
    const notices: string[] = [];
    let completed = false;

    await runBoundedShutdownStep(
      'unbounded step',
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        completed = true;
      },
      (message) => notices.push(message),
      null,
    );

    expect(completed).toBe(true);
    expect(notices).toEqual([]);
  });
});
