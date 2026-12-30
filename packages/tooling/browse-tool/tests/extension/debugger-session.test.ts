import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cdpClick } from '../../src/extension/tools/handlers/cdp-input.js';
import { handleDialogHandler } from '../../src/extension/tools/handlers/emulation.js';
import { acquireDebuggerSession, forgetDebuggerSession } from '../../src/extension/utils/debuggerSession.js';

let originalChrome: typeof globalThis.chrome | undefined;

describe('extension debugger session sharing', () => {
  beforeEach(() => {
    originalChrome = globalThis.chrome;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it('shares one debugger attachment between an armed dialog handler and CDP click', async () => {
    const listeners = new Set<
      (source: chrome.debugger.Debuggee, eventName: string, params?: Record<string, unknown>) => void
    >();
    const attach = vi.fn(async () => {});
    const detach = vi.fn(async () => {});
    const sendCommand = vi.fn(async (_target: chrome.debugger.Debuggee, method: string) => {
      if (method === 'Page.handleJavaScriptDialog') {
        throw new Error('No dialog is showing');
      }
      return {};
    });

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      debugger: {
        attach,
        detach,
        sendCommand,
        onEvent: {
          addListener: vi.fn((listener) => listeners.add(listener)),
          removeListener: vi.fn((listener) => listeners.delete(listener)),
        },
      },
    } as unknown as typeof globalThis.chrome;

    const armed = await handleDialogHandler({ accept: true, timeout: 5_000 }, {} as never, 101);
    expect(armed.isError).not.toBe(true);

    await cdpClick(101, { x: 10, y: 20 });

    expect(attach).toHaveBeenCalledOnce();
    expect(detach).not.toHaveBeenCalled();

    sendCommand.mockImplementation(async () => ({}));
    const [listener] = listeners;
    listener?.({ tabId: 101 }, 'Page.javascriptDialogOpening');
    await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
  });

  it('handles a dialog that is already open without leaving the debugger attached', async () => {
    const attach = vi.fn(async () => {});
    const detach = vi.fn(async () => {});
    const sendCommand = vi.fn(async () => ({}));

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      debugger: {
        attach,
        detach,
        sendCommand,
        onEvent: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
    } as unknown as typeof globalThis.chrome;

    const result = await handleDialogHandler({ accept: false }, {} as never, 202);

    expect(result.content[0]).toMatchObject({ type: 'text', text: 'Open dialog dismissed' });
    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 202 },
      'Page.handleJavaScriptDialog',
      expect.objectContaining({ accept: false }),
    );
    expect(detach).toHaveBeenCalledOnce();
  });

  it('re-attaches after Chrome detaches the debugger on its own', async () => {
    const attach = vi.fn(async () => {});
    const detach = vi.fn(async () => {});
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      debugger: { attach, detach },
    } as unknown as typeof globalThis.chrome;

    const releaseHeld = await acquireDebuggerSession(303);
    forgetDebuggerSession(303);
    const releaseNext = await acquireDebuggerSession(303);

    expect(attach).toHaveBeenCalledTimes(2);
    await releaseNext();
    await releaseHeld();
    expect(detach).toHaveBeenCalledOnce();
  });

  it('waits for an in-flight detach to finish before re-attaching', async () => {
    const events: string[] = [];
    let finishDetach!: () => void;
    const attach = vi.fn(async () => {
      events.push('attach');
    });
    const detach = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          events.push('detach:start');
          finishDetach = () => {
            events.push('detach:end');
            resolve();
          };
        }),
    );
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      debugger: { attach, detach },
    } as unknown as typeof globalThis.chrome;

    const releaseFirst = await acquireDebuggerSession(404);
    const releasing = releaseFirst();
    await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());

    const acquiringNext = acquireDebuggerSession(404);
    await Promise.resolve();
    await Promise.resolve();
    expect(attach).toHaveBeenCalledOnce();

    finishDetach();
    await releasing;
    const releaseNext = await acquiringNext;
    expect(events).toEqual(['attach', 'detach:start', 'detach:end', 'attach']);

    const finishSecondDetach = () => {
      events.push('detach2:end');
    };
    detach.mockImplementationOnce(async () => {
      finishSecondDetach();
    });
    await releaseNext();
  });

  it('serializes concurrent dialog handler starts on the same tab without leaking listeners', async () => {
    const listeners = new Set<
      (source: chrome.debugger.Debuggee, eventName: string, params?: Record<string, unknown>) => void
    >();
    let releaseFirstEnable!: () => void;
    let enableCount = 0;
    const attach = vi.fn(async () => {});
    const detach = vi.fn(async () => {});
    const sendCommand = vi.fn(async (_target: chrome.debugger.Debuggee, method: string) => {
      if (method === 'Page.enable') {
        enableCount += 1;
        if (enableCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstEnable = resolve;
          });
        }
        return {};
      }
      if (method === 'Page.handleJavaScriptDialog') {
        throw new Error('No dialog is showing');
      }
      return {};
    });

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      debugger: {
        attach,
        detach,
        sendCommand,
        onEvent: {
          addListener: vi.fn((listener) => listeners.add(listener)),
          removeListener: vi.fn((listener) => listeners.delete(listener)),
        },
      },
    } as unknown as typeof globalThis.chrome;

    const first = handleDialogHandler({ accept: true, timeout: 5_000 }, {} as never, 505);
    const second = handleDialogHandler({ accept: false, timeout: 5_000 }, {} as never, 505);

    await vi.waitFor(() => expect(enableCount).toBe(1));
    releaseFirstEnable();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.isError).not.toBe(true);
    expect(secondResult.isError).not.toBe(true);
    expect(listeners.size).toBe(1);

    sendCommand.mockImplementation(async () => ({}));
    const [activeListener] = listeners;
    activeListener?.({ tabId: 505 }, 'Page.javascriptDialogOpening');
    await vi.waitFor(() => expect(listeners.size).toBe(0));
    await vi.waitFor(() => expect(detach).toHaveBeenCalledTimes(2));
  });
});
