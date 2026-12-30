import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RECORDING_MAX_DURATION_MS,
  RECORDING_MAX_QUEUED_BYTES,
  RECORDING_MAX_QUEUED_CHUNKS,
  RECORDING_MAX_TOTAL_BYTES,
  createBoundedRecordingSession,
  stopStreamTracks,
} from '../../src/extension/utils/recordingStream.js';

interface MockTrack {
  stop: ReturnType<typeof vi.fn>;
}

function createMockStream(tracks: MockTrack[] = [{ stop: vi.fn() }, { stop: vi.fn() }]): {
  stream: MediaStream;
  tracks: MockTrack[];
} {
  return {
    stream: {
      getTracks: () => tracks,
      getAudioTracks: () => tracks.slice(0, 1),
      getVideoTracks: () => tracks.slice(1),
    } as unknown as MediaStream,
    tracks,
  };
}

function createMockRecorder() {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  let state: RecordingState = 'inactive';

  const emit = (type: string, event: Event) => {
    for (const listener of listeners.get(type) ?? []) {
      if (typeof listener === 'function') {
        listener(event);
      } else {
        listener.handleEvent(event);
      }
    }
  };

  const recorder = {
    mimeType: 'video/webm',
    get state() {
      return state;
    },
    ondataavailable: null as ((event: BlobEvent) => void) | null,
    onerror: null as ((event: Event) => void) | null,
    onstop: null as (() => void) | null,
    addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      listeners.get(type)?.delete(listener);
    }),
    start: vi.fn(() => {
      state = 'recording';
    }),
    requestData: vi.fn(() => {}),
    stop: vi.fn(() => {
      if (state === 'inactive') {
        return;
      }
      state = 'inactive';
      recorder.onstop?.();
    }),
    emitChunk(size: number) {
      const event = { data: { size } } as unknown as BlobEvent;
      recorder.ondataavailable?.(event);
      emit('dataavailable', event);
    },
    emitError(message: string) {
      const event = { error: { message } } as unknown as Event;
      recorder.onerror?.(event);
    },
  };

  return recorder;
}

describe('recordingStream', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('uses the planned default caps', () => {
    expect(RECORDING_MAX_QUEUED_CHUNKS).toBe(4);
    expect(RECORDING_MAX_QUEUED_BYTES).toBe(16 * 1024 * 1024);
    expect(RECORDING_MAX_DURATION_MS).toBe(30 * 60 * 1000);
    expect(RECORDING_MAX_TOTAL_BYTES).toBe(512 * 1024 * 1024);
  });

  it('stops all tracks even if one track throws', () => {
    const t1 = {
      stop: vi.fn(() => {
        throw new Error('boom');
      }),
    };
    const t2 = { stop: vi.fn() };
    const { stream } = createMockStream([t1, t2]);

    stopStreamTracks(stream);

    expect(t1.stop).toHaveBeenCalledOnce();
    expect(t2.stop).toHaveBeenCalledOnce();
  });

  it('streams chunks FIFO without retaining duplicate blobs and stops tracks', async () => {
    vi.useFakeTimers();
    const { stream, tracks } = createMockStream();
    const recorder = createMockRecorder();
    const uploaded: Array<{ size: number; mimeType: string; index: number }> = [];

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk: async (blob, mimeType, chunkIndex) => {
        uploaded.push({ size: blob.size, mimeType, index: chunkIndex });
      },
      flushTimeoutMs: 50,
    });

    session.start();
    recorder.emitChunk(100);
    recorder.emitChunk(200);
    recorder.emitChunk(0); // ignored empty chunk

    const resultPromise = session.stop();
    await vi.advanceTimersByTimeAsync(50);
    await expect(resultPromise).resolves.toBe('');

    expect(uploaded).toEqual([
      { size: 100, mimeType: 'video/webm', index: 0 },
      { size: 200, mimeType: 'video/webm', index: 1 },
    ]);
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(tracks[1]?.stop).toHaveBeenCalledOnce();
    expect(session.getStats()).toMatchObject({
      acceptedChunks: 2,
      uploadedChunks: 2,
      queuedChunks: 0,
      queuedBytes: 0,
      totalBytes: 300,
      state: 'finalized',
    });
  });

  it('enforces single-flight stop across concurrent callers', async () => {
    vi.useFakeTimers();
    const { stream } = createMockStream();
    const recorder = createMockRecorder();

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk: async () => {},
      flushTimeoutMs: 50,
    });

    session.start();
    const p1 = session.stop();
    const p2 = session.stop();
    expect(p1).toBe(p2);

    await vi.advanceTimersByTimeAsync(50);
    await expect(p1).resolves.toBe('');
    expect(recorder.stop).toHaveBeenCalledOnce();
  });

  it('rejects late chunks after finalization', async () => {
    vi.useFakeTimers();
    const { stream } = createMockStream();
    const recorder = createMockRecorder();
    const uploadChunk = vi.fn(async () => {});

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk,
      flushTimeoutMs: 50,
    });

    session.start();
    recorder.emitChunk(64);
    const stopPromise = session.stop();
    await vi.advanceTimersByTimeAsync(50);
    await expect(stopPromise).resolves.toBe('');

    recorder.emitChunk(128);
    expect(uploadChunk).toHaveBeenCalledTimes(1);
    expect(session.getStats().acceptedChunks).toBe(1);
    expect(session.getStats().totalBytes).toBe(64);
  });

  it('fails explicitly and stops tracks when queued chunk limit is exceeded', async () => {
    const { stream, tracks } = createMockStream();
    const recorder = createMockRecorder();
    let releaseUpload!: () => void;
    const uploadChunk = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseUpload = resolve;
        }),
    );

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk,
      limits: { maxQueuedChunks: 4 },
    });

    session.start();
    recorder.emitChunk(10); // in-flight (1)
    recorder.emitChunk(10); // queued (2)
    recorder.emitChunk(10); // queued (3)
    recorder.emitChunk(10); // queued (4)
    recorder.emitChunk(10); // overflows -> triggers failure & stops recorder

    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(tracks[1]?.stop).toHaveBeenCalledOnce();

    releaseUpload();
    await expect(session.stop()).rejects.toThrow(/chunk limit exceeded/i);
    expect(session.getStats().queuedChunks).toBe(0);
    expect(session.getStats().queuedBytes).toBe(0);
  });

  it('fails explicitly when queued byte limit is exceeded', async () => {
    const { stream, tracks } = createMockStream();
    const recorder = createMockRecorder();
    let releaseUpload!: () => void;
    const uploadChunk = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseUpload = resolve;
        }),
    );

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk,
      limits: { maxQueuedBytes: 100 },
    });

    session.start();
    recorder.emitChunk(60);
    recorder.emitChunk(50); // 60 + 50 > 100

    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    releaseUpload();
    await expect(session.stop()).rejects.toThrow(/byte limit exceeded/i);
  });

  it('fails explicitly when total output size cap is exceeded', async () => {
    const { stream, tracks } = createMockStream();
    const recorder = createMockRecorder();

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk: async () => {},
      limits: { maxTotalBytes: 100 },
    });

    session.start();
    recorder.emitChunk(60);
    await Promise.resolve();
    recorder.emitChunk(45); // 60 + 45 > 100

    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    await expect(session.stop()).rejects.toThrow(/maximum size exceeded/i);
  });

  it('fails explicitly and stops tracks when maximum duration elapses', async () => {
    vi.useFakeTimers();
    const { stream, tracks } = createMockStream();
    const recorder = createMockRecorder();

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk: async () => {},
      limits: { maxDurationMs: 1_000 },
    });

    session.start();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    await expect(session.stop()).rejects.toThrow(/maximum duration exceeded/i);
  });

  it('shuts down tracks when recorder.start throws', () => {
    const { stream, tracks } = createMockStream();
    const recorder = createMockRecorder();
    recorder.start.mockImplementation(() => {
      throw new Error('start failed');
    });

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk: async () => {},
    });

    expect(() => session.start()).toThrow('start failed');
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(tracks[1]?.stop).toHaveBeenCalledOnce();
  });

  it('fails explicitly and clears queued chunks on upload error', async () => {
    const { stream, tracks } = createMockStream();
    const recorder = createMockRecorder();
    const uploadChunk = vi.fn(async () => {
      throw new Error('HTTP 500');
    });

    const session = createBoundedRecordingSession({
      recorder: recorder as unknown as MediaRecorder,
      stream,
      uploadChunk,
    });

    session.start();
    recorder.emitChunk(50);
    recorder.emitChunk(50);

    await expect(session.stop()).rejects.toThrow('HTTP 500');
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(tracks[1]?.stop).toHaveBeenCalledOnce();
    expect(session.getStats().queuedChunks).toBe(0);
    expect(session.getStats().queuedBytes).toBe(0);
  });
});
