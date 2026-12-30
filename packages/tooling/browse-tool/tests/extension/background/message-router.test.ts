import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RuntimeMessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => boolean | void;

let originalChrome: typeof globalThis.chrome | undefined;

describe('MessageRouter recording forwarding', () => {
  let messageListeners: RuntimeMessageListener[];
  let tabRemovedListeners: Array<(tabId: number) => void>;
  let tabUpdatedListeners: Array<(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) => void>;
  let sendMessageMock: ReturnType<typeof vi.fn>;
  let windowsCreateMock: ReturnType<typeof vi.fn>;
  let windowsRemoveMock: ReturnType<typeof vi.fn>;
  let tabsRemoveMock: ReturnType<typeof vi.fn>;
  let getContextsMock: ReturnType<typeof vi.fn>;
  let createDocumentMock: ReturnType<typeof vi.fn>;
  let storageGetMock: ReturnType<typeof vi.fn>;
  let storageSetMock: ReturnType<typeof vi.fn>;
  let storageRemoveMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    messageListeners = [];
    tabRemovedListeners = [];
    tabUpdatedListeners = [];
    sendMessageMock = vi.fn();
    windowsCreateMock = vi.fn();
    windowsRemoveMock = vi.fn().mockResolvedValue(undefined);
    tabsRemoveMock = vi.fn().mockResolvedValue(undefined);
    getContextsMock = vi.fn().mockResolvedValue([]);
    createDocumentMock = vi.fn().mockResolvedValue(undefined);
    storageGetMock = vi.fn().mockResolvedValue({
      serverUrl: 'http://127.0.0.1:3235',
      browserId: 'browser-123',
    });
    storageSetMock = vi.fn().mockResolvedValue(undefined);
    storageRemoveMock = vi.fn().mockResolvedValue(undefined);
    originalChrome = globalThis.chrome;
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      runtime: {
        onMessage: {
          addListener: vi.fn((listener: RuntimeMessageListener) => {
            messageListeners.push(listener);
          }),
        },
        getURL: vi.fn((path: string) => `chrome-extension://extension-id/${path}`),
        getContexts: getContextsMock,
        ContextType: {
          OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT',
        },
        sendMessage: sendMessageMock,
      },
      storage: {
        local: {
          get: storageGetMock,
          set: storageSetMock,
          remove: storageRemoveMock,
        },
      },
      offscreen: {
        createDocument: createDocumentMock,
        Reason: {
          USER_MEDIA: 'USER_MEDIA',
          DISPLAY_MEDIA: 'DISPLAY_MEDIA',
          BLOBS: 'BLOBS',
        },
      },
      tabs: {
        remove: tabsRemoveMock,
        onRemoved: {
          addListener: vi.fn((listener: (tabId: number) => void) => {
            tabRemovedListeners.push(listener);
          }),
        },
        onUpdated: {
          addListener: vi.fn((listener: (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) => void) => {
            tabUpdatedListeners.push(listener);
          }),
        },
      },
      windows: {
        create: windowsCreateMock,
        remove: windowsRemoveMock,
      },
    } as unknown as typeof globalThis.chrome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it('starts a recorder page for a recording request and resolves when the recorder page reports success', async () => {
    let startResultReady = false;
    windowsCreateMock.mockImplementation(async () => {
      startResultReady = true;
      return { id: 901, tabs: [{ id: 900 }] };
    });
    storageGetMock.mockImplementation(async (key: string | string[]) => {
      if (key === 'activeRecordingPageStartResult') {
        return startResultReady
          ? {
              activeRecordingPageStartResult: {
                tabId: 42,
                success: true,
                recorderTabId: 900,
                recorderWindowId: 901,
              },
            }
          : {};
      }

      return {
        serverUrl: 'http://127.0.0.1:3235',
        browserId: 'browser-123',
      };
    });

    await import('../../../src/extension/background/message-router.js');

    const listener = messageListeners[0];
    expect(listener).toBeDefined();

    const sendResponse = vi.fn();
    expect(listener({ type: 'REQUEST_START_RECORDING', tabId: 42 }, {} as never, sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ success: true }));

    expect(windowsCreateMock).toHaveBeenCalledWith({
      url: expect.stringContaining('recorder.html?'),
      type: 'popup',
      focused: false,
      width: 420,
      height: 140,
    });
    expect(storageSetMock).toHaveBeenCalledWith({
      activeRecordingPageTabId: 900,
      activeRecordingPageWindowId: 901,
    });
    expect(storageRemoveMock).toHaveBeenCalledWith('activeRecordingPageStartResult');
  });

  it('forwards STOP_RECORDING to the recorder page first without closing the recorder tab', async () => {
    storageGetMock.mockResolvedValueOnce({
      activeRecordingPageTabId: 900,
    });
    sendMessageMock.mockImplementation((message: unknown, callback?: (response?: unknown) => void) => {
      callback?.({ success: true, data: 'video-data', message });
    });

    await import('../../../src/extension/background/message-router.js');

    const listener = messageListeners[0];
    const sendResponse = vi.fn();

    expect(listener({ type: 'STOP_RECORDING' }, {} as never, sendResponse)).toBe(true);
    await vi.waitFor(() =>
      expect(sendResponse).toHaveBeenCalledWith({
        success: true,
        data: 'video-data',
        message: { type: 'RECORDER_STOP_RECORDING' },
      }),
    );

    expect(sendMessageMock).toHaveBeenCalledWith({ type: 'RECORDER_STOP_RECORDING' }, expect.any(Function));
    expect(tabsRemoveMock).not.toHaveBeenCalled();
    expect(windowsRemoveMock).not.toHaveBeenCalled();
  });

  it('ignores offscreen-only recording messages in the background listener', async () => {
    await import('../../../src/extension/background/message-router.js');

    const listener = messageListeners[0];
    const sendResponse = vi.fn();

    expect(listener({ type: 'OFFSCREEN_STOP_RECORDING' }, {} as never, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('retries when the offscreen document initially returns no response', async () => {
    sendMessageMock
      .mockImplementationOnce((_message: unknown, callback?: (response?: unknown) => void) => {
        callback?.(undefined);
      })
      .mockImplementationOnce((message: unknown, callback?: (response?: unknown) => void) => {
        callback?.({ success: true, retried: true, message });
      });

    await import('../../../src/extension/background/message-router.js');

    const listener = messageListeners[0];
    const sendResponse = vi.fn();

    expect(listener({ type: 'STOP_RECORDING' }, {} as never, sendResponse)).toBe(true);
    await vi.waitFor(() =>
      expect(sendResponse).toHaveBeenCalledWith({
        success: true,
        retried: true,
        message: { type: 'OFFSCREEN_STOP_RECORDING' },
      }),
    );

    expect(sendMessageMock).toHaveBeenCalledTimes(2);
  });
});
