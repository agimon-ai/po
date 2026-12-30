import { beforeEach, describe, expect, it, vi } from 'vitest';

type Result<T> = ({ status: 'success' } & T) | { status: 'error'; message: string };
interface FakeBuffer {
  sampleRate: number;
  numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

const audio = vi.hoisted(() => {
  const state = {
    platform: 'android',
    listeners: new Map<string, (event: object) => void>(),
    observe: vi.fn(),
    permission: 'Granted',
    notificationPermission: 'Granted',
    /** Native calls that throw instead of returning a result. */
    throws: new Set<string>(),
    startResult: { status: 'success' } as Result<object>,
    stopResult: { status: 'success', paths: ['/doc/po/recordings/voice.wav'], size: 0.5, duration: 3 } as Result<{
      paths: string[];
      size: number;
      duration: number;
    }>,
    lastResult: null as null | { paths: string[]; size: number; duration: number },
    recorders: [] as FakeRecorder[],
    notificationStop: undefined as undefined | (() => void),
    sessionActivity: [] as boolean[],
    shown: [] as unknown[],
    hidden: 0,
    sources: [] as FakeSource[],
    contextOptions: [] as unknown[],
  };

  class FakeRecorder {
    fileOptions: unknown;
    callbackOptions: unknown;
    onReady: ((event: { buffer: FakeBuffer }) => void) | undefined;
    onErrorCallback: ((event: { message: string }) => void) | undefined;
    started = 0;
    stopped = 0;
    fileOutputDisabled = 0;
    constructor() {
      state.recorders.push(this);
    }
    static consumeLastRecordingResult = () => state.lastResult;
    enableFileOutput(options: unknown) {
      this.fileOptions = options;
      return { status: 'success' };
    }
    disableFileOutput() {
      this.fileOutputDisabled += 1;
    }
    onAudioReady(options: unknown, callback: (event: { buffer: FakeBuffer }) => void) {
      this.callbackOptions = options;
      this.onReady = callback;
      return { status: 'success' };
    }
    clearOnAudioReady() {
      this.onReady = undefined;
    }
    onError(callback: (event: { message: string }) => void) {
      this.onErrorCallback = callback;
    }
    clearOnError() {
      this.onErrorCallback = undefined;
    }
    isRecording() {
      return this.started > this.stopped && !state.lastResult;
    }
    isPaused() {
      return false;
    }
    async start() {
      this.started += 1;
      if (state.throws.has('start')) throw new Error('Recorder start crashed');
      return state.startResult;
    }
    async stop() {
      this.stopped += 1;
      if (state.throws.has('stop')) throw new Error('Recorder stop crashed');
      // Mirrors native: stopping a recorder that never started reports an error.
      if (this.started === 0) return { status: 'error', message: 'Recorder is not in recording state.' };
      return state.stopResult;
    }
    getCurrentDuration() {
      return 1.5;
    }
  }

  class FakeSource {
    buffer: unknown;
    onEnded: (() => void) | null = null;
    started = 0;
    stopped = 0;
    constructor() {
      state.sources.push(this);
    }
    connect() {}
    start() {
      this.started += 1;
    }
    stop() {
      this.stopped += 1;
      this.onEnded?.();
    }
  }

  class FakeContext {
    state = 'running';
    destination = {};
    constructor(options?: unknown) {
      state.contextOptions.push(options);
    }
    createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
      return {
        numberOfChannels,
        length,
        sampleRate,
        copied: undefined as Float32Array | undefined,
        copyToChannel(source: Float32Array) {
          this.copied = source;
        },
      };
    }
    createBufferSource() {
      return new FakeSource();
    }
    async resume() {
      this.state = 'running';
    }
    async close() {
      this.state = 'closed';
    }
  }

  return { state, FakeRecorder, FakeContext };
});

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return audio.state.platform;
    },
  },
}));

vi.mock('react-native-audio-api', () => ({
  AudioContext: audio.FakeContext,
  AudioRecorder: audio.FakeRecorder,
  AudioManager: {
    setAudioSessionOptions: vi.fn(),
    setAudioSessionActivity: async (enabled: boolean) => {
      if (audio.state.throws.has('session')) throw new Error('Audio session unavailable');
      audio.state.sessionActivity.push(enabled);
    },
    addSystemEventListener(name: string, listener: (event: object) => void) {
      audio.state.listeners.set(name, listener);
      return { remove: () => audio.state.listeners.delete(name) };
    },
    observeAudioInterruptions: (enabled: boolean) => audio.state.observe(enabled),
    checkRecordingPermissions: async () => audio.state.permission,
    requestRecordingPermissions: async () => audio.state.permission,
    requestNotificationPermissions: async () => audio.state.notificationPermission,
  },
  RecordingNotificationManager: {
    isActive: async () => audio.state.shown.length > audio.state.hidden,
    addEventListener: (_name: string, callback: () => void) => {
      audio.state.notificationStop = callback;
      return { remove: () => (audio.state.notificationStop = undefined) };
    },
    show: async (info: unknown) => {
      if (audio.state.throws.has('show')) throw new Error('Foreground service refused');
      audio.state.shown.push(info);
    },
    hide: async () => {
      audio.state.hidden += 1;
      if (audio.state.throws.has('hide')) throw new Error('Notification hide failed');
    },
  },
  BitDepth: { Bit16: 0 },
  FileDirectory: { Document: 0, Cache: 1 },
  FileFormat: { Wav: 0 },
  FilePreset: { Low: { sampleRate: 22_050, bitRate: 48_000, bitDepth: 0, flacCompressionLevel: 0, iosQuality: 1 } },
}));

const { NativeReleaseError } = await import('../src/dataTypes/nativeReleaseError');
const { NativePcmPlayer, NativeRecording, subscribeInterruptions, decodePcm16, encodePcm16 } =
  await import('../src/services/nativeAudio');

function buffer(samples: number[], sampleRate = 16_000, numberOfChannels = 1): FakeBuffer {
  return { sampleRate, numberOfChannels, getChannelData: () => Float32Array.from(samples) };
}

function handlers() {
  return { onPcm: vi.fn<(pcm: Uint8Array) => void>(), onEnded: vi.fn() };
}

beforeEach(() => {
  Object.assign(audio.state, {
    platform: 'android',
    listeners: new Map<string, (event: object) => void>(),
    observe: vi.fn(),
    permission: 'Granted',
    notificationPermission: 'Granted',
    throws: new Set<string>(),
    startResult: { status: 'success' },
    stopResult: { status: 'success', paths: ['/doc/po/recordings/voice.wav'], size: 0.5, duration: 3 },
    lastResult: null,
    recorders: [],
    notificationStop: undefined,
    sessionActivity: [],
    shown: [],
    hidden: 0,
    sources: [],
  });
});

describe('PCM encoding', () => {
  it('writes clipped s16le samples and reads them back', () => {
    const pcm = encodePcm16(Float32Array.from([0, 1, -1, 2, -0.5]));
    const view = new DataView(pcm.buffer);
    expect([0, 1, 2, 3, 4].map((index) => view.getInt16(index * 2, true))).toEqual([
      0, 32_767, -32_768, 32_767, -16_384,
    ]);
    expect(Array.from(decodePcm16(pcm))).toEqual([0, 32_767 / 32_768, -1, 32_767 / 32_768, -0.5]);
  });

  it('refuses empty or odd-length audio', () => {
    expect(() => decodePcm16(new Uint8Array())).toThrow('empty or incomplete');
    expect(() => decodePcm16(new Uint8Array(3))).toThrow('empty or incomplete');
  });
});

describe('NativeRecording', () => {
  it('does not acquire after a cancelled permission grant', async () => {
    const controller = new AbortController();
    const pending = NativeRecording.start(handlers(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(audio.state.recorders).toHaveLength(0);
  });

  it('drains a late native grant and surfaces an unconfirmed stop', async () => {
    const controller = new AbortController();
    vi.spyOn(audio.FakeRecorder.prototype, 'start').mockImplementationOnce(async function (
      this: InstanceType<typeof audio.FakeRecorder>,
    ) {
      this.started++;
      controller.abort();
      return { status: 'success' as const };
    });
    audio.state.throws.add('stop');
    await expect(NativeRecording.start(handlers(), controller.signal)).rejects.toBeInstanceOf(NativeReleaseError);
    expect(audio.state.recorders[0]?.stopped).toBe(1);
    expect(audio.state.shown).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('observes service and permission independently, fencing stale PCM on abort', async () => {
    const controller = new AbortController();
    const events = handlers();
    const recording = await NativeRecording.start(events, controller.signal);
    const callback = audio.state.recorders[0]?.onReady;
    await expect(recording.getRecordingDiagnostics()).resolves.toEqual({
      recording: true,
      foregroundServiceActive: true,
      microphoneRevoked: false,
    });
    audio.state.permission = 'Denied';
    await expect(recording.getRecordingDiagnostics()).resolves.toMatchObject({ microphoneRevoked: true });
    controller.abort();
    callback?.({ buffer: buffer([1]) });
    await recording.stop();
    recording.assertReleased();
    expect(events.onPcm).not.toHaveBeenCalled();
    expect(audio.state.recorders[0]?.stopped).toBe(1);
  });

  it('does not equate a saved file with release of a still active recorder', async () => {
    const recording = await NativeRecording.start(handlers());
    vi.spyOn(audio.state.recorders[0]!, 'isRecording').mockReturnValue(true);
    await recording.stop();
    expect(() => recording.assertReleased()).toThrow(NativeReleaseError);
  });

  it('observes interruption starts and external route changes until unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeInterruptions(listener);
    audio.state.listeners.get('interruption')?.({ type: 'began' });
    audio.state.listeners.get('interruption')?.({ type: 'ended' });
    audio.state.listeners.get('routeChange')?.({ reason: 'CategoryChange' });
    audio.state.listeners.get('routeChange')?.({ reason: 'OldDeviceUnavailable' });
    unsubscribe();
    unsubscribe();
    expect(listener.mock.calls).toEqual([['interruption'], ['route-change']]);
    expect(audio.state.listeners.size).toBe(0);
    expect(audio.state.observe.mock.calls).toEqual([[true], [false]]);
  });

  it('does not start without microphone permission', async () => {
    audio.state.permission = 'Denied';
    await expect(NativeRecording.start(handlers())).rejects.toThrow('Microphone access is off');
    expect(audio.state.recorders).toHaveLength(0);
  });

  it('does not start on Android without notification permission, which shows the status and Stop control', async () => {
    audio.state.notificationPermission = 'Denied';
    await expect(NativeRecording.start(handlers())).rejects.toThrow('Notifications are off');
    expect(audio.state.recorders).toHaveLength(0);
  });

  it('does not need notification permission on iOS', async () => {
    audio.state.platform = 'ios';
    audio.state.notificationPermission = 'Denied';
    await expect(NativeRecording.start(handlers())).resolves.toMatchObject({ state: 'recording' });
  });

  it('records a 16 kHz mono WAV to documents, streams PCM, and shows a Stop notification on Android', async () => {
    const events = handlers();
    const recording = await NativeRecording.start(events);
    const [recorder] = audio.state.recorders;
    expect(recording.state).toBe('recording');
    expect(recorder?.fileOptions).toMatchObject({
      format: 0,
      channelCount: 1,
      directory: 0,
      subDirectory: 'po/recordings',
      preset: { sampleRate: 16_000, bitDepth: 0 },
    });
    expect(recorder?.callbackOptions).toEqual({ sampleRate: 16_000, bufferLength: 1_600, channelCount: 1 });
    expect(audio.state.shown).toEqual([expect.objectContaining({ showStopAction: true })]);

    recorder?.onReady?.({ buffer: buffer([0.5]) });
    expect(events.onPcm).toHaveBeenCalledWith(encodePcm16(Float32Array.from([0.5])));
  });

  it('stops once and returns the file on disk', async () => {
    const recording = await NativeRecording.start(handlers());
    const [first, second] = await Promise.all([recording.stop(), recording.stop()]);
    expect(first).toEqual({ paths: ['/doc/po/recordings/voice.wav'], durationSeconds: 3, sizeMb: 0.5 });
    expect(second).toBe(first);
    expect(audio.state.recorders[0]?.stopped).toBe(1);
    expect(audio.state.hidden).toBe(1);
    expect(recording.state).toBe('stopped');
  });

  it('takes the natively stopped file when the notification Stop action ends the recording', async () => {
    const events = handlers();
    await NativeRecording.start(events);
    audio.state.lastResult = { paths: ['/doc/po/recordings/voice.wav'], size: 1, duration: 9 };
    audio.state.notificationStop?.();
    await vi.waitFor(() => expect(events.onEnded).toHaveBeenCalledOnce());
    expect(events.onEnded).toHaveBeenCalledWith({
      paths: ['/doc/po/recordings/voice.wav'],
      durationSeconds: 9,
      sizeMb: 1,
    });
    expect(audio.state.recorders[0]?.stopped).toBe(0);
  });

  it('finalizes the file and reports a recorder error such as a full disk', async () => {
    const events = handlers();
    await NativeRecording.start(events);
    audio.state.recorders[0]?.onErrorCallback?.({ message: 'Failed to write audio data: no space left' });
    await vi.waitFor(() => expect(events.onEnded).toHaveBeenCalledOnce());
    expect(events.onEnded).toHaveBeenCalledWith(
      expect.objectContaining({
        paths: ['/doc/po/recordings/voice.wav'],
        error: 'Failed to write audio data: no space left',
      }),
    );
  });

  it('stops instead of sending PCM in an unexpected format', async () => {
    const events = handlers();
    await NativeRecording.start(events);
    audio.state.recorders[0]?.onReady?.({ buffer: buffer([0.5], 48_000) });
    await vi.waitFor(() => expect(events.onEnded).toHaveBeenCalledOnce());
    expect(events.onPcm).not.toHaveBeenCalled();
    expect(events.onEnded.mock.calls[0]?.[0]).toMatchObject({
      error: 'Microphone delivered 48000 Hz with 1 channels.',
    });
  });

  it('reports a failed start without showing a notification', async () => {
    audio.state.startResult = { status: 'error', message: 'Failed to start native recorder' };
    await expect(NativeRecording.start(handlers())).rejects.toThrow('Failed to start native recorder');
    expect(audio.state.shown).toHaveLength(0);
    expect(audio.state.recorders[0]?.fileOutputDisabled).toBe(1);
  });

  it.each(['session', 'start'])('releases the recorder when startup throws at %s', async (step) => {
    audio.state.throws.add(step);
    await expect(NativeRecording.start(handlers())).rejects.toThrow();
    const [recorder] = audio.state.recorders;
    expect(recorder?.fileOutputDisabled).toBe(1);
    expect(recorder?.onReady).toBeUndefined();
    expect(recorder?.onErrorCallback).toBeUndefined();
    expect(audio.state.shown).toHaveLength(0);
  });

  it('stops the started recorder and removes the notification when the Android service is refused', async () => {
    audio.state.throws.add('show');
    await expect(NativeRecording.start(handlers())).rejects.toThrow('Foreground service refused');
    expect(audio.state.recorders[0]?.stopped).toBe(1);
    expect(audio.state.recorders[0]?.fileOutputDisabled).toBe(1);
    expect(audio.state.hidden).toBe(1);
    expect(audio.state.notificationStop).toBeUndefined();
  });

  it('returns a thrown native stop as an error and still releases the recorder', async () => {
    const recording = await NativeRecording.start(handlers());
    audio.state.throws.add('stop');
    await expect(recording.stop()).resolves.toEqual({
      paths: [],
      durationSeconds: 0,
      sizeMb: 0,
      error: 'Recorder stop crashed',
    });
    expect(audio.state.recorders[0]?.fileOutputDisabled).toBe(1);
    expect(audio.state.hidden).toBe(1);
    expect(recording.state).toBe('stopped');
  });

  it('keeps the file but reports a notification that would not hide', async () => {
    const recording = await NativeRecording.start(handlers());
    audio.state.throws.add('hide');
    await expect(recording.stop()).resolves.toEqual({
      paths: ['/doc/po/recordings/voice.wav'],
      durationSeconds: 3,
      sizeMb: 0.5,
      error: 'Notification hide failed',
    });
  });

  it('reports a recorder error even when stopping it also throws', async () => {
    const events = handlers();
    await NativeRecording.start(events);
    audio.state.throws.add('stop');
    audio.state.recorders[0]?.onErrorCallback?.({ message: 'Microphone disconnected' });
    await vi.waitFor(() => expect(events.onEnded).toHaveBeenCalledOnce());
    expect(events.onEnded).toHaveBeenCalledWith(expect.objectContaining({ error: 'Recorder stop crashed' }));
  });

  it('reports a missing file instead of an empty success after the notification Stop action', async () => {
    const events = handlers();
    await NativeRecording.start(events);
    audio.state.notificationStop?.();
    await vi.waitFor(() => expect(events.onEnded).toHaveBeenCalledOnce());
    expect(events.onEnded).toHaveBeenCalledWith({
      paths: [],
      durationSeconds: 0,
      sizeMb: 0,
      error: 'The recording file is missing.',
    });
  });

  it('reports a stop that returned no file as missing', async () => {
    const recording = await NativeRecording.start(handlers());
    audio.state.stopResult = { status: 'success', paths: [], size: 0, duration: 0 };
    await expect(recording.stop()).resolves.toMatchObject({ error: 'The recording file is missing.' });
  });

  it('does not use the Android notification on iOS', async () => {
    audio.state.platform = 'ios';
    const recording = await NativeRecording.start(handlers());
    await recording.stop();
    expect(audio.state.shown).toHaveLength(0);
    expect(audio.state.hidden).toBe(0);
  });
});

describe('NativePcmPlayer', () => {
  it('plays 16 kHz PCM and settles when it ends', async () => {
    const player = new NativePcmPlayer();
    const playback = await player.play(encodePcm16(Float32Array.from([0.25, -0.25])));
    const [source] = audio.state.sources;
    expect(source?.buffer).toMatchObject({ numberOfChannels: 1, length: 2, sampleRate: 16_000 });
    // The native source node does not resample by buffer rate, so the context must run at 16 kHz too.
    expect(audio.state.contextOptions.at(-1)).toEqual({ sampleRate: 16_000 });
    expect(source?.started).toBe(1);
    source?.onEnded?.();
    await expect(playback.completion).resolves.toBe('completed');
  });

  it('settles once as stopped when stopped early', async () => {
    const player = new NativePcmPlayer();
    const playback = await player.play(encodePcm16(Float32Array.from([0.25])));
    playback.stop();
    playback.stop();
    await expect(playback.completion).resolves.toBe('stopped');
    expect(audio.state.sources[0]?.stopped).toBe(1);
    await player.close();
  });
});
