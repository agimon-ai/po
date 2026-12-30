import { describe, expect, it, vi } from 'vitest';

import { createBrowserCallback, runBrowserCallback, waitWithAbortSignal } from '../../src/web/services/browserCallback';

describe('browserCallback', () => {
  it('resolves once, ignores duplicate settlements, and runs cleanup', async () => {
    const cleanup = vi.fn();
    const result = await runBrowserCallback<string>(({ resolve, reject }) => {
      resolve('first');
      resolve('second');
      reject(new Error('late error'));
      return cleanup;
    });
    expect(result).toBe('first');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('rejects with the original error value when rejected or thrown synchronously', async () => {
    const original = new DOMException('Mic denied', 'NotAllowedError');
    await expect(
      runBrowserCallback(({ reject }) => {
        reject(original);
      }),
    ).rejects.toBe(original);

    const syncError = new Error('boom');
    await expect(
      runBrowserCallback(() => {
        throw syncError;
      }),
    ).rejects.toBe(syncError);
  });

  it('runs cleanup when interrupted via AbortSignal', async () => {
    const controller = new AbortController();
    const cleanup = vi.fn();
    const pending = runBrowserCallback<void>(() => cleanup, { signal: controller.signal });
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('createBrowserCallback exposes single-shot resolve and reject', async () => {
    const resolved = createBrowserCallback<number>();
    resolved.resolve(42);
    resolved.resolve(99);
    await expect(resolved.promise).resolves.toBe(42);

    const rejected = createBrowserCallback<number>();
    const reason = new Error('failed');
    rejected.reject(reason);
    rejected.resolve(1);
    await expect(rejected.promise).rejects.toBe(reason);
  });

  it('waitWithAbortSignal removes abort listener when promise settles first', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(waitWithAbortSignal(Promise.resolve('ok'), controller.signal)).resolves.toBe('ok');
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('waitWithAbortSignal preserves signal.reason when aborted before or during wait', async () => {
    const aborted = new AbortController();
    const reason = new DOMException('Already aborted', 'AbortError');
    aborted.abort(reason);
    await expect(waitWithAbortSignal(new Promise(() => undefined), aborted.signal)).rejects.toBe(reason);

    const controller = new AbortController();
    const lateReason = new DOMException('Late abort', 'AbortError');
    const pending = waitWithAbortSignal(new Promise(() => undefined), controller.signal);
    controller.abort(lateReason);
    await expect(pending).rejects.toBe(lateReason);
  });
});
