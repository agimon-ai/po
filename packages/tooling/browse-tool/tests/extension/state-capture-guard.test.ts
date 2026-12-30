import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetNetworkCapture, listNetworkRequestsHandler } from '../../src/extension/tools/handlers/state.js';

type DebuggerEventListener = (source: chrome.debugger.Debuggee, eventName: string, params?: object) => void;

describe('network capture concurrent start guard', () => {
  let originalChrome: typeof globalThis.chrome | undefined;
  let listeners: Set<DebuggerEventListener>;

  beforeEach(() => {
    originalChrome = globalThis.chrome;
    listeners = new Set();
  });

  afterEach(async () => {
    await forgetNetworkCapture(606);
    vi.restoreAllMocks();
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it('discards an in-flight capture start when forgetNetworkCapture is called concurrently', async () => {
    let releaseEnable!: () => void;
    const attach = vi.fn(async () => {});
    const detach = vi.fn(async () => {});
    const sendCommand = vi.fn(async (_target: chrome.debugger.Debuggee, method: string) => {
      if (method === 'Network.enable') {
        await new Promise<void>((resolve) => {
          releaseEnable = resolve;
        });
      }
      return {};
    });

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: {
        get: vi.fn(async () => ({ id: 606, url: 'https://example.test/app' })),
      },
      debugger: {
        attach,
        detach,
        sendCommand,
        onEvent: {
          addListener: vi.fn((listener: DebuggerEventListener) => listeners.add(listener)),
          removeListener: vi.fn((listener: DebuggerEventListener) => listeners.delete(listener)),
        },
      },
    } as unknown as typeof globalThis.chrome;

    const starting = listNetworkRequestsHandler(
      { captureResponseBodies: true, captureId: 'capture_one', urlPattern: '/api/' },
      {},
      606,
    );

    await vi.waitFor(() => expect(listeners.size).toBe(1));

    const forgetting = forgetNetworkCapture(606);
    releaseEnable();

    await Promise.all([starting, forgetting]);

    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
  });

  it('keeps only the latest capture when two starts race on the same tab', async () => {
    let releaseFirstEnable!: () => void;
    let enableCalls = 0;
    const attach = vi.fn(async () => {});
    const detach = vi.fn(async () => {});
    const sendCommand = vi.fn(async (_target: chrome.debugger.Debuggee, method: string) => {
      if (method === 'Network.enable') {
        enableCalls += 1;
        if (enableCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstEnable = resolve;
          });
        }
      }
      return {};
    });

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: {
        get: vi.fn(async () => ({ id: 606, url: 'https://example.test/app' })),
      },
      debugger: {
        attach,
        detach,
        sendCommand,
        onEvent: {
          addListener: vi.fn((listener: DebuggerEventListener) => listeners.add(listener)),
          removeListener: vi.fn((listener: DebuggerEventListener) => listeners.delete(listener)),
        },
      },
    } as unknown as typeof globalThis.chrome;

    const first = listNetworkRequestsHandler(
      { captureResponseBodies: true, captureId: 'capture_first', urlPattern: '/api/' },
      {},
      606,
    );
    const second = listNetworkRequestsHandler(
      { captureResponseBodies: true, captureId: 'capture_second', urlPattern: '/api/' },
      {},
      606,
    );

    await vi.waitFor(() => expect(enableCalls).toBe(1));
    releaseFirstEnable();

    await Promise.all([first, second]);

    expect(listeners.size).toBe(1);
    expect(attach).toHaveBeenCalledOnce();

    await forgetNetworkCapture(606);
    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
  });
});
