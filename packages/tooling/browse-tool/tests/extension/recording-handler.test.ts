import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startRecordingHandler, stopRecordingHandler } from '../../src/extension/tools/handlers/recording.js';

let originalChrome: typeof globalThis.chrome | undefined;

describe('recording handlers', () => {
  beforeEach(() => {
    originalChrome = globalThis.chrome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it('starts recording through the background recorder page request', async () => {
    const setMock = vi.fn().mockResolvedValue(undefined);
    const getTabMock = vi.fn().mockResolvedValue({ windowId: 7 });
    let startResultReady = false;
    const getMock = vi.fn().mockImplementation(async (key: string | string[]) => {
      if (key === 'activeRecordingPageStartResult') {
        return startResultReady
          ? {
              activeRecordingPageStartResult: {
                tabId: 123,
                success: true,
              },
            }
          : {};
      }

      return {
        serverUrl: 'http://127.0.0.1:3258',
        browserId: 'browser-123',
      };
    });
    const createMock = vi.fn().mockImplementation(async () => {
      startResultReady = true;
      return { id: 22, tabs: [{ id: 33 }] };
    });
    const removeMock = vi.fn().mockResolvedValue(undefined);

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      storage: {
        local: {
          get: getMock,
          set: setMock,
          remove: removeMock,
        },
      },
      tabs: {
        update: vi.fn().mockResolvedValue(undefined),
        get: getTabMock,
      },
      windows: {
        update: vi.fn().mockResolvedValue(undefined),
        create: createMock,
      },
      runtime: {
        getURL: vi.fn((path: string) => `chrome-extension://extension-id/${path}`),
      },
    } as unknown as typeof globalThis.chrome;

    const result = await startRecordingHandler({}, {} as never, 123);

    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({ started: true, tabId: 123 }),
      },
    ]);
    expect(createMock).toHaveBeenCalledWith({
      url: expect.stringContaining('recorder.html?'),
      type: 'popup',
      focused: false,
      width: 420,
      height: 140,
    });
    expect(removeMock).toHaveBeenCalledWith('activeRecordingPageStartResult');
    expect(setMock).toHaveBeenCalledWith({ activeRecordingTabId: 123 });
  });

  it('stops recording even when the storage marker is missing', async () => {
    const removeMock = vi.fn().mockResolvedValue(undefined);

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({ activeRecordingPageTabId: 33 }),
          remove: removeMock,
        },
      },
      runtime: {
        sendMessage: vi.fn().mockResolvedValue({
          success: true,
          data: 'video-base64',
        }),
      },
    } as unknown as typeof globalThis.chrome;

    const result = await stopRecordingHandler({}, {} as never, 123);

    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({ stopped: true, videoBase64: 'video-base64' }),
      },
    ]);
    expect(removeMock).toHaveBeenCalledWith('activeRecordingTabId');
  });

  it('reports no recording when stop fails and there is no stored marker', async () => {
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          remove: vi.fn().mockResolvedValue(undefined),
        },
      },
      runtime: {
        sendMessage: vi.fn().mockRejectedValue(new Error('Receiving end does not exist.')),
      },
    } as unknown as typeof globalThis.chrome;

    const result = await stopRecordingHandler({}, {} as never, 123);

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'No recording in progress' }]);
  });

  it('returns a successful stop payload even when runtime stop reports an error', async () => {
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      storage: {
        local: {
          get: vi
            .fn()
            .mockResolvedValueOnce({ activeRecordingTabId: 123 })
            .mockResolvedValueOnce({ activeRecordingPageTabId: 33 }),
          remove: vi.fn().mockResolvedValue(undefined),
        },
      },
      runtime: {
        sendMessage: vi.fn().mockResolvedValue({
          success: false,
          error: 'Failed to stop recording: unknown error',
        }),
      },
    } as unknown as typeof globalThis.chrome;

    const result = await stopRecordingHandler({}, {} as never, 123);

    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({ stopped: true, stopError: 'Failed to stop recording: unknown error' }),
      },
    ]);
  });

  it('cleans up the recorder page after a successful stop when requested', async () => {
    const removeMock = vi.fn().mockResolvedValue(undefined);
    const tabsRemoveMock = vi.fn().mockResolvedValue(undefined);

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      storage: {
        local: {
          get: vi
            .fn()
            .mockResolvedValueOnce({ activeRecordingTabId: 123 })
            .mockResolvedValueOnce({ activeRecordingPageTabId: 33, activeRecordingPageWindowId: 44 }),
          remove: removeMock,
        },
      },
      tabs: {
        remove: tabsRemoveMock,
      },
      runtime: {
        sendMessage: vi.fn().mockResolvedValue({
          success: true,
          data: 'video-base64',
        }),
      },
    } as unknown as typeof globalThis.chrome;

    const result = await stopRecordingHandler({ cleanupUi: true }, {} as never, 123);

    expect(result.isError).toBeUndefined();
    expect(tabsRemoveMock).toHaveBeenCalledWith(33);
    expect(removeMock).toHaveBeenCalledWith('activeRecordingTabId');
    expect(removeMock).toHaveBeenCalledWith(['activeRecordingPageTabId', 'activeRecordingPageWindowId']);
  });
});
