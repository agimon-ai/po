import { Effect } from 'effect';

import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';

export interface RealtimeBrowserState {
  connection: 'connecting' | 'connected' | 'closed' | 'failed';
  listening: boolean;
  speaking: boolean;
  muted: boolean;
  error?: string;
}

interface MicrophoneStream {
  getTracks(): Array<{ stop(): void }>;
}

/** Structural injection point for the page's shared microphone arbiter. */
export interface RealtimeMicLease {
  readonly owner: 'daily' | 'live' | 'manual' | 'probe';
  open<T extends MicrophoneStream>(grant: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  probe<T>(grant: () => Promise<MicrophoneStream>, read: () => Promise<T>, signal: AbortSignal): Promise<T>;
  release(): Promise<void>;
}

export interface BrowserRealtimeOptions {
  outputSuppressed?: boolean;
  onOutputSuppressed?(suppressed: boolean): void;
  onAutoplayBlocked?(blocked: boolean): void;
  signal?: AbortSignal;
  callGenerationId?: string;
  exactReadbackCorrelation?: boolean;
  protocol?: 'quicksilver' | 'openai-realtime';
  controlTransport?: 'client-relay' | 'host-sideband';
  muted?: boolean;
  negotiate(sdp: string, signal: AbortSignal): Promise<string>;
  onEvent(event: string): void;
  onState(state: RealtimeBrowserState): void;
}

export const REALTIME_CLIENT_LIMITS = {
  sdpBytes: 65_536,
  eventBytes: 65_536,
} as const;

/**
 * Provider events the computer reads (`parseRealtimeEvent`). Clients relay only these: each relay is a
 * round trip, and forwarding deltas the computer drops overflows the queue on a slow tunnel.
 */
export const REALTIME_RELAYED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'session.started',
  'session.updated',
  'input_transcript.added',
  'output_transcript.added',
  'turn.done',
  'delegation.created',
]);

/** What one capture opens. No `deviceId` means the input the browser is already on. */
export interface VoiceMicrophoneConstraints {
  audio: {
    deviceId?: { exact: string };
    channelCount: number;
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
  };
  video: false;
}

/** The input the browser is already on, with the processing every capture path expects. */
export const CLIENT_DEFAULT_MICROPHONE: VoiceMicrophoneConstraints = {
  audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  video: false,
};

export interface BrowserMediaTrack {
  readonly kind: string;
  enabled: boolean;
  readonly muted?: boolean;
  readonly readyState?: string;
  onmute?: (() => void) | null;
  onended: (() => void) | null;
  stop(): void;
}

export interface BrowserMediaStream {
  getTracks(): BrowserMediaTrack[];
  getAudioTracks(): BrowserMediaTrack[];
}

export interface BrowserAudio {
  autoplay: boolean;
  readonly paused?: boolean;
  readonly volume?: number;
  onvolumechange?: (() => void) | null;
  muted: boolean;
  srcObject: BrowserMediaStream | null;
  onplaying: (() => void) | null;
  onpause: (() => void) | null;
  onended: (() => void) | null;
  onwaiting: (() => void) | null;
  play(): Promise<void>;
  pause(): void;
}

export interface BrowserDataChannel extends EventTarget {
  readonly readyState: string;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(event: string): void;
  close(): void;
}

export interface BrowserPeerConnection extends EventTarget {
  readonly connectionState: string;
  readonly iceGatheringState: string;
  readonly localDescription: { sdp?: string } | null;
  onconnectionstatechange: (() => void) | null;
  ontrack: ((event: BrowserTrackEvent) => void) | null;
  createDataChannel(label: string): BrowserDataChannel;
  addTrack(track: BrowserMediaTrack, stream: BrowserMediaStream): void;
  createOffer(): Promise<{ sdp?: string }>;
  setLocalDescription(description: { sdp?: string }): Promise<void>;
  setRemoteDescription(description: { type: 'answer'; sdp: string }): Promise<void>;
  close(): void;
}

/** The call's own audio statistics. Chromium leaves the per-source audio level empty here. */
export interface BrowserAudioReceiver {
  getStats?(): Promise<{
    forEach(visit: (entry: { readonly type: string; readonly totalAudioEnergy?: number }) => void): void;
  }>;
}

export interface BrowserTrackEvent {
  readonly receiver?: BrowserAudioReceiver;
  readonly track: BrowserMediaTrack;
  readonly streams: BrowserMediaStream[];
}

/** Host-owned remote playback. Omit playback notifications when the host cannot observe them. */
export interface RealtimeRemoteOutput {
  attach(stream: BrowserMediaStream, track: BrowserMediaTrack): void | Promise<void>;
  suppress(on: boolean): void;
  dispose(): void;
  onPlaybackState?: ((playing: boolean) => void) | null;
}

export interface BrowserEnvironment {
  navigator: {
    mediaDevices?: { getUserMedia(constraints: VoiceMicrophoneConstraints): Promise<BrowserMediaStream> };
  };
  RTCPeerConnection?: new () => BrowserPeerConnection;
  MediaStream: new (tracks: BrowserMediaTrack[]) => BrowserMediaStream;
  document?: { createElement(tag: 'audio'): BrowserAudio };
}

export const ICE_TIMEOUT_MS = 10_000;
export const CONNECTION_TIMEOUT_MS = 15_000;
export const NEGOTIATION_TIMEOUT_MS = 15_000;

export function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function messageType(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

interface ApprovalReadbackIdentity {
  activationId: string;
  approvalId: string;
  revision: number;
  readbackCorrelationId: string;
}

/** Mirror the bounded host envelope without importing the voice mode into core. */
function approvalReadbackIdentity(value: Record<string, unknown>): ApprovalReadbackIdentity | undefined {
  const { activationId, approvalId, revision, readbackCorrelationId, text } = value;
  const identifier = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256;
  if (
    Object.keys(value).length !== 6 ||
    !identifier(activationId) ||
    !identifier(approvalId) ||
    !identifier(readbackCorrelationId) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof text !== 'string' ||
    text.length > 8192 ||
    !text.trim()
  )
    return undefined;
  return { activationId, approvalId, revision, readbackCorrelationId };
}

export function validateEvent(event: string): Record<string, unknown> {
  if (byteLength(event) > REALTIME_CLIENT_LIMITS.eventBytes)
    throw new Error('Realtime event exceeds the maximum size.');
  let value: unknown;
  try {
    value = JSON.parse(event);
  } catch {
    throw new Error('Realtime event must be valid JSON.');
  }
  const record = value as Record<string, unknown>;
  if (messageType(value) === undefined && record?.kind !== 'approval_readback')
    throw new Error('Realtime event must contain a type.');
  return record;
}

export function assertSdp(sdp: string | undefined): asserts sdp is string {
  if (typeof sdp !== 'string' || sdp.length === 0) throw new Error('Realtime SDP is missing.');
  if (byteLength(sdp) > REALTIME_CLIENT_LIMITS.sdpBytes) throw new Error('Realtime SDP exceeds the maximum size.');
}

/** One outstanding host-issued identity, valid only across continuous playback on the same route. */
export class BrowserApprovalReadback {
  private pending: { identity: ApprovalReadbackIdentity; deadline: number } | undefined;
  private remoteTrack: BrowserMediaTrack | undefined;
  private playing = false;
  private audio: BrowserAudio | undefined;
  public constructor(private readonly options: BrowserRealtimeOptions) {}

  public attach(track: BrowserMediaTrack): void {
    if (this.options.exactReadbackCorrelation !== true) return;
    this.detachRemoteTrack();
    this.remoteTrack = track;
    track.onmute = this.invalidate;
    track.onended = this.invalidate;
  }

  public attachAudio(audio: BrowserAudio): void {
    if (!this.remoteTrack) return;
    this.audio = audio;
    audio.onvolumechange = this.invalidate;
  }

  public readonly invalidate = (): void => {
    this.pending = undefined;
    this.playing = false;
  };

  public playback(playing: boolean): void {
    if (!playing) this.invalidate();
    else this.playing = true;
  }

  public send(value: Record<string, unknown>, channel: BrowserDataChannel): void {
    this.pending = undefined;
    const identity = approvalReadbackIdentity(value);
    if (!identity || !this.canVerifyPlayback()) return;
    channel.send(JSON.stringify(value));
    this.pending = { identity, deadline: Date.now() + 30_000 };
  }

  public complete(receipt: Record<string, unknown>): string | undefined {
    const pending = this.pending;

    if (!pending || receipt.readbackCorrelationId !== pending.identity.readbackCorrelationId) return;
    this.pending = undefined;
    if (
      !this.canVerifyPlayback() ||
      Date.now() >= pending.deadline ||
      Object.keys(receipt).length !== 7 ||
      receipt.activationId !== pending.identity.activationId ||
      receipt.approvalId !== pending.identity.approvalId ||
      receipt.revision !== pending.identity.revision ||
      receipt.suppressOutput !== false ||
      receipt.uninterrupted !== true
    )
      return;
    return JSON.stringify({
      type: 'approval_readback.completed',
      ...pending.identity,
      suppressOutput: false,
      uninterrupted: true,
    });
  }

  // A provider receipt alone cannot prove the local sink played the whole utterance.
  private canVerifyPlayback(): boolean {
    return (
      this.options.exactReadbackCorrelation === true &&
      this.options.protocol === 'quicksilver' &&
      this.options.controlTransport === 'client-relay' &&
      this.playing &&
      this.remoteTrack?.enabled === true &&
      !this.remoteTrack.muted &&
      this.remoteTrack.readyState !== 'ended' &&
      !this.audio?.muted &&
      !this.audio?.paused &&
      this.audio?.volume !== 0
    );
  }

  public detachRemoteTrack(): void {
    this.invalidate();
    if (this.audio) this.audio.onvolumechange = null;
    this.audio = undefined;
    if (!this.remoteTrack) return;
    this.remoteTrack.onmute = null;
    this.remoteTrack.onended = null;
    this.remoteTrack = undefined;
  }
}

function raceAbortAndTimeout<A>(
  effect: Effect.Effect<A, PoBoundaryFailure>,
  signal: AbortSignal,
  timeoutMs?: number,
  timeoutMessage?: string,
): Effect.Effect<A, PoBoundaryFailure> {
  return Effect.suspend(() => {
    if (signal.aborted) {
      return Effect.fail(poBoundaryFailure(new Error('Realtime browser session was closed.')));
    }
    const abortEffect = Effect.callback<never, PoBoundaryFailure>((resume) => {
      const aborted = (): void => {
        resume(Effect.fail(poBoundaryFailure(new Error('Realtime browser session was closed.'))));
      };
      if (signal.aborted) {
        aborted();
        return;
      }
      signal.addEventListener('abort', aborted, { once: true });
      return Effect.sync(() => signal.removeEventListener('abort', aborted));
    });
    const guardEffect =
      timeoutMs === undefined
        ? abortEffect
        : Effect.raceFirst(
            abortEffect,
            Effect.callback<never, PoBoundaryFailure>((resume) => {
              const timer = setTimeout(() => {
                resume(Effect.fail(poBoundaryFailure(new Error(timeoutMessage))));
              }, timeoutMs);
              return Effect.sync(() => clearTimeout(timer));
            }),
          );
    return Effect.raceFirst(guardEffect, effect);
  });
}

export async function waitForIce(peer: BrowserPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === 'complete') return;
  const iceEffect = Effect.callback<void, PoBoundaryFailure>((resume) => {
    const changed = (): void => {
      if (signal.aborted || peer.iceGatheringState !== 'complete') return;
      peer.removeEventListener('icegatheringstatechange', changed);
      resume(Effect.void);
    };
    peer.addEventListener('icegatheringstatechange', changed);
    changed();
    return Effect.sync(() => peer.removeEventListener('icegatheringstatechange', changed));
  });
  await runPoBoundaryPromise(
    raceAbortAndTimeout(iceEffect, signal, ICE_TIMEOUT_MS, 'Realtime ICE gathering timed out.'),
  );
}

export async function waitForConnection(
  peer: BrowserPeerConnection,
  channel: BrowserDataChannel | undefined,
  signal: AbortSignal,
): Promise<void> {
  const ready = (): boolean => peer.connectionState === 'connected' && (!channel || channel.readyState === 'open');
  if (ready()) return;
  const connectionEffect = Effect.callback<void, PoBoundaryFailure>((resume) => {
    const cleanup = (): void => {
      peer.removeEventListener('connectionstatechange', changed);
      channel?.removeEventListener('open', changed);
      channel?.removeEventListener('close', changed);
    };
    const changed = (): void => {
      if (signal.aborted) return;
      if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected') {
        cleanup();
        resume(Effect.fail(poBoundaryFailure(new Error(`Realtime connection ${peer.connectionState}.`))));
        return;
      }
      if (channel?.readyState === 'closed') {
        cleanup();
        resume(Effect.fail(poBoundaryFailure(new Error('Realtime event channel closed.'))));
        return;
      }
      if (!ready()) return;
      cleanup();
      resume(Effect.void);
    };
    peer.addEventListener('connectionstatechange', changed);
    channel?.addEventListener('open', changed);
    channel?.addEventListener('close', changed);
    changed();
    return Effect.sync(cleanup);
  });
  await runPoBoundaryPromise(
    raceAbortAndTimeout(connectionEffect, signal, CONNECTION_TIMEOUT_MS, 'Realtime connection timed out.'),
  );
}

export function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs?: number,
  timeoutMessage?: string,
): Promise<T> {
  return runPoBoundaryPromise(
    raceAbortAndTimeout(
      Effect.tryPromise({ try: () => promise, catch: poBoundaryFailure }),
      signal,
      timeoutMs,
      timeoutMessage,
    ),
  );
}

const ANNOUNCEMENT_INSTRUCTION =
  'Share these updates only at a conversational pause. Stop and listen when the user speaks.';

export function serializeAnnouncementBatches(values: Iterable<string>): string[] {
  const serialize = (text: string): string =>
    JSON.stringify({
      type: 'session.context.append',
      channel: 'speakable',
      content: [{ type: 'input_text', text: `${ANNOUNCEMENT_INSTRUCTION}\n\n${text}` }],
    });
  const messages: string[] = [];
  let batch = '';
  for (const text of values) {
    // Bound even heavily escaped Unicode text below the transport event limit.
    const characters = Array.from(text);
    for (let offset = 0; offset < characters.length; offset += 4096) {
      const chunk = characters.slice(offset, offset + 4096).join('');
      const combined = batch ? `${batch}\n\n${chunk}` : chunk;
      if (byteLength(serialize(combined)) > REALTIME_CLIENT_LIMITS.eventBytes) {
        messages.push(serialize(batch));
        batch = chunk;
      } else batch = combined;
    }
  }
  if (batch) messages.push(serialize(batch));
  return messages;
}

export function stopMediaStreamTracks(stream: BrowserMediaStream): void {
  const errors: unknown[] = [];
  for (const track of stream.getTracks()) {
    track.onended = null;
    try {
      track.stop();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Microphone release failed.');
}

export const SPEECH_DETECTION = { energy: 0.0001, pollMs: 250, quietPolls: 4 } as const;

export function watchReceiverSpeech(
  receiver: BrowserAudioReceiver,
  isActive: (timer: ReturnType<typeof setInterval>) => boolean,
  onSpeaking: (speaking: boolean) => void,
): ReturnType<typeof setInterval> {
  let quiet: number = SPEECH_DETECTION.quietPolls;
  let heard: number | undefined;
  let looking = false;
  const look = async () => {
    if (looking) return;
    looking = true;
    try {
      let energy = 0;
      (await receiver.getStats?.())?.forEach((entry) => {
        if (entry.type === 'inbound-rtp') energy += entry.totalAudioEnergy ?? 0;
      });
      if (!isActive(timer)) return;
      quiet = heard !== undefined && energy - heard > SPEECH_DETECTION.energy ? 0 : quiet + 1;
      heard = energy;
    } catch {
      quiet += 1;
    } finally {
      looking = false;
    }
    if (!isActive(timer)) return;
    onSpeaking(quiet < SPEECH_DETECTION.quietPolls);
  };
  const timer = setInterval(() => void look(), SPEECH_DETECTION.pollMs);
  return timer;
}
