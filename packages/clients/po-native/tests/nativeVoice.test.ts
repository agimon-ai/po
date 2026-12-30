import { beforeEach, describe, expect, it, vi } from 'vitest';

const hardware = vi.hoisted(() => ({
  start: vi.fn(),
  diagnostics: vi.fn(),
  subscribe: vi.fn(),
  play: vi.fn(),
  close: vi.fn(),
}));
vi.mock('../src/services/nativeAudio', () => ({
  NativeRecording: { start: hardware.start },
  getRecordingDiagnostics: hardware.diagnostics,
  subscribeInterruptions: hardware.subscribe,
  NativePcmPlayer: class {
    play = hardware.play;
    close = hardware.close;
  },
}));
import { NativeReleaseError } from '../src/dataTypes/nativeReleaseError';
import { createNativeAudioSession } from '../src/services/nativeVoice';

const result = { paths: ['documents/voice.wav'], durationSeconds: 2, sizeMb: 0.1 };
const handlers = () => ({ onPcm: vi.fn(), onEnded: vi.fn() });

beforeEach(() => {
  vi.resetAllMocks();
  hardware.close.mockResolvedValue(undefined);
});

describe('native session hardware binding', () => {
  it('finalizes recording before stopping narration and releases the player for reusable Live handoff', async () => {
    const order: string[] = [];
    let finalize!: () => void;
    hardware.start.mockResolvedValue({
      assertReleased: vi.fn(),
      stop: async () => {
        order.push('finalize');
        await new Promise<void>((resolve) => {
          finalize = resolve;
        });
        return result;
      },
    });
    hardware.play.mockResolvedValue({ stop: () => order.push('stop narration'), completion: new Promise(() => {}) });
    hardware.close.mockImplementation(async () => {
      order.push('close player');
    });
    const session = createNativeAudioSession();
    await session.startRecording(handlers());
    await session.playPcm(new Uint8Array([0, 1]));
    const handoff = session.prepareRealtime();
    await Promise.resolve();
    expect(order).toEqual(['finalize']);
    finalize();
    await handoff;
    expect(order).toEqual(['finalize', 'stop narration', 'close player']);
    hardware.start.mockResolvedValue({ assertReleased: vi.fn(), stop: vi.fn().mockResolvedValue(result) });
    await session.startRecording(handlers());
    await session.close();
  });

  it('does not request recording on construction and preserves durable stop results', async () => {
    const session = createNativeAudioSession();
    expect(hardware.start).not.toHaveBeenCalled();
    const stop = vi.fn().mockResolvedValue(result);
    hardware.start.mockResolvedValue({ assertReleased: vi.fn(), stop });
    const capture = await session.startRecording(handlers());
    expect(await capture.stop()).toBe(result);
    await session.startRecording(handlers());
    await session.close();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('forwards PCM and spontaneous recording results and permits another capture', async () => {
    hardware.start.mockResolvedValue({ assertReleased: vi.fn(), stop: vi.fn().mockResolvedValue(result) });
    const session = createNativeAudioSession();
    const events = handlers();
    await session.startRecording(events);
    const bound = hardware.start.mock.calls[0][0];
    const pcm = new Uint8Array([0, 1]);
    bound.onPcm(pcm);
    bound.onEnded(result);
    expect(events.onPcm).toHaveBeenCalledWith(pcm);
    expect(events.onEnded).toHaveBeenCalledWith(result);
    await session.startRecording(handlers());
    await session.close();
  });

  it('stops playback and closes once, rejecting further hardware use', async () => {
    const playback = { stop: vi.fn(), completion: new Promise(() => {}) };
    hardware.play.mockResolvedValue(playback);
    const session = createNativeAudioSession();
    const pcm = new Uint8Array([0, 1]);
    expect(await session.playPcm(pcm)).toBe(playback);
    expect(hardware.play).toHaveBeenCalledWith(pcm);
    await Promise.all([session.close(), session.close()]);
    expect(playback.stop).toHaveBeenCalledOnce();
    expect(hardware.close).toHaveBeenCalledOnce();
    await expect(session.startRecording(handlers())).rejects.toThrow('closed');
    await expect(session.playPcm(pcm)).rejects.toThrow('closed');
  });

  it('finalizes a recording whose start races cleanup', async () => {
    let resolve!: (value: { assertReleased: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }) => void;
    hardware.start.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const session = createNativeAudioSession();
    const starting = session.startRecording(handlers());
    const stopped = expect(starting).rejects.toThrow('closed');
    const closing = session.close();
    const stop = vi.fn().mockResolvedValue(result);
    resolve({ stop, assertReleased: vi.fn() });
    await stopped;
    await closing;
    expect(stop).toHaveBeenCalled();
    expect(hardware.close).toHaveBeenCalledOnce();
  });

  it('aborts a pending grant and waits for its release before handing audio to Live', async () => {
    const session = createNativeAudioSession();
    const source = new AbortController();
    const stop = vi.fn().mockResolvedValue(result);
    let grant!: () => void;
    hardware.start.mockReturnValue(
      new Promise((resolve) => {
        grant = () => resolve({ stop, assertReleased: vi.fn() });
      }),
    );
    const events = handlers();
    const started = expect(session.startRecording(events, source.signal)).rejects.toThrow('cancelled');
    source.abort();
    expect(hardware.start.mock.calls[0][1].aborted).toBe(true);
    hardware.start.mock.calls[0][0].onPcm(new Uint8Array());
    expect(events.onPcm).not.toHaveBeenCalled();
    const takeover = session.prepareRealtime();
    expect(session.prepareRealtime()).toBe(takeover);
    await expect(session.startRecording(handlers())).rejects.toThrow('busy');
    expect(hardware.close).not.toHaveBeenCalled();
    grant();
    await Promise.all([started, takeover]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('exposes active recorder diagnostics and interruptions without treating diagnostics as proof', async () => {
    const session = createNativeAudioSession();
    const error = new NativeReleaseError({ message: 'uncertain' });
    const current = {
      stop: vi.fn().mockResolvedValue(result),
      assertReleased() {
        throw error;
      },
    };
    hardware.start.mockResolvedValue(current);
    const listener = vi.fn();
    session.subscribeInterruptions!(listener);
    expect(hardware.subscribe).toHaveBeenCalledWith(listener);
    await session.startRecording(handlers());
    await session.getRecordingDiagnostics!();
    expect(hardware.diagnostics).toHaveBeenCalledWith(current);
    await expect(session.releaseCapture!()).rejects.toBe(error);
    await expect(session.prepareRealtime()).rejects.toBe(error);
    await expect(session.startRecording(handlers())).rejects.toThrow('busy');
    expect(current.stop).toHaveBeenCalledOnce();
  });

  it('permits retry after denied permission but latches uncertain acquisition failures', async () => {
    const session = createNativeAudioSession();
    const error = new NativeReleaseError({ message: 'uncertain' });
    hardware.start.mockRejectedValueOnce(new Error('denied')).mockRejectedValueOnce(error);
    await expect(session.startRecording(handlers())).rejects.toThrow('denied');
    await expect(session.startRecording(handlers())).rejects.toBe(error);
    await expect(session.close()).rejects.toBe(error);
  });

  it('waits out an in-flight playback start and stops it before releasing the route', async () => {
    const session = createNativeAudioSession();
    let grant!: () => void;
    const stop = vi.fn();
    hardware.play.mockReturnValue(
      new Promise((resolve) => {
        grant = () => resolve({ stop, completion: new Promise(() => {}) });
      }),
    );
    const playing = expect(session.playPcm(new Uint8Array([0, 1]))).rejects.toThrow('closed');
    const takeover = session.prepareRealtime();
    await Promise.resolve();
    await Promise.resolve();
    expect(hardware.close).not.toHaveBeenCalled();
    grant();
    await Promise.all([playing, takeover]);
    expect(stop).toHaveBeenCalledOnce();
    expect(hardware.close).toHaveBeenCalledOnce();
  });

  it('joins active cancellation and fences stale callbacks after takeover', async () => {
    const session = createNativeAudioSession();
    const first = { stop: vi.fn().mockResolvedValue(result), assertReleased: vi.fn() };
    const next = { stop: vi.fn().mockResolvedValue(result), assertReleased: vi.fn() };
    hardware.start.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const events = handlers();
    const source = new AbortController();
    const handle = await session.startRecording(events, source.signal);
    const callbacks = hardware.start.mock.calls[0][0];
    source.abort();
    await session.releaseCapture!();
    await session.startRecording(handlers());
    callbacks.onEnded(result);
    callbacks.onPcm(new Uint8Array());
    await handle.stop();
    expect(first.stop).toHaveBeenCalledOnce();
    expect(next.stop).not.toHaveBeenCalled();
    expect(events.onEnded).not.toHaveBeenCalled();
    expect(events.onPcm).not.toHaveBeenCalled();
    await session.close();
    expect(next.stop).toHaveBeenCalledOnce();
  });
});
