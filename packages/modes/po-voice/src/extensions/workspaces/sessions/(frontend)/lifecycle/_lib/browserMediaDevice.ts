import {
  CLIENT_DEFAULT_MICROPHONE,
  createBrowserCallback,
  waitWithAbortSignal,
  type VoiceMicrophoneConstraints,
} from '@agimon-ai/po-core/web';

import {
  BrowserSpeechPresenceDetector,
  type SpeechWorker,
} from '../../../../../../dataTypes/browserSpeechPresenceDetector';
import type { SpeechPresenceDetector } from '../../../../../../types/clientCaptureActivity';
import type {
  VoiceMediaCapabilities,
  VoiceMediaCapture,
  VoiceMediaDevice,
  VoiceMediaPlayback,
  VoiceMediaPlaybackOutcome,
  VoiceMediaPlaybackResult,
} from '../../../../../../types/clientMedia';
import { VOICE_MEDIA_SAMPLE_RATE } from '../../../../../../types/clientMedia';
import { acquireBrowserMic, type BrowserMicLease } from '../../_lib/browserMicArbiter';
import browserCaptureWorkletUrl from './browserCaptureWorklet.js?url';
import { BrowserNarrationEchoDiscriminator } from './browserNarrationEchoDiscriminator';
import sileroVadModelUrl from './models/silero_vad_v6.2.1.onnx?url';
import sileroVadWorkerUrl from './sileroVadWorker.ts?worker&url';

const AUDIO_BUFFER_SIZE = 4_096;
const AUDIO_UPLOAD_DURATION_MS = 100;
const AUDIO_WORKLET_NAME = 'po-voice-capture';
const DEFAULT_SPEECH_RATE_WPM = 180;
const SPEECH_START_TIMEOUT_MS = 5_000;
const SPEECH_WARMUP_TIMEOUT_MS = 10_000;
const MIN_SPEECH_RATE = 0.1;
const MAX_SPEECH_RATE = 10;
const PCM_BYTES_PER_SAMPLE = 2;
const PCM_MAXIMUM = 32_767;
const PCM_MINIMUM = -32_768;
const PCM_UPLOAD_BYTES = (VOICE_MEDIA_SAMPLE_RATE * PCM_BYTES_PER_SAMPLE * AUDIO_UPLOAD_DURATION_MS) / 1_000;
const SILENT_OUTPUT_GAIN = 1e-8;
const CAPTURE_CLOCK_DISCONTINUITY_SECONDS = 0.05;
const ECHO_REACQUISITION_SAMPLES = (VOICE_MEDIA_SAMPLE_RATE * 300) / 1_000;

type SpeechUtteranceConstructor = new (text?: string) => SpeechSynthesisUtterance;

interface CaptureWorkletMessage {
  samples: Float32Array;
  capturedAt: number;
}

function isCaptureWorkletMessage(value: unknown): value is CaptureWorkletMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { samples?: unknown; capturedAt?: unknown };
  return candidate.samples instanceof Float32Array && typeof candidate.capturedAt === 'number';
}

// Unlike getUserMedia, these waits cannot grant hardware. A suspended page
// may never resolve resume() or worklet installation, so do not pin the mic.
function waitForAudioSetup<T>(setup: Promise<T>, signal: AbortSignal): Promise<T> {
  return waitWithAbortSignal(setup, signal);
}

function browserSpeechPlaybackAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.speechSynthesis?.speak === 'function';
}

function browserPcmPlaybackAvailable(): boolean {
  return typeof AudioContext === 'function';
}

function speechUtteranceConstructor(): SpeechUtteranceConstructor | undefined {
  if (typeof SpeechSynthesisUtterance === 'function') return SpeechSynthesisUtterance;
  if (typeof window === 'undefined') return undefined;
  const candidate = (window as Window & { SpeechSynthesisUtterance?: SpeechUtteranceConstructor })
    .SpeechSynthesisUtterance;
  return typeof candidate === 'function' ? candidate : undefined;
}
/** Stateful rate conversion so chunk boundaries do not drop or duplicate time. */
export class Pcm16Resampler {
  private sourceIndex = 0;
  private nextOutputAt = 0;

  public constructor(private readonly sourceRate: number) {
    if (!Number.isFinite(sourceRate) || sourceRate <= 0) throw new Error('Audio source rate must be positive.');
  }

  public push(input: Float32Array): Uint8Array {
    const output: number[] = [];
    const sourceFramesPerOutput = this.sourceRate / VOICE_MEDIA_SAMPLE_RATE;
    for (let index = 0; index < input.length; index += 1) {
      const absoluteIndex = this.sourceIndex + index;
      while (this.nextOutputAt <= absoluteIndex) {
        const sample = Math.max(-1, Math.min(1, input[index] ?? 0));
        output.push(sample < 0 ? Math.round(sample * -PCM_MINIMUM) : Math.round(sample * PCM_MAXIMUM));
        this.nextOutputAt += sourceFramesPerOutput;
      }
    }
    this.sourceIndex += input.length;
    const bytes = new Uint8Array(output.length * 2);
    const view = new DataView(bytes.buffer);
    output.forEach((sample, index) => view.setInt16(index * 2, sample, true));
    return bytes;
  }
}

class BrowserSpeechPlayback implements VoiceMediaPlayback {
  public readonly completion: Promise<VoiceMediaPlaybackResult>;
  private requestedOutcome: Extract<VoiceMediaPlaybackOutcome, 'stopped' | 'aborted'> | undefined;
  private settleCompletion!: (result: VoiceMediaPlaybackResult) => void;
  private settled = false;
  private ducked = false;
  private fadeTimer: ReturnType<typeof setInterval> | undefined;
  private restoreTimer: ReturnType<typeof setTimeout> | undefined;
  private startTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    private readonly synthesis: SpeechSynthesis,
    private readonly utterance: SpeechSynthesisUtterance,
    private readonly playbackId: string,
  ) {
    const completion = createBrowserCallback<VoiceMediaPlaybackResult>();
    this.completion = completion.promise;
    this.settleCompletion = completion.resolve;
    utterance.onstart = () => {
      if (this.startTimer !== undefined) clearTimeout(this.startTimer);
      this.startTimer = undefined;
    };
    utterance.onend = () => this.settle(this.requestedOutcome ?? 'completed');
    utterance.onerror = (event) =>
      this.settle(this.requestedOutcome ?? 'failed', event.error || 'Browser speech synthesis failed.');
    this.startTimer = setTimeout(() => {
      this.synthesis.cancel();
      this.settle('failed', 'Browser speech synthesis did not start.');
    }, SPEECH_START_TIMEOUT_MS);
  }

  public stop(outcome: Extract<VoiceMediaPlaybackOutcome, 'stopped' | 'aborted'>): void {
    if (this.settled) return;
    this.requestedOutcome = outcome;
    this.synthesis.cancel();
    this.settle(outcome);
  }

  public duck(targetGain: number, fadeMs: number, holdMs: number): void {
    if (this.settled || this.ducked) return;
    this.ducked = true;
    const target = Math.max(0, Math.min(1, targetGain));
    this.fadeTo(target, Math.max(0, fadeMs), () => {
      this.restoreTimer = setTimeout(
        () => {
          this.restoreTimer = undefined;
          this.fadeTo(1, 600, () => {
            this.ducked = false;
          });
        },
        Math.max(0, holdMs),
      );
    });
  }

  private fadeTo(target: number, durationMs: number, completed: () => void): void {
    if (this.fadeTimer !== undefined) clearInterval(this.fadeTimer);
    this.fadeTimer = undefined;
    const start = this.utterance.volume;
    const steps = Math.max(1, Math.ceil(durationMs / 50));
    let step = 0;
    const advance = (): void => {
      step += 1;
      this.utterance.volume = start + (target - start) * Math.min(1, step / steps);
      if (step < steps) return;
      if (this.fadeTimer !== undefined) clearInterval(this.fadeTimer);
      this.fadeTimer = undefined;
      completed();
    };
    if (durationMs === 0) {
      advance();
      return;
    }
    this.fadeTimer = setInterval(advance, durationMs / steps);
  }

  private settle(outcome: VoiceMediaPlaybackOutcome, error?: string): void {
    if (this.settled) return;
    this.settled = true;
    if (this.fadeTimer !== undefined) clearInterval(this.fadeTimer);
    if (this.restoreTimer !== undefined) clearTimeout(this.restoreTimer);
    if (this.startTimer !== undefined) clearTimeout(this.startTimer);
    this.fadeTimer = undefined;
    this.restoreTimer = undefined;
    this.startTimer = undefined;
    this.utterance.onstart = null;
    this.utterance.onend = null;
    this.utterance.onerror = null;
    this.settleCompletion({ playbackId: this.playbackId, outcome, ...(error ? { error } : {}) });
  }
}

class BrowserPcmPlayback implements VoiceMediaPlayback {
  public readonly completion: Promise<VoiceMediaPlaybackResult>;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private sealed = false;
  private gain: GainNode | undefined;
  private settled = false;
  private settleCompletion!: (result: VoiceMediaPlaybackResult) => void;
  private restoreTimer: ReturnType<typeof setTimeout> | undefined;
  private scheduledUntil: number | undefined;

  public constructor(
    private readonly context: AudioContext,
    audio: Promise<Uint8Array> | AsyncIterable<Uint8Array>,
    private readonly playbackId: string,
    private readonly echoDiscriminator: BrowserNarrationEchoDiscriminator,
  ) {
    const completion = createBrowserCallback<VoiceMediaPlaybackResult>();
    this.completion = completion.promise;
    this.settleCompletion = completion.resolve;
    void this.start(audio);
  }

  public stop(outcome: Extract<VoiceMediaPlaybackOutcome, 'stopped' | 'aborted'>): void {
    if (this.settled) return;
    this.settle(outcome);
  }

  public duck(targetGain: number, _fadeMs: number, holdMs: number): void {
    if (this.settled || this.gain === undefined) return;
    this.gain.gain.value = Math.max(0, Math.min(1, targetGain));
    if (this.restoreTimer !== undefined) clearTimeout(this.restoreTimer);
    this.restoreTimer = setTimeout(
      () => {
        this.restoreTimer = undefined;
        if (this.gain !== undefined) this.gain.gain.value = 1;
      },
      Math.max(0, holdMs),
    );
  }

  private async start(audio: Promise<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void> {
    try {
      if (Symbol.asyncIterator in audio) {
        for await (const pcm of audio) {
          if (this.settled) return;
          this.schedule(pcm);
        }
      } else {
        const pcm = await audio;
        if (this.settled) return;
        this.schedule(pcm);
      }
      if (this.scheduledUntil === undefined) throw new Error('Streamed narration audio is empty.');
      this.sealed = true;
      if (!this.sources.size) this.settle('completed');
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.settle('failed', message);
    }
  }

  private schedule(pcm: Uint8Array): void {
    if (pcm.byteLength === 0 || pcm.byteLength % PCM_BYTES_PER_SAMPLE !== 0)
      throw new Error('Streamed narration audio is empty or incomplete.');
    if (this.context.state !== 'running')
      throw new Error('Browser audio playback is suspended. Tap the voice control.');
    const samples = new Float32Array(pcm.byteLength / PCM_BYTES_PER_SAMPLE);
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    for (let index = 0; index < samples.length; index += 1) samples[index] = view.getInt16(index * 2, true) / 32_768;
    const buffer = this.context.createBuffer(1, samples.length, VOICE_MEDIA_SAMPLE_RATE);
    buffer.copyToChannel(samples, 0);
    const source = this.context.createBufferSource();
    if (!this.gain) {
      this.gain = this.context.createGain();
      this.gain.gain.value = 1;
      this.gain.connect(this.context.destination);
    }
    source.buffer = buffer;
    source.onended = () => {
      source.onended = null;
      source.disconnect();
      this.sources.delete(source);
      if (this.sealed && !this.sources.size) this.settle('completed');
    };
    source.connect(this.gain);
    const startedAt = Math.max(this.context.currentTime, this.scheduledUntil ?? 0);
    source.start(startedAt);
    this.sources.add(source);
    this.scheduledUntil = startedAt + samples.length / VOICE_MEDIA_SAMPLE_RATE;
    this.echoDiscriminator.beginPlayback(this.playbackId, buffer.getChannelData(0), startedAt);
  }

  private settle(outcome: VoiceMediaPlaybackOutcome, error?: string): void {
    if (this.settled) return;
    this.settled = true;
    if (this.restoreTimer !== undefined) clearTimeout(this.restoreTimer);
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    if (this.scheduledUntil !== undefined)
      this.echoDiscriminator.endPlayback(this.playbackId, this.context.currentTime);
    this.gain?.disconnect();
    this.gain = undefined;
    this.settleCompletion({ playbackId: this.playbackId, outcome, ...(error ? { error } : {}) });
  }
}
export class BrowserVoiceMediaDevice implements VoiceMediaDevice {
  public readonly capabilities: VoiceMediaCapabilities = {
    capture: typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia !== undefined,
    streamedPlayback: browserPcmPlaybackAvailable(),
    playback: browserSpeechPlaybackAvailable() || browserPcmPlaybackAvailable(),
    captureActivity: false,
    autonomousOrchestration: false,
    playbackDucking: browserSpeechPlaybackAvailable() || browserPcmPlaybackAvailable(),
    realtime:
      typeof RTCPeerConnection === 'function' &&
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices?.getUserMedia !== undefined,
  };
  private captureController: AbortController | undefined;
  private captureGrant: Promise<VoiceMediaCapture> | undefined;
  private captureRelease: Promise<void> | undefined;
  public constructor(
    private readonly rebindProtocolSupported = false,
    private readonly microphoneConstraints: (
      signal: AbortSignal,
      lease: BrowserMicLease,
    ) => Promise<VoiceMicrophoneConstraints> = async () => CLIENT_DEFAULT_MICROPHONE,
    private readonly playbackBlocked?: (retry: () => Promise<void>) => void,
  ) {}

  /** Arms browser media while a real tap is still carrying mobile user activation. */
  public armUserGesture(): void {
    this.listenForMediaUnlock();
  }
  private context: AudioContext | undefined;
  private workletInstalled = false;
  private activePlayback: VoiceMediaPlayback | undefined;
  private speechDetector: BrowserSpeechPresenceDetector | undefined;
  private preparingSpeechDetector: BrowserSpeechPresenceDetector | undefined;
  private speechPreparation: Promise<void> | undefined;
  private listeningForMediaUnlock = false;
  private speechWarmup: SpeechSynthesisUtterance | undefined;
  private speechWarmupTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly echoDiscriminator = new BrowserNarrationEchoDiscriminator();

  private readonly unlockMedia = (): void => {
    if (typeof AudioContext !== 'undefined') {
      try {
        this.context ??= new AudioContext();
        const context = this.context;
        void context
          .resume()
          .then(() => {
            if (context.state === 'running') this.stopListeningForMediaUnlock();
          })
          .catch(() => undefined);
      } catch {
        // Capture reports unsupported audio contexts when the host requests it.
      }
    }
    this.warmSpeechSynthesis();
  };
  public async prepare(): Promise<void> {
    this.armUserGesture();
    this.speechPreparation ??= this.prepareSpeechDetector();
    await this.speechPreparation;
  }

  public createSpeechPresenceDetector(): SpeechPresenceDetector | undefined {
    // The client binds before startCapture. Worker requests serialize behind initialization.
    return this.speechDetector ?? this.preparingSpeechDetector;
  }

  public async startCapture(
    onPcm: Parameters<VoiceMediaDevice['startCapture']>[0],
    parent?: AbortSignal,
  ): Promise<VoiceMediaCapture> {
    parent?.throwIfAborted();
    if (!this.capabilities.capture) throw new Error('This browser cannot capture microphone audio.');
    if (this.captureController) throw new Error('Browser microphone capture is already active.');
    const controller = new AbortController();
    const { signal } = controller;
    const lease = acquireBrowserMic('daily', signal);
    this.captureController = controller;
    this.captureRelease = undefined;
    const cancel = () => controller.abort();
    parent?.addEventListener('abort', cancel, { once: true });
    let stream: MediaStream | undefined;
    const release = async () => {
      parent?.removeEventListener('abort', cancel);
      const errors: unknown[] = [];
      for (const track of stream?.getTracks() ?? []) {
        try {
          track.stop();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Microphone release failed.');
      await lease.release();
      this.captureController = undefined;
      this.captureGrant = undefined;
    };
    const open = async () => {
      try {
        const constraints = await waitForAudioSetup(this.microphoneConstraints(signal, lease), signal);
        stream = await lease.open(() => navigator.mediaDevices.getUserMedia(constraints));
        signal.throwIfAborted();
        return await this.connectCapture(stream, onPcm, signal, release);
      } catch (error) {
        await (this.captureRelease ??= release());
        throw error;
      }
    };
    this.captureGrant = open();
    return this.captureGrant;
  }

  public async releaseCapture(): Promise<void> {
    this.captureController?.abort();
    const capture = await this.captureGrant?.catch(() => undefined);
    await capture?.stop();
    await this.captureRelease;
  }

  private async connectCapture(
    captureStream: MediaStream,
    onPcm: Parameters<VoiceMediaDevice['startCapture']>[0],
    signal: AbortSignal,
    release: () => Promise<void>,
  ): Promise<VoiceMediaCapture> {
    this.context ??= new AudioContext();
    await waitForAudioSetup(this.context.resume(), signal);
    signal.throwIfAborted();
    if (this.speechPreparation) await waitForAudioSetup(this.speechPreparation, signal);
    signal.throwIfAborted();
    if (this.context.state !== 'running')
      throw new Error('Browser audio capture is suspended. Tap the voice control and try again.');
    this.stopListeningForMediaUnlock();

    const source = this.context.createMediaStreamSource(captureStream);
    const muted = this.context.createGain();
    muted.gain.value = SILENT_OUTPUT_GAIN;
    const resampler = new Pcm16Resampler(this.context.sampleRate);
    this.echoDiscriminator.resetCapture();
    let pendingPcmChunks: Uint8Array[] = [];
    let pendingPcmBytes = 0;
    let captureStartedAt: number | undefined;
    let emittedPcmSamples = 0;
    let expectedCaptureAt: number | undefined;
    let echoTrustBlockedSamples = 0;
    const emitPcm = (byteLength: number): void => {
      const upload = new Uint8Array(byteLength);
      let offset = 0;
      while (offset < byteLength) {
        const chunk = pendingPcmChunks[0];
        if (chunk === undefined) break;
        const accepted = Math.min(chunk.byteLength, byteLength - offset);
        upload.set(chunk.subarray(0, accepted), offset);
        offset += accepted;
        if (accepted === chunk.byteLength) pendingPcmChunks.shift();
        else pendingPcmChunks[0] = chunk.subarray(accepted);
      }
      pendingPcmBytes -= byteLength;
      const sampleCount = byteLength / PCM_BYTES_PER_SAMPLE;
      const endedAt =
        (captureStartedAt ?? this.context!.currentTime) + (emittedPcmSamples + sampleCount) / VOICE_MEDIA_SAMPLE_RATE;
      emittedPcmSamples += sampleCount;
      const discrimination = this.echoDiscriminator.process(upload, endedAt);
      const trustBlocked = echoTrustBlockedSamples > 0;
      echoTrustBlockedSamples = Math.max(0, echoTrustBlockedSamples - sampleCount);
      onPcm(upload, {
        speechPcm: trustBlocked ? new Uint8Array(upload.byteLength) : discrimination.speechPcm,
        echoReferenceActive: discrimination.referenceActive,
        echoDiscriminated: !trustBlocked && discrimination.speechDiscriminated,
      });
    };
    const acceptSamples = (samples: Float32Array, capturedAt?: number): void => {
      if (signal.aborted || stopping) return;
      const timestamp = capturedAt !== undefined && Number.isFinite(capturedAt) ? capturedAt : undefined;
      if (
        timestamp !== undefined &&
        expectedCaptureAt !== undefined &&
        Math.abs(timestamp - expectedCaptureAt) > CAPTURE_CLOCK_DISCONTINUITY_SECONDS
      ) {
        this.echoDiscriminator.resetCapture();
        echoTrustBlockedSamples = pendingPcmBytes / PCM_BYTES_PER_SAMPLE + ECHO_REACQUISITION_SAMPLES;
        captureStartedAt =
          timestamp - (emittedPcmSamples + pendingPcmBytes / PCM_BYTES_PER_SAMPLE) / VOICE_MEDIA_SAMPLE_RATE;
      }
      if (timestamp !== undefined) expectedCaptureAt = timestamp + samples.length / this.context!.sampleRate;
      captureStartedAt ??= timestamp ?? this.context!.currentTime - samples.length / this.context!.sampleRate;
      const pcm = resampler.push(samples);
      if (pcm.byteLength === 0) return;
      pendingPcmChunks.push(pcm);
      pendingPcmBytes += pcm.byteLength;
      while (pendingPcmBytes >= PCM_UPLOAD_BYTES) emitPcm(PCM_UPLOAD_BYTES);
    };
    let processor: AudioNode;
    let stopProcessor: () => void;
    if (typeof AudioWorkletNode !== 'undefined' && this.context.audioWorklet !== undefined) {
      if (!this.workletInstalled) {
        await waitForAudioSetup(this.context.audioWorklet.addModule(browserCaptureWorkletUrl), signal);
        signal.throwIfAborted();
        this.workletInstalled = true;
      }
      const worklet = new AudioWorkletNode(this.context, AUDIO_WORKLET_NAME);
      worklet.port.onmessage = (event: MessageEvent<unknown>) => {
        if (isCaptureWorkletMessage(event.data)) acceptSamples(event.data.samples, event.data.capturedAt);
      };
      processor = worklet;
      stopProcessor = () => {
        worklet.port.onmessage = null;
        worklet.port.close();
      };
    } else {
      const scriptProcessor = this.context.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
      scriptProcessor.onaudioprocess = (event) =>
        acceptSamples(event.inputBuffer.getChannelData(0), event.playbackTime);
      processor = scriptProcessor;
      stopProcessor = () => {
        scriptProcessor.onaudioprocess = null;
      };
    }
    source.connect(processor);
    processor.connect(muted);
    muted.connect(this.context.destination);

    let stopping: Promise<void> | undefined;
    const completionHandle = createBrowserCallback<void>();
    const { promise: completion, resolve: resolveCompletion, reject: rejectCompletion } = completionHandle;
    for (const track of captureStream.getTracks())
      track.onended = () => rejectCompletion(new Error('The selected microphone was disconnected.'));
    const abort = () => {
      void stop().catch(() => undefined);
    };
    const stop = (): Promise<void> => {
      if (stopping) return stopping;
      signal.removeEventListener('abort', abort);
      stopping = this.captureRelease = (async () => {
        try {
          for (const track of captureStream.getTracks()) track.onended = null;
          resolveCompletion();
          stopProcessor();
          source.disconnect();
          processor.disconnect();
          muted.disconnect();
          if (!signal.aborted && pendingPcmBytes > 0) emitPcm(pendingPcmBytes);
        } finally {
          await release();
        }
      })();
      return stopping;
    };
    signal.addEventListener('abort', abort, { once: true });
    return { completion, stop };
  }

  public async resumePlayback(): Promise<void> {
    this.context ??= new AudioContext();
    await this.context.resume();
    if (this.context.state !== 'running') throw new Error('Browser audio playback is suspended.');
    this.stopListeningForMediaUnlock();
  }

  public speakStream(
    request: Parameters<VoiceMediaDevice['speak']>[0],
    audio: AsyncIterable<Uint8Array>,
  ): VoiceMediaPlayback {
    return this.speak({ ...request, delivery: 'streamed' }, audio);
  }

  public speak(
    request: Parameters<VoiceMediaDevice['speak']>[0],
    audio?: Promise<Uint8Array> | AsyncIterable<Uint8Array>,
  ): VoiceMediaPlayback {
    if (!this.capabilities.playback) throw new Error('This browser cannot play speech narration.');
    this.activePlayback?.stop('aborted');
    let playback: VoiceMediaPlayback;
    if (request.delivery === 'streamed') {
      if (audio === undefined) throw new Error('Streamed narration audio is unavailable.');
      if (typeof AudioContext !== 'function') throw new Error('This browser cannot play streamed narration audio.');
      if (this.context === undefined || this.context.state !== 'running') {
        this.playbackBlocked?.(() => this.resumePlayback());
        throw new Error('Browser audio playback is not unlocked. Tap the voice control and try again.');
      }
      playback = new BrowserPcmPlayback(this.context, audio, request.playbackId, this.echoDiscriminator);
    } else {
      this.finishSpeechWarmup(false);
      const synthesis = window.speechSynthesis;
      const Utterance = speechUtteranceConstructor();
      if (Utterance === undefined) throw new Error('This browser does not expose speech utterance playback.');
      synthesis.resume();
      const utterance = new Utterance(request.text);
      if (request.rate !== undefined) {
        utterance.rate = Math.max(MIN_SPEECH_RATE, Math.min(MAX_SPEECH_RATE, request.rate / DEFAULT_SPEECH_RATE_WPM));
      }
      if (request.voice) {
        utterance.voice =
          synthesis.getVoices().find((voice) => voice.name === request.voice || voice.voiceURI === request.voice) ??
          null;
      }
      playback = new BrowserSpeechPlayback(synthesis, utterance, request.playbackId);
      synthesis.speak(utterance);
    }
    this.activePlayback = playback;
    void playback.completion.then((result) => {
      if (this.activePlayback !== playback) return;
      this.activePlayback = undefined;
      if (result.outcome !== 'failed') return;
      if (request.delivery === 'streamed' && this.context?.state === 'suspended') {
        this.playbackBlocked?.(() => this.resumePlayback());
      } else if (result.error === 'not-allowed') {
        this.playbackBlocked?.(async () => window.speechSynthesis.resume());
      }
    });
    return playback;
  }

  public async close(): Promise<void> {
    const results = await Promise.allSettled([this.releaseCapture(), this.closeAudio()]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }

  private async closeAudio(): Promise<void> {
    const speechDetector = this.speechDetector;
    const preparingSpeechDetector = this.preparingSpeechDetector;
    const speechPreparation = this.speechPreparation;
    this.speechDetector = undefined;
    this.preparingSpeechDetector = undefined;
    this.speechPreparation = undefined;
    this.capabilities.captureActivity = false;
    this.capabilities.autonomousOrchestration = false;

    await speechDetector?.close().catch(() => undefined);
    if (preparingSpeechDetector !== speechDetector) await preparingSpeechDetector?.close().catch(() => undefined);
    await speechPreparation?.catch(() => undefined);
    this.stopListeningForMediaUnlock();
    this.finishSpeechWarmup(true);
    this.activePlayback?.stop('aborted');
    this.activePlayback = undefined;
    if (this.context !== undefined && this.context.state !== 'closed') await this.context.close();
    this.echoDiscriminator.reset();
    this.context = undefined;
    this.workletInstalled = false;
  }

  private listenForMediaUnlock(): void {
    if (
      this.listeningForMediaUnlock ||
      typeof window === 'undefined' ||
      (!this.capabilities.capture && !this.capabilities.playback)
    )
      return;
    this.listeningForMediaUnlock = true;
    window.addEventListener('pointerdown', this.unlockMedia, { capture: true, passive: true });
    window.addEventListener('keydown', this.unlockMedia, { capture: true });
  }

  private stopListeningForMediaUnlock(): void {
    if (!this.listeningForMediaUnlock || typeof window === 'undefined') return;
    this.listeningForMediaUnlock = false;
    window.removeEventListener('pointerdown', this.unlockMedia, true);
    window.removeEventListener('keydown', this.unlockMedia, true);
  }

  private warmSpeechSynthesis(): void {
    if (!browserSpeechPlaybackAvailable() || this.activePlayback !== undefined || this.speechWarmup !== undefined)
      return;
    const synthesis = window.speechSynthesis;
    const Utterance = speechUtteranceConstructor();
    if (Utterance === undefined) return;
    synthesis.resume();
    if (synthesis.speaking || synthesis.pending) return;
    const utterance = new Utterance('a');
    utterance.volume = 0.01;
    utterance.rate = MAX_SPEECH_RATE;
    utterance.onend = () => this.finishSpeechWarmup(false);
    utterance.onerror = () => this.finishSpeechWarmup(false);
    this.speechWarmup = utterance;
    this.speechWarmupTimer = setTimeout(() => this.finishSpeechWarmup(true), SPEECH_WARMUP_TIMEOUT_MS);
    synthesis.speak(utterance);
  }

  private finishSpeechWarmup(cancel: boolean): void {
    const utterance = this.speechWarmup;
    if (utterance === undefined) return;
    if (this.speechWarmupTimer !== undefined) clearTimeout(this.speechWarmupTimer);
    this.speechWarmupTimer = undefined;
    this.speechWarmup = undefined;
    utterance.onend = null;
    utterance.onerror = null;
    if (cancel) window.speechSynthesis.cancel();
  }

  private async prepareSpeechDetector(): Promise<void> {
    if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') return;
    let detector: BrowserSpeechPresenceDetector | undefined;
    try {
      detector = new BrowserSpeechPresenceDetector(
        new Worker(sileroVadWorkerUrl, {
          type: 'module',
          name: 'po-silero-vad',
        }) as unknown as SpeechWorker,
        () => {
          if (this.preparingSpeechDetector !== detector && this.speechDetector !== detector) return;
          if (this.preparingSpeechDetector === detector) this.preparingSpeechDetector = undefined;
          if (this.speechDetector === detector) this.speechDetector = undefined;
          this.capabilities.captureActivity = false;
          this.capabilities.autonomousOrchestration = false;
        },
      );
      this.preparingSpeechDetector = detector;
      await detector.initialize(sileroVadModelUrl);
      if (this.preparingSpeechDetector !== detector) {
        await detector.close().catch(() => undefined);
        return;
      }
      this.preparingSpeechDetector = undefined;
      this.speechDetector = detector;
      this.capabilities.captureActivity = true;
      this.capabilities.autonomousOrchestration = this.rebindProtocolSupported;
    } catch {
      if (this.preparingSpeechDetector === detector) this.preparingSpeechDetector = undefined;
      if (this.speechDetector === detector) this.speechDetector = undefined;
      await detector?.close().catch(() => undefined);
    }
  }
}
