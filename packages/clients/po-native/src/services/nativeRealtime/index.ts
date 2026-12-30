import {
  BrowserRealtimeSession,
  type BrowserEnvironment,
  type BrowserMediaTrack,
  type RealtimeRemoteOutput,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { AudioManager } from 'react-native-audio-api';
import { MediaStream, mediaDevices, RTCPeerConnection } from 'react-native-webrtc';

type SlotFactory = NonNullable<WebPluginSlotProps['nativeRealtime']>;
export type RealtimeFactory = (options: Parameters<SlotFactory>[0]) => Omit<ReturnType<SlotFactory>, 'close'> & {
  close(): Promise<void>;
  setOutputSuppressed(suppressed: boolean): void;
};

/** One app-level peer owner. Construction never requests microphone permission. */
export class NativeRealtimeHost {
  private transition: Promise<void> = Promise.resolve();
  private stopVoice: (() => Promise<void>) | undefined;
  private voiceController?: AbortController;
  private shutdown?: Promise<void>;
  private retiring?: Promise<void>;
  /** Finalize the old recorder and release its server lease before the next voice starts. */
  public readonly runVoice: NonNullable<WebPluginSlotProps['runNativeVoice']> = (start, stop, signal) => {
    if (signal?.aborted || this.closed) return Promise.reject(new Error('Realtime media is closed.'));
    this.voiceController?.abort();
    const controller = new AbortController();
    this.voiceController = controller;
    const next = this.transition.then(async () => {
      if (signal?.aborted || controller.signal.aborted || this.closed) throw new Error('Realtime media is closed.');
      await this.stopVoice?.();
      this.stopVoice = undefined;
      if (this.retiring) await this.retiring;
      if (signal?.aborted || controller.signal.aborted || this.closed) throw new Error('Realtime media is closed.');
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort);
      this.stopVoice = async () => {
        signal?.removeEventListener('abort', abort);
        controller.abort();
        await stop();
      };
      try {
        await start(controller.signal);
        if (controller.signal.aborted) throw new Error('Realtime media is closed.');
      } catch (error) {
        await this.stopVoice();
        this.stopVoice = undefined;
        throw error;
      }
    });
    this.transition = next.catch(() => undefined); // The caller receives the failure; later explicit starts can proceed.
    return next;
  };
  private active: { instance: string; session: BrowserRealtimeSession; close: () => Promise<void> } | undefined;
  private closed = false;
  private sequence = 0;
  public constructor(
    private readonly identity: () => string,
    private readonly prepareRealtime: () => Promise<void> = async () => {},
  ) {}
  public snapshot = (): string | undefined => this.active?.instance;
  public readonly factory: RealtimeFactory = (options) => {
    const instance = `${this.identity()}-${++this.sequence}`;
    let started = false;
    let remote: BrowserMediaTrack | undefined;
    let suppressed = false;
    let handoff: Promise<unknown> | undefined;
    let stream: MediaStream | undefined;
    let release: Promise<void> | undefined;
    let signal: AbortSignal | undefined;
    const output: RealtimeRemoteOutput = {
      attach(_stream, track) {
        if (remote && remote !== track) remote.enabled = false;
        remote = track;
        track.enabled = !suppressed;
      },
      suppress(on) {
        suppressed = on;
        if (remote) remote.enabled = !on;
      },
      dispose() {
        if (remote) remote.enabled = false;
        remote = undefined;
      },
    };
    // RN's EventTarget and RTC description types differ from DOM declarations, but
    // these injected objects implement the event/media subset the shared session uses.
    const environment = {
      navigator: {
        mediaDevices: {
          getUserMedia: async (constraints: Parameters<typeof mediaDevices.getUserMedia>[0]) => {
            stream = await mediaDevices.getUserMedia(constraints);
            return stream;
          },
        },
      },
      RTCPeerConnection,
      MediaStream,
    } as unknown as BrowserEnvironment;
    const session = new BrowserRealtimeSession(
      {
        ...options,
        onState: (state) => {
          // Pre-start suppression is not a terminal state.
          if (state.connection === 'closed' && !release) return;
          if (state.connection === 'failed') abort();
          options.onState(state);
        },
      },
      undefined,
      environment,
      output,
    );
    const abort = () => {
      void close().catch(() => undefined); // Joined by the terminal report or host shutdown.
    };
    const close = (): Promise<void> => {
      if (release) return release;
      signal?.removeEventListener('abort', abort);
      options.signal?.removeEventListener('abort', abort);
      // Install the barrier before close publishes state to potentially reentrant consumers.
      let peer: Promise<void>;
      release = Promise.resolve().then(async () => {
        try {
          await peer;
        } finally {
          await handoff?.catch(() => undefined);
          // RN track.stop only disables the track. Release the native stream and
          // its tracks after the shared session joins even a late permission grant.
          stream?.release();
        }
        if (this.retiring === release) this.retiring = undefined;
      });
      if (this.active?.session === session) {
        this.active = undefined;
        this.retiring = release;
      }
      peer = (async () => session.close())();
      return release;
    };
    return {
      start: async (current) => {
        if (started || this.closed || release || current?.aborted || options.signal?.aborted)
          throw new Error('Realtime media is closed.');
        started = true;
        if (options.controlTransport === 'host-sideband' && !options.callGenerationId)
          throw new Error('Realtime call generation is missing.');
        if (this.retiring) await this.retiring;
        if (this.closed || release || current?.aborted || options.signal?.aborted)
          throw new Error('Realtime media is closed.');
        if (this.active) throw new Error('Realtime media already has an owner.');
        const active = { instance, session, close };
        this.active = active;
        try {
          signal = current;
          signal?.addEventListener('abort', abort);
          options.signal?.addEventListener('abort', abort);
          handoff = this.prepareRealtime();
          await handoff;
          if (this.closed || this.active !== active) throw new Error('Realtime media is closed.');
          // WebRTC owns AVAudioSession once capture opens. Release audio-api first,
          // never disableSessionManagement(), which cannot be reversed.
          handoff = AudioManager.setAudioSessionActivity(false);
          await handoff;
          if (this.closed || this.active !== active) throw new Error('Realtime media is closed.');
          await session.start(current);
        } catch (error) {
          abort();
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
      },
      close,
      setOutputSuppressed: (on) => {
        if (!release) session.setOutputSuppressed(on);
      },
      mute: (muted) => {
        if (this.active?.session === session) session.mute(muted);
      },
      interruptSpeech: () => {
        if (this.active?.session === session) session.interruptSpeech();
      },
      send: (event) => {
        if (this.active?.session !== session) throw new Error('Realtime media is closed.');
        session.send(event);
      },
    };
  };
  public close(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closed = true;
    this.voiceController?.abort();
    const release = this.active?.close() ?? this.retiring;
    const stop = this.transition.then(() => this.stopVoice?.());
    this.shutdown = Promise.allSettled([release, stop]).then((results) => {
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    });
    return this.shutdown;
  }
}
