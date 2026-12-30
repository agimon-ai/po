import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RuntimeMessageListener = (
  message: Record<string, unknown>,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean;

class FakeFileReader {
  result: string | null = null;
  onloadend: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = `data:video/webm;base64,${Buffer.from(buffer).toString('base64')}`;
      this.onloadend?.();
    });
  }
}

function createFakeStream() {
  const audioTrack = { stop: vi.fn() };
  const videoTrack = { stop: vi.fn() };
  return {
    audioTrack,
    videoTrack,
    stream: {
      getTracks: () => [audioTrack, videoTrack],
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [videoTrack],
    } as unknown as MediaStream,
  };
}

function createFakeMediaRecorderClass() {
  const instances: Array<{
    state: RecordingState;
    mimeType: string;
    ondataavailable: ((event: BlobEvent) => void) | null;
    onerror: ((event: Event) => void) | null;
    onstop: (() => void) | null;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    requestData: ReturnType<typeof vi.fn>;
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
    emitChunk: (bytes: Uint8Array<ArrayBuffer>) => void;
  }> = [];
  let startError: Error | undefined;

  class FakeMediaRecorder {
    state: RecordingState = 'inactive';
    mimeType = 'video/webm';
    ondataavailable: ((event: BlobEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onstop: (() => void) | null = null;
    private listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

    start = vi.fn(() => {
      if (startError) {
        throw startError;
      }
      this.state = 'recording';
    });

    requestData = vi.fn(() => {});

    stop = vi.fn(() => {
      if (this.state === 'inactive') {
        return;
      }
      this.state = 'inactive';
      this.onstop?.();
    });

    addEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    });

    removeEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      this.listeners.get(type)?.delete(listener);
    });

    emitChunk(bytes: Uint8Array<ArrayBuffer>): void {
      const blob = new Blob([bytes], { type: this.mimeType });
      const event = { data: blob } as unknown as BlobEvent;
      this.ondataavailable?.(event);
      for (const listener of this.listeners.get('dataavailable') ?? []) {
        if (typeof listener === 'function') {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      }
    }

    constructor() {
      instances.push(this);
    }
  }

  return {
    FakeMediaRecorder,
    instances,
    setStartError: (error: Error | undefined) => {
      startError = error;
    },
  };
}

function sendMessage(
  listener: RuntimeMessageListener,
  message: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    listener(message, {}, (response) => {
      resolve(response as Record<string, unknown>);
    });
  });
}

describe('MV3 recording producers', () => {
  const originalChrome = globalThis.chrome;
  const originalNavigator = globalThis.navigator;
  const originalMediaRecorder = globalThis.MediaRecorder;
  const originalFileReader = globalThis.FileReader;
  const originalFetch = globalThis.fetch;
  const originalLocation = globalThis.location;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    (globalThis as typeof globalThis & { FileReader: typeof FileReader }).FileReader =
      FakeFileReader as unknown as typeof FileReader;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'chrome', { value: originalChrome, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'MediaRecorder', {
      value: originalMediaRecorder,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'FileReader', { value: originalFileReader, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'fetch', { value: originalFetch, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'location', { value: originalLocation, configurable: true, writable: true });
  });

  it('offscreen streams chunks only, supports single-flight stop, and stops tracks', async () => {
    let runtimeListener: RuntimeMessageListener | undefined;
    const { stream, audioTrack, videoTrack } = createFakeStream();
    const { FakeMediaRecorder, instances } = createFakeMediaRecorderClass();
    const fetchMock = vi.fn<typeof fetch>(async () => ({ ok: true, status: 200 }) as Response);

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          onMessage: {
            addListener: vi.fn((listener: RuntimeMessageListener) => {
              runtimeListener = listener;
            }),
          },
          sendMessage: vi.fn(async () => ({})),
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        storage: { persist: vi.fn(async () => true) },
        mediaDevices: { getUserMedia: vi.fn(async () => stream) },
      },
    });
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: FakeMediaRecorder,
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    await import('../../src/extension/offscreen/offscreen.js');
    expect(runtimeListener).toBeDefined();

    const startResponse = await sendMessage(runtimeListener!, {
      type: 'OFFSCREEN_START_RECORDING',
      streamId: 'stream-1',
      serverUrl: 'http://localhost:9222',
      token: 'tok',
      browserId: 'browser-1',
      tabId: 7,
      mediaSource: 'tab',
      includeAudio: true,
    });
    expect(startResponse).toEqual({ success: true });

    const recorder = instances[0]!;
    recorder.emitChunk(new Uint8Array([1, 2, 3]));

    const stop1 = sendMessage(runtimeListener!, { type: 'OFFSCREEN_STOP_RECORDING' });
    const stop2 = sendMessage(runtimeListener!, { type: 'OFFSCREEN_STOP_RECORDING' });
    await vi.advanceTimersByTimeAsync(500);

    const [res1, res2] = await Promise.all([stop1, stop2]);
    expect(res1).toEqual({ success: true, data: '' });
    expect(res2).toEqual({ success: true, data: '' });
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(audioTrack.stop).toHaveBeenCalledOnce();
    expect(videoTrack.stop).toHaveBeenCalledOnce();

    const urls = fetchMock.mock.calls.map((call) =>
      typeof call[0] === 'string' ? call[0] : call[0] instanceof URL ? call[0].href : call[0].url,
    );
    expect(urls.some((u) => u.endsWith('/extension/recording/chunk'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/extension/recording'))).toBe(false);
  });

  it('offscreen stops tracks when MediaRecorder.start throws', async () => {
    let runtimeListener: RuntimeMessageListener | undefined;
    const { stream, audioTrack, videoTrack } = createFakeStream();
    const { FakeMediaRecorder, setStartError } = createFakeMediaRecorderClass();
    setStartError(new Error('recorder start boom'));

    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          onMessage: {
            addListener: vi.fn((listener: RuntimeMessageListener) => {
              runtimeListener = listener;
            }),
          },
          sendMessage: vi.fn(async () => ({})),
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        storage: { persist: vi.fn(async () => true) },
        mediaDevices: { getUserMedia: vi.fn(async () => stream) },
      },
    });
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: FakeMediaRecorder,
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: vi.fn(async () => ({ ok: true, status: 200 }) as Response),
    });

    await import('../../src/extension/offscreen/offscreen.js');
    const response = await sendMessage(runtimeListener!, {
      type: 'OFFSCREEN_START_RECORDING',
      streamId: 'stream-2',
      serverUrl: 'http://localhost:9222',
      browserId: 'browser-1',
      tabId: 7,
    });

    expect(response).toEqual({ success: false, error: 'recorder start boom' });
    expect(audioTrack.stop).toHaveBeenCalledOnce();
    expect(videoTrack.stop).toHaveBeenCalledOnce();
  });

  it('recorder stops tracks and handles single-flight stop', async () => {
    let runtimeListener: RuntimeMessageListener | undefined;
    const { stream, audioTrack, videoTrack } = createFakeStream();
    const { FakeMediaRecorder, instances } = createFakeMediaRecorderClass();
    const fetchMock = vi.fn<typeof fetch>(async () => ({ ok: true, status: 200 }) as Response);

    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: { search: '?targetTabId=12&serverUrl=http://localhost:9222&browserId=browser-2' },
    });
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        tabs: { getCurrent: vi.fn(async () => ({ id: 99, windowId: 5 })) },
        desktopCapture: {
          chooseDesktopMedia: vi.fn(
            (_sources: string[], cb: (id: string, opts: { canRequestAudioTrack: boolean }) => void) => {
              cb('desktop-stream', { canRequestAudioTrack: true });
            },
          ),
        },
        storage: {
          local: { set: vi.fn(async () => {}) },
          session: { get: vi.fn(async () => ({ browseLinkToken: 'tok' })) },
        },
        runtime: {
          onMessage: {
            addListener: vi.fn((listener: RuntimeMessageListener) => {
              runtimeListener = listener;
            }),
          },
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: { getUserMedia: vi.fn(async () => stream) },
      },
    });
    Object.defineProperty(globalThis, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: FakeMediaRecorder,
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    await import('../../src/extension/recorder/recorder.js');
    await vi.waitFor(() => expect(instances.length).toBe(1));

    const recorder = instances[0]!;
    recorder.emitChunk(new Uint8Array([4, 5, 6]));

    const stop1 = sendMessage(runtimeListener!, { type: 'RECORDER_STOP_RECORDING' });
    const stop2 = sendMessage(runtimeListener!, { type: 'RECORDER_STOP_RECORDING' });
    await vi.advanceTimersByTimeAsync(500);

    const [res1, res2] = await Promise.all([stop1, stop2]);
    expect(res1).toEqual({ success: true, data: '' });
    expect(res2).toEqual({ success: true, data: '' });
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(audioTrack.stop).toHaveBeenCalledOnce();
    expect(videoTrack.stop).toHaveBeenCalledOnce();
  });
});
