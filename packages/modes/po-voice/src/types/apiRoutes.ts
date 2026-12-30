import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';
import type { Static } from 'typebox';

import type { voiceControlMethod, voiceControlV2Method } from '../schemas/voiceControl';
import {
  VOICE_MEDIA_ROUTES,
  type VoiceMediaClientEvent,
  type VoiceMediaConnectResponse,
  type VoiceMediaWake,
  type VoiceOwnershipConflict,
} from './clientMedia';
import { MANUAL_TRANSCRIPTION_ROUTE, type ManualTranscriptionResult } from './manualTranscription';
import { REALTIME_ROUTES } from './realtime';
import type { VoiceOwnershipDevice } from './voiceOwnership';

/**
 * What `GET /status` answers: the session's voice state plus two readiness reports.
 *
 * Spelled here rather than imported from `src/schemas/apiContracts.ts`, because
 * that file is TypeBox and this one is read by the browser bundle. The contract
 * remains the authority on the wire shape; this is the same shape as types.
 */
export interface VoiceStatusView {
  state: string;
  mode: string;
  manual: string;
  muted: boolean;
  error?: string;
  ownershipConflict?: VoiceOwnershipConflict;
  catalog?: {
    revision: string;
    devices: readonly VoiceOwnershipDevice[];
    targets: { sessionId: string; order: number; label: string }[];
  };
  media: { closed: boolean; capture: boolean; playback: boolean; realtime: boolean };
  readiness: VoiceReadinessView;
}

export interface VoiceReadinessView {
  configured: boolean;
  transcription: boolean;
  error?: string;
  engine?: string;
  mode?: string;
  correctionModel?: string;
}

/** What `POST /control` answers: the session's voice state after the action. */
export type VoiceV2Input = Static<typeof voiceControlV2Method.input>;
export type VoiceV2Result = Static<typeof voiceControlV2Method.output>;
export type VoiceLegacyInput = Static<typeof voiceControlMethod.input>;
export type VoiceControlView = Omit<VoiceStatusView, 'media' | 'readiness'>;

/** Host-owned live companion status; deliberately independent of server service imports. */
export interface GlobalLiveStatusView {
  version: 1;
  state: 'disabled' | 'starting' | 'active' | 'draining' | 'shuttingDown';
  activeSessionId: string | null;
  selectedSessionId?: string;
  readonly armedApproval?: Readonly<{
    hostId: string;
    sessionId: string;
    approvalId: string;
    revision: number;
    expiresAt: number;
  }>;
  orchestrator?: { state: 'ready' | 'opening' | 'unavailable'; sessionId?: string; error?: string };
  muted: boolean;
  error?: string;
  media: { client: boolean; realtime: boolean };
  /** Whether the shared ChatGPT sign-in exists; only `GET /live/status` reports it, and omits it when unreadable. */
  signedIn?: boolean;
}

export interface VoiceRelayBindingResponse {
  binding: string;
  expiresAt: number;
}

export interface VoiceRelayResponse {
  relayBinding?: { id: string; connectionId: string; expiresAt: number };
  status: number;
  headers: Array<[string, string]>;
  body: string;
}
/**
 * The routes a browser calls, as data.
 *
 * No scope and no base path: the build reads both off the
 * `(backend)/api/<base-path>/` folders, so `voice-media` and `voice` each state
 * their mount once, where they create it. This package had them written out in
 * `voiceMediaClientUrl`, again in two hand-rolled dispatch tables, and again in
 * `src/schemas/apiContracts.ts`, and only the contract was ever reviewed.
 *
 * `path` reuses the route constants the server dispatches on rather than
 * restating the strings, because the dispatch is hand-rolled `url.pathname ===`
 * comparison in four services and a one-character drift there is a 404 with no
 * other symptom.
 *
 * Only the browser-reachable half is here. The `/host/` and `/hub/` namespaces
 * in the contract are broker-internal: they refuse anything without the
 * host-issued bearer token, they are called in-process or across the hub, and
 * offering them on a page's client would be offering a guaranteed 404.
 */
export const routes = {
  /*
   * voice: the session's own control surface, and the global readiness read.
   *
   * Both mount at `voice`. The base path is the same at both scopes and the
   * host resolves which handler answers, which is why one folder name serves
   * two `(backend)/api/` trees.
   */
  status: { method: 'GET', path: '/status', response: undefined as unknown as ApiResponseOf<VoiceStatusView> },
  control: { method: 'POST', path: '/control', response: undefined as unknown as ApiResponseOf<VoiceControlView> },
  readiness: { method: 'GET', path: '/readiness', response: undefined as unknown as ApiResponseOf<VoiceReadinessView> },
  liveStatus: {
    method: 'GET',
    path: '/live/status',
    response: undefined as unknown as ApiResponseOf<GlobalLiveStatusView>,
  },
  /** Explicit user action; the authenticated global owner controls its single companion. */
  liveControl: {
    method: 'POST',
    path: '/live/control',
    response: undefined as unknown as ApiResponseOf<GlobalLiveStatusView>,
  },
  relayBinding: {
    method: 'POST',
    path: '/relay-binding',
    response: undefined as unknown as ApiResponseOf<VoiceRelayBindingResponse>,
  },
  relay: {
    method: 'POST',
    path: '/relay',
    query: ['binding'],
    response: undefined as unknown as ApiResponseOf<VoiceRelayResponse>,
  },

  /* voice-media: the client half of the media protocol. */
  clientConnect: {
    method: 'POST',
    path: VOICE_MEDIA_ROUTES.clientConnect,
    response: undefined as unknown as ApiResponseOf<VoiceMediaConnectResponse>,
  },
  clientDictationAck: { method: 'POST', path: VOICE_MEDIA_ROUTES.clientDictationAck },
  clientDeviceReleased: { method: 'POST', path: VOICE_MEDIA_ROUTES.clientDeviceReleased },
  clientDisconnect: { method: 'POST', path: VOICE_MEDIA_ROUTES.clientDisconnect },
  clientHeartbeat: {
    method: 'POST',
    path: VOICE_MEDIA_ROUTES.clientHeartbeat,
    response: undefined as unknown as ApiResponseOf<VoiceMediaWake>,
  },
  /** Answers 204 when no event is pending, so the body is optional. */
  clientEvents: {
    method: 'GET',
    path: VOICE_MEDIA_ROUTES.clientEvents,
    query: ['clientId', 'connectionId', 'after', 'wait'],
    response: undefined as unknown as ApiResponseOf<VoiceMediaClientEvent | undefined>,
  },
  /** PCM16 bytes in, as a Blob the sealed transport relays verbatim. */
  clientAudio: {
    method: 'POST',
    path: VOICE_MEDIA_ROUTES.clientAudio,
    query: ['clientId', 'connectionId', 'captureId'],
  },
  clientCaptureStopped: { method: 'POST', path: VOICE_MEDIA_ROUTES.clientCaptureStopped },
  /**
   * PCM16 bytes out, or a 204 carrying `x-po-playback-state`.
   *
   * No declared response: neither answer is JSON, and the caller reads
   * `result.response` for the bytes, the status and that header.
   */
  clientPlaybackAudio: {
    method: 'GET',
    path: VOICE_MEDIA_ROUTES.clientPlaybackAudio,
    query: ['clientId', 'connectionId', 'playbackId', 'wait'],
  },
  clientPlaybackResult: { method: 'POST', path: VOICE_MEDIA_ROUTES.clientPlaybackResult },
  realtimeNegotiate: {
    method: 'POST',
    path: REALTIME_ROUTES.clientNegotiate,
    response: undefined as unknown as ApiResponseOf<{ sdp: string }>,
  },
  realtimeEvent: { method: 'POST', path: REALTIME_ROUTES.clientEvent },
  realtimeState: { method: 'POST', path: REALTIME_ROUTES.clientState },
  /** One complete `audio/webm`, `audio/mp4`, or `audio/wav` recording, posted as a Blob. */
  manualTranscribe: {
    method: 'POST',
    path: MANUAL_TRANSCRIPTION_ROUTE,
    response: undefined as unknown as ApiResponseOf<ManualTranscriptionResult>,
  },
} as const satisfies ApiRoutes;
