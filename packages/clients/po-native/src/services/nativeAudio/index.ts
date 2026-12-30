import { t } from '@agimon-ai/po-core/native';
import { Deferred, Effect, Exit } from 'effect';
import { Platform } from 'react-native';
import {
  AudioContext,
  AudioManager,
  AudioRecorder,
  BitDepth,
  FileDirectory,
  FileFormat,
  FilePreset,
  RecordingNotificationManager,
  type AudioBuffer,
  type AudioBufferSourceNode,
  type AudioEventSubscription,
  type FileInfo,
} from 'react-native-audio-api';

import { NativeReleaseError } from '../../dataTypes/nativeReleaseError';

/** The voice media wire format: signed 16-bit little-endian mono PCM at 16 kHz. */
export const NATIVE_PCM_SAMPLE_RATE = 16_000;
export const NATIVE_PCM_CHANNELS = 1;
const PCM_BYTES_PER_SAMPLE = 2;
const PCM_MAXIMUM = 32_767;
const PCM_MINIMUM = -32_768;
/** 100 ms of 16 kHz audio per PCM callback. */
const PCM_CALLBACK_FRAMES = 1_600;
/** Under the app's document directory, so the OS does not purge it like the cache. */
const RECORDING_SUBDIRECTORY = 'po/recordings';

export type NativeRecordingState = 'starting' | 'recording' | 'stopping' | 'stopped';

/** What the native recorder wrote to disk. `error` is set when the recording failed or its file is missing. */
export interface NativeRecordingResult {
  paths: string[];
  durationSeconds: number;
  sizeMb: number;
  error?: string;
}

export interface NativeRecordingHandlers {
  /** One chunk of 16 kHz mono s16le PCM. Delivered only while JavaScript runs; the file does not depend on it. */
  onPcm(pcm: Uint8Array): void;
  /** The recording ended without `stop()`: the Android notification Stop action or a recorder error. Must not throw. */
  onEnded(result: NativeRecordingResult): void;
}

export function encodePcm16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * PCM_BYTES_PER_SAMPLE);
  const view = new DataView(bytes.buffer);
  samples.forEach((value, index) => {
    const sample = Math.max(-1, Math.min(1, value));
    view.setInt16(
      index * PCM_BYTES_PER_SAMPLE,
      sample < 0 ? Math.round(sample * -PCM_MINIMUM) : Math.round(sample * PCM_MAXIMUM),
      true,
    );
  });
  return bytes;
}

export function decodePcm16(pcm: Uint8Array): Float32Array<ArrayBuffer> {
  if (pcm.byteLength === 0 || pcm.byteLength % PCM_BYTES_PER_SAMPLE !== 0) {
    throw new Error('Voice audio is empty or incomplete.');
  }
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Float32Array(pcm.byteLength / PCM_BYTES_PER_SAMPLE);
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * PCM_BYTES_PER_SAMPLE, true) / -PCM_MINIMUM;
  }
  return samples;
}

function recordingResult(info: FileInfo | null, error?: string): NativeRecordingResult {
  const paths = info?.paths ?? [];
  // A stop without a file is a lost recording, not an empty success.
  const failure = error ?? (paths.length === 0 ? 'The recording file is missing.' : undefined);
  return {
    paths,
    durationSeconds: info?.duration ?? 0,
    sizeMb: info?.size ?? 0,
    ...(failure === undefined ? {} : { error: failure }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function configureVoiceSession(): void {
  AudioManager.setAudioSessionOptions({
    iosCategory: 'playAndRecord',
    iosMode: 'voiceChat',
    iosOptions: ['allowBluetoothHFP', 'defaultToSpeaker'],
  });
}

function checkCancellation(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('Recording cancelled.');
  error.name = 'AbortError';
  throw error;
}

let interruptionObservers = 0;
export function subscribeInterruptions(
  listener: (reason: 'interruption' | 'route-change' | 'track-ended') => void,
): () => void {
  const interruption = AudioManager.addSystemEventListener('interruption', ({ type }) => {
    if (type === 'began') listener('interruption');
  });
  let route: AudioEventSubscription | undefined;
  try {
    route = AudioManager.addSystemEventListener('routeChange', ({ reason }) => {
      // Setting up our own session changes its category and speaker override.
      if (
        ['NewDeviceAvailable', 'OldDeviceUnavailable', 'ConfigurationChange', 'NoSuitableRouteForCategory'].includes(
          reason,
        )
      ) {
        listener('route-change');
      }
    });
    if (interruptionObservers === 0) AudioManager.observeAudioInterruptions(true);
    interruptionObservers++;
  } catch (error) {
    interruption.remove();
    route?.remove();
    throw error;
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    interruption.remove();
    route?.remove();
    if (--interruptionObservers === 0) AudioManager.observeAudioInterruptions(false);
  };
}

export async function getRecordingDiagnostics(recording?: NativeRecording) {
  const [permission, foregroundServiceActive] = await Promise.all([
    AudioManager.checkRecordingPermissions(),
    Platform.OS === 'android' && RecordingNotificationManager.isActive(),
  ]);
  return {
    recording: recording?.isRecording() ?? false,
    foregroundServiceActive,
    microphoneRevoked: permission !== 'Granted',
  };
}

/**
 * One native recording. The native recorder owns capture and writes a WAV file
 * to disk, so recording is intended to continue while the app is in the
 * background (iOS audio background mode, Android microphone foreground service);
 * that behavior still needs real-device acceptance. PCM callbacks are a live
 * copy for streaming.
 * It activates the shared audio session but leaves deactivation to the session
 * owner, because playback may still be using it.
 */
export class NativeRecording {
  private readonly recorder = new AudioRecorder();
  private stateValue: NativeRecordingState = 'starting';
  /** Set once the Android notification and its foreground service were requested. */
  private notificationStop: AudioEventSubscription | undefined;
  private finishing: Promise<NativeRecordingResult> | undefined;

  private released = true;
  private readonly cancel = () => {
    void this.stop();
  };

  private constructor(
    private readonly handlers: NativeRecordingHandlers,
    private readonly signal?: AbortSignal,
  ) {}

  isRecording(): boolean {
    return this.stateValue === 'recording' && this.recorder.isRecording();
  }

  getRecordingDiagnostics() {
    return getRecordingDiagnostics(this);
  }

  assertReleased(): void {
    if (this.stateValue !== 'stopped' || !this.released) {
      throw new NativeReleaseError({ message: 'Native microphone release could not be confirmed.' });
    }
  }

  /** Call only from an explicit user action: Android requires the app in the foreground to start the service. */
  static async start(handlers: NativeRecordingHandlers, signal?: AbortSignal): Promise<NativeRecording> {
    checkCancellation(signal);
    if ((await AudioManager.requestRecordingPermissions()) !== 'Granted') {
      throw new Error(t('native.audio.micOff', 'Microphone access is off for Po. Turn it on in Settings to record.'));
    }
    checkCancellation(signal);
    // Without notification permission Android hides the recording status and its Stop control.
    if (Platform.OS === 'android' && (await AudioManager.requestNotificationPermissions()) !== 'Granted') {
      throw new Error(
        t(
          'native.audio.notificationsOff',
          'Notifications are off for Po. Turn them on in Settings to see and stop recording.',
        ),
      );
    }
    checkCancellation(signal);
    const recording = new NativeRecording(handlers, signal);
    try {
      await recording.begin();
      checkCancellation(signal);
      if (recording.finishing) throw new Error('Recording ended during startup.');
      signal?.addEventListener('abort', recording.cancel, { once: true });
    } catch (error) {
      // Stopping an idle recorder only reports an error, so this also releases a recorder that never started.
      await recording.stop();
      recording.assertReleased();
      throw error;
    }
    return recording;
  }

  get state(): NativeRecordingState {
    return this.stateValue;
  }

  get durationSeconds(): number {
    return this.stateValue === 'recording' ? this.recorder.getCurrentDuration() : 0;
  }

  /** Stops recording and finalizes the file. Safe to call more than once; failures are returned as `error`, never thrown. */
  stop(): Promise<NativeRecordingResult> {
    return this.finish(async () => {
      const result = await this.recorder.stop();
      if (result.status === 'error') return recordingResult(null, result.message);
      this.confirmStop();
      return recordingResult(result);
    });
  }

  private confirmStop(): void {
    this.released = !this.recorder.isRecording() && !this.recorder.isPaused();
  }

  private async begin(): Promise<void> {
    configureVoiceSession();
    await AudioManager.setAudioSessionActivity(true);
    checkCancellation(this.signal);
    const output = this.recorder.enableFileOutput({
      format: FileFormat.Wav,
      channelCount: NATIVE_PCM_CHANNELS,
      preset: { ...FilePreset.Low, sampleRate: NATIVE_PCM_SAMPLE_RATE, bitDepth: BitDepth.Bit16 },
      directory: FileDirectory.Document,
      subDirectory: RECORDING_SUBDIRECTORY,
      fileNamePrefix: 'voice',
    });
    if (output.status === 'error') throw new Error(output.message);
    // An early recorder error must not complete stop before start grants hardware.
    let startupError: string | undefined;
    this.recorder.onError((event) => {
      if (this.stateValue === 'starting') startupError = event.message;
      else void this.stopAfter(event.message);
    });
    const callback = this.recorder.onAudioReady(
      { sampleRate: NATIVE_PCM_SAMPLE_RATE, bufferLength: PCM_CALLBACK_FRAMES, channelCount: NATIVE_PCM_CHANNELS },
      (event) => this.deliver(event.buffer),
    );
    if (callback.status === 'error') throw new Error(callback.message);
    this.released = false;
    const started = await this.recorder.start();
    checkCancellation(this.signal);
    if (started.status === 'error') throw new Error(started.message);
    if (startupError !== undefined) throw new Error(startupError);
    this.stateValue = 'recording';
    if (Platform.OS === 'android') await this.showNotification();
  }

  private async showNotification(): Promise<void> {
    // The notification Stop action stops the native recorder even when JavaScript is not running.
    this.notificationStop = RecordingNotificationManager.addEventListener('recordingNotificationStop', () => {
      void this.finish(async () => {
        this.confirmStop();
        return recordingResult(AudioRecorder.consumeLastRecordingResult());
      }).then((result) => this.handlers.onEnded(result));
    });
    await RecordingNotificationManager.show({
      title: t('native.audio.recording', 'Po is recording'),
      showStopAction: true,
      stopActionTitle: t('native.audio.stop', 'Stop'),
      usesChronometer: true,
    });
  }

  private deliver(buffer: AudioBuffer): void {
    if (this.signal?.aborted || this.stateValue !== 'recording') return;
    if (buffer.sampleRate !== NATIVE_PCM_SAMPLE_RATE || buffer.numberOfChannels !== NATIVE_PCM_CHANNELS) {
      void this.stopAfter(
        `Microphone delivered ${String(buffer.sampleRate)} Hz with ${String(buffer.numberOfChannels)} channels.`,
      );
      return;
    }
    this.handlers.onPcm(encodePcm16(buffer.getChannelData(0)));
  }

  private async stopAfter(error: string): Promise<void> {
    if (this.finishing) return;
    const result = await this.stop();
    this.handlers.onEnded({ ...result, error: result.error ?? error });
  }

  /** Runs once and never rejects: a failing step becomes the result's `error` and later steps still run. */
  private finish(end: () => Promise<NativeRecordingResult>): Promise<NativeRecordingResult> {
    this.finishing ??= (async () => {
      this.stateValue = 'stopping';
      this.signal?.removeEventListener('abort', this.cancel);
      let cleanupError: string | undefined;
      try {
        this.notificationStop?.remove();
        this.recorder.clearOnAudioReady();
        this.recorder.clearOnError();
      } catch (error) {
        cleanupError = errorMessage(error);
      }
      let result: NativeRecordingResult;
      try {
        result = await end();
      } catch (error) {
        result = recordingResult(null, errorMessage(error));
      }
      try {
        this.recorder.disableFileOutput();
        if (this.notificationStop) await RecordingNotificationManager.hide();
      } catch (error) {
        cleanupError ??= errorMessage(error);
      }
      this.stateValue = 'stopped';
      return result.error === undefined && cleanupError !== undefined ? { ...result, error: cleanupError } : result;
    })();
    return this.finishing;
  }
}

export type NativePlaybackOutcome = 'completed' | 'stopped';

export interface NativePlayback {
  readonly completion: Promise<NativePlaybackOutcome>;
  stop(): void;
}

/** Plays 16 kHz mono s16le PCM through one shared audio context. */
export class NativePcmPlayer {
  private context: AudioContext | undefined;

  async play(pcm: Uint8Array): Promise<NativePlayback> {
    const samples = decodePcm16(pcm);
    const context = await this.running();
    const buffer = context.createBuffer(NATIVE_PCM_CHANNELS, samples.length, NATIVE_PCM_SAMPLE_RATE);
    buffer.copyToChannel(samples, 0);
    const source: AudioBufferSourceNode = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const completionDeferred = Deferred.makeUnsafe<NativePlaybackOutcome>();
    let settled = false;
    const settle = (outcome: NativePlaybackOutcome) => {
      if (settled) return;
      settled = true;
      source.onEnded = null;
      Deferred.doneUnsafe(completionDeferred, Exit.succeed(outcome));
    };
    const completion = Effect.runPromise(Deferred.await(completionDeferred));
    source.onEnded = () => settle('completed');
    source.start();
    return {
      completion,
      stop: () => {
        if (settled) return;
        settle('stopped');
        source.stop();
      },
    };
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = undefined;
    if (context && context.state !== 'closed') await context.close();
  }

  private async running(): Promise<AudioContext> {
    if (!this.context || this.context.state === 'closed') {
      configureVoiceSession();
      await AudioManager.setAudioSessionActivity(true);
      // react-native-audio-api plays buffers at the context rate, not their own, so 16 kHz PCM in a 48 kHz context sounds fast and high.
      this.context = new AudioContext({ sampleRate: NATIVE_PCM_SAMPLE_RATE });
    }
    if (this.context.state === 'suspended') await this.context.resume();
    return this.context;
  }
}
