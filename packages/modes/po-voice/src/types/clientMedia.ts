import type { SpeechPresenceDetector } from './clientCaptureActivity';
import type { RealtimeMediaCommand, RealtimeMediaTransport } from './realtime';

export type { VoiceMicrophoneConstraints } from '@agimon-ai/po-core/web';

export const VOICE_MEDIA_API_BASE_PATH = 'voice-media';
export const VOICE_MEDIA_PROTOCOL_VERSION = 7;
export const VOICE_MEDIA_SAMPLE_RATE = 16_000;
export const VOICE_MEDIA_CHANNELS = 1;
export const VOICE_MEDIA_BITS_PER_SAMPLE = 16;
export const VOICE_MEDIA_CONTENT_TYPE = 'application/vnd.po.pcm-s16le';
export const VOICE_MEDIA_ACTIVITY_STATE_HEADER = 'x-po-voice-activity-state';
export const VOICE_MEDIA_PLAYBACK_STATE_HEADER = 'x-po-playback-state';
export const VOICE_MEDIA_ACTIVITY_LEVEL_HEADER = 'x-po-voice-activity-level';
export const VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER = 'x-po-voice-activity-elapsed';
export const VOICE_MEDIA_ACTIVITY_EPOCH_HEADER = 'x-po-voice-activity-epoch';
export const VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER = 'x-po-voice-activity-speech-ms';
export const VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER = 'x-po-voice-activity-echo-speech-ms';
export const VOICE_MEDIA_WAKE_TYPE = 'voice_media_wake';
export const VOICE_MEDIA_HEARTBEAT_MS = 5_000;
export const VOICE_MEDIA_EVENT_WAIT_NONE = '0';

export const VOICE_MEDIA_ROUTES = {
  clientConnect: '/client/connect',
  clientDisconnect: '/client/disconnect',
  clientEvents: '/client/events',
  clientHeartbeat: '/client/heartbeat',
  clientAudio: '/client/audio',
  clientDeviceReleased: '/client/device-released',
  clientDictationAck: '/client/dictation-ack',
  clientCaptureStopped: '/client/capture-stopped',
  clientPlaybackAudio: '/client/playback-audio',
  clientPlaybackResult: '/client/playback-result',
  hostCaptureStart: '/host/capture/start',
  hostCaptureAudio: '/host/capture/audio',
  hostCaptureStop: '/host/capture/stop',
  hostCaptureAbort: '/host/capture/abort',
  hostPlaybackStart: '/host/playback/start',
  hostPlaybackAudio: '/host/playback/audio',
  hostPlaybackAudioEnd: '/host/playback/audio-end',
  hostPlaybackResult: '/host/playback/result',
  hostPlaybackStop: '/host/playback/stop',
  hostPlaybackAbort: '/host/playback/abort',
} as const;

export type VoiceClientKind = 'browser' | 'native';
export type VoiceMediaControlLocation = 'local' | 'remote';

export interface VoiceMediaCapabilities {
  capture: boolean;
  playback: boolean;
  captureActivity: boolean;
  autonomousOrchestration: boolean;
  playbackDucking?: boolean;
  streamedPlayback?: boolean;
  realtime?: boolean;
  outputSuppression?: boolean;
  terminalDeviceRelease?: boolean;
}

export type VoiceMediaCaptureMode = 'manual' | 'autonomous';
export type VoiceMediaPlaybackDelivery = 'client' | 'streamed';
export type VoiceMediaCaptureActivityState = 'listening' | 'speech' | 'endpoint';

export interface VoiceMediaCaptureActivity {
  state: VoiceMediaCaptureActivityState;
  levelDbfs: number;
  elapsedMs: number;
  epoch?: number;
  classifiedSpeechMs?: number;
  echoDiscriminatedSpeechMs?: number;
}

export interface VoiceMediaCaptureConfiguration {
  mode: VoiceMediaCaptureMode;
  activityControl: 'host' | 'client';
  endpointSilenceMs?: number;
}

export interface VoiceMediaConnectRequest {
  version: typeof VOICE_MEDIA_PROTOCOL_VERSION;
  clientId: string;
  connectionId: string;
  clientKind: VoiceClientKind;
  controlLocation: VoiceMediaControlLocation;
  capabilities: VoiceMediaCapabilities;
  /** Accept a successful standby response instead of HTTP 409 when another client holds the lease. */
  acceptStandby?: boolean;
  /** A deliberate activation may reclaim this instance after it was displaced. */
  claimForActivation?: boolean;
  /** Explicit cross-device takeover, fenced against the last observed owner. */
  takeoverGeneration?: number;
}

export interface VoiceSessionOwner {
  deviceId: string;
  instanceId: string;
  connectionId: string;
  generation: number;
}

export interface VoiceOwnershipConflict {
  code: 'VOICE_OWNERSHIP_CONFLICT';
  owner: VoiceSessionOwner & { deviceName: string };
}

export interface VoiceMediaWake {
  eventEpoch: string;
  sequence: number;
  deviceId?: string;
}

export interface VoiceDeviceRelease {
  retirementGeneration: number;
  acquisitionToken: string;
  hardwareReleased: boolean;
  teardownError?: string;
}

export interface VoiceMediaConnectResult {
  terminalDeviceRelease?: boolean;
  acquisitionToken?: string;
  capabilities?: {
    controlV2: boolean;
    releaseRecovery: boolean;
    switchRequestCorrelation: boolean;
    outputSuppressionControl: boolean;
  };
  obligations?: readonly { retirementGeneration: number; obligations: readonly string[] }[];
  outputSuppressed?: boolean;
  /** Host-issued lease; replaces the connect attempt nonce on subsequent requests. */
  mediaConnectionId?: string;
  registrationGeneration?: number;
  version: typeof VOICE_MEDIA_PROTOCOL_VERSION;
  cursor: number;
  eventEpoch?: string;
  heartbeatMs?: number;
}

/** Standby grants no lease or event cursor. Older clients retain the HTTP 409 contract. */
export type VoiceMediaConnectResponse =
  | VoiceMediaConnectResult
  | { version: typeof VOICE_MEDIA_PROTOCOL_VERSION; standby: true; conflict?: VoiceOwnershipConflict };

export type VoiceMediaHeartbeatResult = VoiceMediaWake;

export type VoiceMediaClientEvent =
  | RealtimeMediaCommand
  | {
      sequence: number;
      type: 'capture-start';
      acquisitionToken?: string;
      retirementGeneration?: number;
      captureId: string;
      sampleRate: typeof VOICE_MEDIA_SAMPLE_RATE;
      channels: typeof VOICE_MEDIA_CHANNELS;
      bitsPerSample: typeof VOICE_MEDIA_BITS_PER_SAMPLE;
      configuration: VoiceMediaCaptureConfiguration;
    }
  | { sequence: number; type: 'capture-stop'; captureId: string }
  | {
      sequence: number;
      type: 'capture-abort';
      captureId: string;
      terminalDeviceRelease?: boolean;
      retirementGeneration?: number;
    }
  | {
      sequence: number;
      type: 'playback-start';
      playbackId: string;
      text: string;
      delivery?: VoiceMediaPlaybackDelivery;
      voice?: string;
      rate?: number;
    }
  | { sequence: number; type: 'playback-stop'; playbackId: string }
  | { sequence: number; type: 'playback-abort'; playbackId: string };

export type VoiceMediaPlaybackOutcome = 'completed' | 'stopped' | 'aborted' | 'failed';

export interface VoiceMediaPlaybackResult {
  playbackId: string;
  outcome: VoiceMediaPlaybackOutcome;
  error?: string;
}

export interface VoiceMediaTransport extends Partial<RealtimeMediaTransport> {
  connect(
    clientId: string,
    connectionId: string,
    capabilities: VoiceMediaCapabilities,
  ): Promise<VoiceMediaConnectResult>;
  /** Refreshes optional capabilities without changing active work or event position. */
  refreshCapabilities?(clientId: string, connectionId: string, capabilities: VoiceMediaCapabilities): Promise<void>;
  disconnect(clientId: string, connectionId: string): Promise<void>;
  nextEvent(
    clientId: string,
    connectionId: string,
    after: number,
    signal: AbortSignal,
  ): Promise<VoiceMediaClientEvent | undefined>;
  sendAudio(
    clientId: string,
    connectionId: string,
    captureId: string,
    pcm: Uint8Array,
    activity?: VoiceMediaCaptureActivity,
  ): Promise<void>;
  deviceReleased?(clientId: string, connectionId: string, proof: VoiceDeviceRelease): Promise<void>;
  captureStopped(clientId: string, connectionId: string, captureId: string, error?: string): Promise<void>;
  receivePlaybackAudio?(
    clientId: string,
    connectionId: string,
    playbackId: string,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  receivePlaybackAudioStream?(
    clientId: string,
    connectionId: string,
    playbackId: string,
    signal: AbortSignal,
  ): AsyncIterable<Uint8Array>;
  playbackFinished(clientId: string, connectionId: string, result: VoiceMediaPlaybackResult): Promise<void>;
}

export interface VoiceMediaCapture {
  completion?: Promise<void>;
  stop(): Promise<void>;
}

/** Optional browser-local speech input. The original capture PCM remains authoritative for transport. */
export interface VoiceMediaCaptureSpeechAnalysis {
  speechPcm: Uint8Array;
  echoReferenceActive: boolean;
  echoDiscriminated: boolean;
}

export interface VoiceMediaPlayback {
  readonly completion: Promise<VoiceMediaPlaybackResult>;
  stop(outcome: Extract<VoiceMediaPlaybackOutcome, 'stopped' | 'aborted'>): void;
  duck?(targetGain: number, fadeMs: number, holdMs: number): void;
}

/** Client hardware boundary. Browser and future native clients implement the same contract. */
export interface VoiceMediaDevice {
  readonly capabilities: VoiceMediaCapabilities;
  /** Initializes optional authoritative media processors after baseline capabilities are available. */
  prepare?(): Promise<void>;
  createSpeechPresenceDetector?(): SpeechPresenceDetector | undefined;
  startCapture(
    onPcm: (pcm: Uint8Array, speechAnalysis?: VoiceMediaCaptureSpeechAnalysis) => void,
  ): Promise<VoiceMediaCapture>;
  speak(
    request: Extract<VoiceMediaClientEvent, { type: 'playback-start' }>,
    audio?: Promise<Uint8Array>,
  ): VoiceMediaPlayback;
  speakStream?(
    request: Extract<VoiceMediaClientEvent, { type: 'playback-start' }>,
    audio: AsyncIterable<Uint8Array>,
  ): VoiceMediaPlayback;
  close(): Promise<void>;
}

export function voiceMediaUrl(
  sessionRoot: string,
  sessionId: string,
  route: string,
  params: Record<string, string> = {},
): string {
  const search = new URLSearchParams({ session: sessionId, ...params });
  return `${sessionRoot}/plugins/${VOICE_MEDIA_API_BASE_PATH}${route}?${search.toString()}`;
}
