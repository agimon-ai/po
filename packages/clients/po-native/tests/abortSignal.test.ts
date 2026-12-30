import { afterEach, describe, expect, it, vi } from 'vitest';

import { installAbortSignalExtensions } from '../src/adapters/abortSignal';

/** The shape React Native installs from `abort-controller`: no throwIfAborted, no any, abort() drops its reason. */
class LegacySignal extends EventTarget {
  aborted = false;
  reason: unknown = undefined;
}
class LegacyController {
  signal = new LegacySignal();
  abort() {
    this.signal.aborted = true;
    this.signal.dispatchEvent(new Event('abort'));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function installOnLegacy() {
  vi.stubGlobal('AbortSignal', LegacySignal);
  vi.stubGlobal('AbortController', LegacyController);
  installAbortSignalExtensions();
}

describe('AbortSignal extensions on the React Native polyfill', () => {
  it('throws an AbortError from throwIfAborted only once aborted', () => {
    installOnLegacy();
    const controller = new AbortController();
    expect(() => controller.signal.throwIfAborted()).not.toThrow();
    controller.abort();
    expect(() => controller.signal.throwIfAborted()).toThrow(expect.objectContaining({ name: 'AbortError' }));
  });

  it('combines signals with AbortSignal.any', () => {
    installOnLegacy();
    const first = new AbortController();
    const second = new AbortController();
    const combined = AbortSignal.any([first.signal, second.signal]);
    expect(combined.aborted).toBe(false);
    second.abort();
    expect(combined.aborted).toBe(true);

    const already = new AbortController();
    already.abort();
    expect(AbortSignal.any([already.signal, first.signal]).aborted).toBe(true);
  });
});
