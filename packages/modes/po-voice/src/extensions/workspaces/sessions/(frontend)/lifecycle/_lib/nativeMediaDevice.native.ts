import { nativeApiTransport, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Context, Deferred, Effect } from 'effect';

import {
  rethrowVoiceCause,
  voiceBoundaryCause,
  voiceBoundaryFailure,
  VoiceRefusal,
} from '../../../../../../dataTypes/voiceBoundaryFailure';
import type {
  VoiceMediaCapture,
  VoiceMediaDevice,
  VoiceMediaClientEvent,
  VoiceMediaPlayback,
  VoiceMediaPlaybackOutcome,
} from '../../../../../../types/clientMedia';

const runNative = Effect.runPromiseWith(Context.empty());
function deviceIo<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: voiceBoundaryFailure });
}

type NativeAudio = NonNullable<WebPluginSlotProps['nativeAudio']> & {
  playPcmStream?: (audio: AsyncIterable<Uint8Array>) => ReturnType<NativeAudio['playPcm']>;
};
export type NativeRecordingResult = Parameters<Parameters<NativeAudio['startRecording']>[0]['onEnded']>[0];

/** No browser runtime, speech detector or text synthesizer is advertised. */
export class NativeVoiceMediaDevice implements VoiceMediaDevice {
  public readonly capabilities = {
    capture: true,
    playback: true,
    streamedPlayback: false,
    captureActivity: false,
    autonomousOrchestration: false,
    realtime: false,
    terminalDeviceRelease: false,
  };
  public constructor(
    private readonly audio: NativeAudio,
    private readonly onRecording: (result: NativeRecordingResult, ended?: boolean) => void,
    realtime = false,
  ) {
    this.capabilities.realtime = realtime;
    this.capabilities.terminalDeviceRelease = typeof audio.releaseCapture === 'function';
    this.capabilities.streamedPlayback = typeof audio.playPcmStream === 'function';
  }

  private releaseRecording?: () => Promise<void>;

  public async startCapture(onPcm: (pcm: Uint8Array) => void, signal?: AbortSignal): Promise<VoiceMediaCapture> {
    if (this.releaseRecording) throw new Error('Native microphone release is pending.');
    if (signal?.aborted) throw new Error('Native recording cancelled.');
    const controller = new AbortController();
    const ended = Deferred.makeUnsafe<void, Error>();
    let reported = false;
    let stopping: Promise<void> | undefined;
    const cancel = () => {
      void stop().catch(() => undefined);
    };
    // The app shares audio across sessions. A delayed global release could tear
    // down a successor. Only stop this grant's handle, which confirms release.
    const stop = (): Promise<void> =>
      (stopping ??= (async () => {
        controller.abort();
        const recording = await pending.catch((error: unknown) => {
          if (error instanceof Error && error.name === 'NativeReleaseError') throw error;
          return undefined;
        });
        const result = await recording?.stop();
        signal?.removeEventListener('abort', cancel);
        if (this.releaseRecording === stop) this.releaseRecording = undefined;
        if (result && !reported) {
          reported = true;
          this.onRecording(result);
        }
      })());
    const pending = this.audio.startRecording(
      {
        onPcm: (pcm) => {
          if (!controller.signal.aborted && !reported) onPcm(pcm);
        },
        onEnded: (result) => {
          if (!reported && !controller.signal.aborted) {
            reported = true;
            this.onRecording(result, true);
          }
          Deferred.doneUnsafe(
            ended,
            Effect.fail(new VoiceRefusal({ message: result.error ?? 'The native recording ended.' })),
          );
        },
      },
      controller.signal,
    );
    this.releaseRecording = stop;
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await pending;
    } catch (error) {
      await stop();
      throw error;
    }
    if (controller.signal.aborted) {
      await stop();
      throw new Error('Native recording cancelled.');
    }
    return { completion: runNative(Deferred.await(ended)), stop };
  }

  public releaseCapture(): Promise<void> {
    return this.releaseRecording?.() ?? Promise.resolve();
  }

  public speakStream(
    request: Parameters<VoiceMediaDevice['speak']>[0],
    audio: AsyncIterable<Uint8Array>,
  ): VoiceMediaPlayback {
    if (!this.audio.playPcmStream) throw new Error('Native PCM streaming is unavailable.');
    return this.speak(request, audio);
  }

  public speak(
    request: Extract<VoiceMediaClientEvent, { type: 'playback-start' }>,
    audio?: Promise<Uint8Array> | AsyncIterable<Uint8Array>,
  ): VoiceMediaPlayback {
    if (!audio) throw new Error('Native voice requires streamed PCM playback.');
    this.diagnose('playback_requested', request.sequence);
    let stopped: Extract<VoiceMediaPlaybackOutcome, 'stopped' | 'aborted'> | undefined;
    let received = false;
    let playback: Awaited<ReturnType<NativeAudio['playPcm']>> | undefined;
    return {
      completion: runNative(
        Effect.gen({ self: this }, function* () {
          const pcm = Symbol.asyncIterator in audio ? audio : yield* deviceIo(() => audio);
          received = true;
          this.diagnose('audio_received', request.sequence);
          if (stopped) return { playbackId: request.playbackId, outcome: 'stopped' as const };
          const handle = yield* deviceIo(() =>
            Symbol.asyncIterator in pcm ? this.audio.playPcmStream!(pcm) : this.audio.playPcm(pcm),
          );
          playback = handle;
          this.diagnose('playback_started', request.sequence);
          if (stopped) handle.stop();
          const outcome = yield* deviceIo(() => handle.completion);
          return { playbackId: request.playbackId, outcome: stopped ?? outcome };
        }).pipe(
          Effect.catch((failure) => {
            const error = voiceBoundaryCause(failure);
            return stopped && !received && error instanceof Error && error.name === 'AbortError'
              ? Effect.succeed({ playbackId: request.playbackId, outcome: 'stopped' as const })
              : Effect.fail(failure);
          }),
          Effect.tap((result) => Effect.sync(() => this.diagnose('result_settled', request.sequence, result.outcome))),
          Effect.tapError(() => Effect.sync(() => this.diagnose('result_settled', request.sequence, 'failed'))),
        ),
      ).catch(rethrowVoiceCause),
      stop: (outcome) => {
        stopped = outcome;
        playback?.stop();
      },
    };
  }

  private diagnose(
    stage: 'playback_requested' | 'audio_received' | 'playback_started' | 'result_settled',
    sequence: number,
    outcome?: VoiceMediaPlaybackOutcome,
  ): void {
    // At most four scalar-only events per narration, on the shell's existing sealed telemetry path.
    void nativeApiTransport('/api/telemetry/browser', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        v: 1,
        events: [{ name: `web.browser.narration_${stage}`, attributes: { sequence, ...(outcome ? { outcome } : {}) } }],
      }),
    }).catch(() => undefined); // Diagnostics are best effort and never gate playback.
  }

  /** The source session host owns hardware disposal; reconnect must leave its capability reusable. */
  public close(): Promise<void> {
    return this.releaseCapture();
  }
}
