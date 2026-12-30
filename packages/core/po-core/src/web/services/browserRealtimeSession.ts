import {
  BrowserApprovalReadback,
  validateEvent,
  assertSdp,
  byteLength,
  serializeAnnouncementBatches,
  stopMediaStreamTracks,
  watchReceiverSpeech,
  abortable,
  waitForConnection,
  waitForIce,
  errorMessage,
  messageType,
  NEGOTIATION_TIMEOUT_MS,
  CLIENT_DEFAULT_MICROPHONE,
  REALTIME_CLIENT_LIMITS,
  REALTIME_RELAYED_EVENT_TYPES,
  type BrowserAudio,
  type BrowserAudioReceiver,
  type BrowserDataChannel,
  type BrowserEnvironment,
  type BrowserMediaStream,
  type BrowserPeerConnection,
  type BrowserRealtimeOptions,
  type BrowserTrackEvent,
  type RealtimeMicLease,
  type RealtimeBrowserState,
  type RealtimeRemoteOutput,
  type VoiceMicrophoneConstraints,
} from './browserRealtimeDefinitions';
import { isRefusedAppend } from './browserRealtimeRefusal';

export {
  CLIENT_DEFAULT_MICROPHONE,
  REALTIME_CLIENT_LIMITS,
  REALTIME_RELAYED_EVENT_TYPES,
  type BrowserEnvironment,
  type BrowserMediaStream,
  type BrowserMediaTrack,
  type BrowserRealtimeOptions,
  type RealtimeBrowserState,
  type RealtimeRemoteOutput,
  type VoiceMicrophoneConstraints,
} from './browserRealtimeDefinitions';

declare const window: BrowserEnvironment;

/**
 * Owns one browser WebRTC microphone and remote audio sink.
 *
 * interruptSpeech only suppresses local output and preserves microphone input.
 * Frameless bidi has no event that safely distinguishes a new response from
 * buffered audio belonging to the interrupted turn, so output stays muted until
 * explicit reactivation. Transcripts are not playback boundaries.
 */
export class BrowserRealtimeSession {
  private state: RealtimeBrowserState = {
    connection: 'closed',
    listening: false,
    speaking: false,
    muted: false,
  };
  private generation = 0;
  private started = false;
  private stream: BrowserMediaStream | undefined;
  private peer: BrowserPeerConnection | undefined;
  private channel: BrowserDataChannel | undefined;
  private audio: BrowserAudio | undefined;
  private abortController: AbortController | undefined;
  private readonly readback: BrowserApprovalReadback;
  private suppressOutput = false;
  private blocked = false;
  private lease?: RealtimeMicLease;
  private capture?: Promise<void>;
  private release?: Promise<void>;
  private readonly cancel = (): void => {
    void this.close();
  };
  private readonly announcements = new Map<string, string>();
  private announcementFlushScheduled = false;
  private speechTimer: ReturnType<typeof setInterval> | undefined;

  public constructor(
    private readonly options: BrowserRealtimeOptions,
    private readonly microphoneConstraints: (
      signal: AbortSignal,
      lease?: RealtimeMicLease,
    ) => Promise<VoiceMicrophoneConstraints> = async () => CLIENT_DEFAULT_MICROPHONE,
    private readonly browser: BrowserEnvironment = window,
    private readonly output?: RealtimeRemoteOutput,
    private readonly acquireMic?: (signal: AbortSignal) => RealtimeMicLease,
  ) {
    this.readback = new BrowserApprovalReadback(options);
    this.suppressOutput = options.outputSuppressed === true;
    this.state.muted = options.muted === true;
    if (output)
      output.onPlaybackState = (playing) => {
        if (this.state.connection === 'closed' || this.state.connection === 'failed') return;
        this.readback.playback(playing && !this.suppressOutput);
        this.publish({ speaking: playing && !this.suppressOutput });
        if (!playing) this.scheduleAnnouncementFlush();
      };
  }

  public async start(signal?: AbortSignal): Promise<void> {
    if (this.started) throw new Error('Realtime browser session has already started.');
    this.started = true;
    const generation = ++this.generation;
    const controller = new AbortController();
    this.abortController = controller;
    for (const parent of [signal, this.options.signal]) {
      if (parent?.aborted) {
        this.cancel();
        throw new Error('Realtime browser session was closed.');
      }
      parent?.addEventListener('abort', this.cancel, { once: true, signal: controller.signal });
    }
    this.publish({ connection: 'connecting', error: undefined });

    try {
      if (
        typeof this.browser.RTCPeerConnection !== 'function' ||
        this.browser.navigator.mediaDevices?.getUserMedia === undefined
      )
        throw new Error('Browser realtime media is unavailable.');

      const current = controller.signal;
      current.throwIfAborted();
      const lease = this.acquireMic?.(current);
      this.lease = lease;
      const constraints = await abortable(this.microphoneConstraints(current, lease), current);
      current.throwIfAborted();
      const grant = () => this.browser.navigator.mediaDevices!.getUserMedia(constraints);
      // Cancellation ends start promptly. Release must still join a non-cancellable browser prompt.
      const capture = lease ? lease.open(grant, current) : grant();
      this.capture = capture.then(
        (stream) => {
          if (current.aborted) stopMediaStreamTracks(stream);
          else this.stream = stream;
        },
        () => undefined,
      );
      const stream = await abortable(capture, current);
      current.throwIfAborted();
      for (const track of stream.getTracks()) {
        if (track.kind === 'audio') track.enabled = !this.state.muted;
        track.onended = () => this.fail(generation, 'Microphone permission or input was lost.');
      }

      const peer = new this.browser.RTCPeerConnection();
      this.peer = peer;
      peer.onconnectionstatechange = () => {
        if (!this.isCurrent(generation)) return;
        if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected')
          this.fail(generation, `Realtime connection ${peer.connectionState}.`);
        else if (peer.connectionState === 'closed' && this.state.connection !== 'closed')
          this.fail(generation, 'Realtime connection closed unexpectedly.');
      };
      peer.ontrack = (event) => this.attachRemoteAudio(generation, event);

      const channel =
        this.options.controlTransport === 'host-sideband' ? undefined : peer.createDataChannel('oai-events');
      if (channel) {
        this.channel = channel;
        channel.onmessage = (event) => this.receive(generation, event.data);
        channel.onerror = () => this.fail(generation, 'Realtime event channel failed.');
        channel.onclose = () => {
          if (this.isCurrent(generation)) this.fail(generation, 'Realtime event channel closed unexpectedly.');
        };
      }
      for (const track of stream.getTracks()) peer.addTrack(track, stream);
      const offer = await abortable(peer.createOffer(), current);
      current.throwIfAborted();
      assertSdp(offer.sdp);
      await abortable(peer.setLocalDescription(offer), current);
      current.throwIfAborted();
      await waitForIce(peer, current);
      current.throwIfAborted();
      const localSdp = peer.localDescription?.sdp;
      assertSdp(localSdp);
      const answerSdp = await abortable(
        this.options.negotiate(localSdp, current),
        current,
        NEGOTIATION_TIMEOUT_MS,
        'Realtime negotiation timed out.',
      );
      assertSdp(answerSdp);
      if (!this.isCurrent(generation)) throw new Error('Realtime browser session was closed.');
      await abortable(peer.setRemoteDescription({ type: 'answer', sdp: answerSdp }), current);
      current.throwIfAborted();
      await waitForConnection(peer, channel, current);
      if (!this.isCurrent(generation)) throw new Error('Realtime browser session was closed.');
      this.publish({ connection: 'connected', listening: !this.state.muted });
    } catch (error) {
      if (this.isCurrent(generation)) this.fail(generation, errorMessage(error));
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  }

  public send(event: string): void {
    const value = validateEvent(event);
    if (this.channel?.readyState !== 'open' || this.state.connection !== 'connected')
      throw new Error('Realtime event channel is not open.');
    if (this.suppressOutput && (value.kind === 'approval_readback' || value.type === 'po.announce')) return;
    if (value.kind === 'approval_readback') return this.readback.send(value, this.channel);
    if (value.type === 'po.announce') {
      if (
        typeof value.key !== 'string' ||
        value.key.length === 0 ||
        (value.text !== undefined && typeof value.text !== 'string')
      )
        throw new Error('Realtime announcement requires a key and optional text.');
      if (value.text === undefined) this.announcements.delete(value.key);
      else this.announcements.set(value.key, value.text);
      this.scheduleAnnouncementFlush();
      return;
    }
    this.channel.send(event);
  }

  public mute(muted: boolean): void {
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !muted;
    this.publish({ muted, listening: this.state.connection === 'connected' && !muted });
  }

  public interruptSpeech(): void {
    this.applySuppression(true);
  }

  public setOutputSuppressed(suppressed: boolean): void {
    this.applySuppression(suppressed);
    this.options.onOutputSuppressed?.(suppressed);
  }

  private applySuppression(suppressed: boolean): void {
    if (suppressed) this.announcements.clear();
    this.readback.invalidate();
    this.suppressOutput = suppressed;
    if (this.audio) this.audio.muted = suppressed;
    this.output?.suppress(suppressed);
    if (suppressed && this.state.speaking) this.publish({ speaking: false });
  }

  public close(): Promise<void> {
    if (this.release) return this.release;
    this.started = true;
    this.generation += 1;
    const release = this.cleanup();
    this.publish({ connection: 'closed', listening: false, speaking: false, error: undefined });
    return release;
  }

  private receive(generation: number, data: unknown): void {
    if (!this.isCurrent(generation)) return;
    if (typeof data !== 'string' || byteLength(data) > REALTIME_CLIENT_LIMITS.eventBytes) {
      this.fail(generation, 'Realtime provider sent an invalid or oversized event.');
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      this.fail(generation, 'Realtime provider sent malformed JSON.');
      return;
    }
    const type = messageType(value);
    if (type === undefined) {
      this.fail(generation, 'Realtime provider sent an event without a type.');
      return;
    }
    // Live had no room for one more message. The host hears of it, and the call goes on.
    const refused = isRefusedAppend(value);
    if (type === 'error' && !refused) {
      this.fail(generation, 'Realtime provider reported an error.');
      return;
    }
    let relay = data;
    if (type === 'approval_readback.completed') {
      const completion = this.readback.complete(value as Record<string, unknown>);
      if (!completion) return;
      relay = completion;
    } else if (!refused && !REALTIME_RELAYED_EVENT_TYPES.has(type)) return;
    try {
      this.options.onEvent(relay);
    } catch (error) {
      this.fail(generation, `Realtime event consumer failed: ${errorMessage(error)}`);
    }
  }

  private attachRemoteAudio(generation: number, event: BrowserTrackEvent): void {
    if (!this.isCurrent(generation) || event.track.kind !== 'audio') return;
    this.readback.attach(event.track);
    const stream = event.streams[0] ?? new this.browser.MediaStream([event.track]);
    if (this.output) {
      this.output.suppress(this.suppressOutput);
      try {
        void Promise.resolve(this.output.attach(stream, event.track)).catch((error: unknown) =>
          this.fail(generation, `Remote audio playback failed: ${errorMessage(error)}`),
        );
      } catch (error) {
        this.fail(generation, `Remote audio playback failed: ${errorMessage(error)}`);
      }
      return;
    }
    const audio = this.browser.document!.createElement('audio');
    audio.autoplay = true;
    audio.muted = this.suppressOutput;
    audio.srcObject = stream;
    audio.onplaying = () => {
      if (this.isCurrent(generation) && this.audio === audio && !audio.muted && !this.suppressOutput) {
        this.readback.playback(true);
        this.watchSpeech(generation, event.receiver);
      }
    };
    const playbackStopped = (): void => {
      if (this.isCurrent(generation) && this.audio === audio) {
        this.stopWatchingSpeech();
        this.readback.invalidate();
        this.publish({ speaking: false });
        this.scheduleAnnouncementFlush();
      }
    };
    this.readback.attachAudio(audio);
    audio.onpause = playbackStopped;
    audio.onended = playbackStopped;
    audio.onwaiting = playbackStopped;
    this.detachAudio();
    this.audio = audio;
    void this.play(audio);
  }

  /** The player keeps running through silence, so only the sound itself shows that the assistant is speaking. */
  private watchSpeech(generation: number, receiver: BrowserAudioReceiver | undefined): void {
    this.stopWatchingSpeech();
    if (!receiver?.getStats) {
      this.publish({ speaking: true });
      return;
    }
    this.speechTimer = watchReceiverSpeech(
      receiver,
      (timer) => this.isCurrent(generation) && this.speechTimer === timer,
      (active) => {
        const speaking = active && !this.suppressOutput;
        if (speaking !== this.state.speaking) this.publish({ speaking });
      },
    );
  }

  private stopWatchingSpeech(): void {
    clearInterval(this.speechTimer);
    this.speechTimer = undefined;
  }

  public async resumeAudio(): Promise<void> {
    if (this.blocked && this.audio) await this.play(this.audio, true);
  }

  private async play(audio: BrowserAudio, retry = false): Promise<void> {
    const generation = this.generation;
    try {
      await audio.play();
    } catch (error) {
      if (!this.isCurrent(generation) || this.audio !== audio) return;
      if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'NotAllowedError') {
        this.readback.invalidate();
        this.setBlocked(true);
        if (this.state.speaking) this.publish({ speaking: false });
        if (retry) throw error;
        return;
      }
      this.fail(generation, 'Remote audio playback failed: ' + errorMessage(error));
      if (retry) throw error;
      return;
    }
    if (this.isCurrent(generation) && this.audio === audio) this.setBlocked(false);
  }

  private setBlocked(blocked: boolean): void {
    if (this.blocked === blocked) return;
    this.blocked = blocked;
    this.options.onAutoplayBlocked?.(blocked);
  }

  private scheduleAnnouncementFlush(): void {
    if (this.announcementFlushScheduled || this.announcements.size === 0) return;
    this.announcementFlushScheduled = true;
    const generation = this.generation;
    queueMicrotask(() => {
      this.announcementFlushScheduled = false;
      if (
        !this.isCurrent(generation) ||
        this.state.connection !== 'connected' ||
        this.channel?.readyState !== 'open' ||
        this.suppressOutput
      )
        return;
      const messages = serializeAnnouncementBatches(this.announcements.values());
      this.announcements.clear();
      try {
        for (const message of messages) this.channel.send(message);
      } catch (error) {
        this.fail(generation, `Realtime announcement failed: ${errorMessage(error)}`);
      }
    });
  }

  private fail(generation: number, error: string): void {
    if (!this.isCurrent(generation)) return;
    this.generation += 1;
    void this.cleanup();
    this.publish({ connection: 'failed', listening: false, speaking: false, error });
  }

  private cleanup(): Promise<void> {
    const pending: Promise<unknown>[] = [];
    // Publish the shared join before abort dispatch can re-enter close().
    this.release = Promise.resolve().then(async () => {
      const results = await Promise.allSettled(pending);
      const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      if (errors.length) throw new AggregateError(errors, 'Realtime media release failed.');
    });
    // Failure and abort callbacks cannot await teardown. close() still observes any failure.
    void this.release.catch(() => undefined);
    this.readback.detachRemoteTrack();
    this.announcements.clear();
    this.abortController?.abort();
    const { channel, peer, stream, output, lease } = this;
    if (channel) {
      channel.onmessage = null;
      channel.onerror = null;
      channel.onclose = null;
      pending.push(Promise.resolve().then(() => channel.close()));
    }
    if (peer) {
      peer.ontrack = null;
      peer.onconnectionstatechange = null;
      pending.push(Promise.resolve().then(() => peer.close()));
    }
    pending.push(
      Promise.resolve().then(async () => {
        if (stream) stopMediaStreamTracks(stream);
        await this.capture;
        await lease?.release();
      }),
    );
    pending.push(Promise.resolve().then(() => this.detachAudio()));
    if (output) {
      output.onPlaybackState = null;
      pending.push(Promise.resolve().then(() => output.dispose()));
    }
    this.channel = undefined;
    this.peer = undefined;
    this.stream = undefined;
    this.setBlocked(false);
    return this.release;
  }

  private detachAudio(): void {
    this.stopWatchingSpeech();
    if (this.audio === undefined) return;

    this.audio.onplaying = null;
    this.audio.onpause = null;
    this.audio.onended = null;
    this.audio.onwaiting = null;
    this.audio.pause();
    this.audio.srcObject = null;
    this.audio = undefined;
  }

  private publish(update: Partial<RealtimeBrowserState>): void {
    this.state = { ...this.state, ...update };
    try {
      this.options.onState({ ...this.state });
    } catch (error) {
      // State observers do not own browser media cleanup or transport lifetime: report the
      // failure to the host's global handler without unwinding this session's teardown.
      queueMicrotask(() => {
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      });
    }
  }

  private isCurrent(generation: number): boolean {
    return this.generation === generation;
  }
}
