import type { PoNotificationEntryData } from '@agimon-ai/po-core';
import type { Effect } from 'effect';

export type NativePushRegistration =
  | { platform: 'ios'; token: string; hostRef?: string; environment: 'development' | 'production' }
  | { platform: 'android'; token: string; hostRef?: string };

export interface NativeLiveActivityRegistration {
  /** ActivityKit update token, never the ordinary notification device token. */
  activityToken: string;
  environment: 'development' | 'production';
}

export type NativeLiveActivityJson =
  | null
  | boolean
  | number
  | string
  | NativeLiveActivityJson[]
  | { [key: string]: NativeLiveActivityJson };

export type NativeLiveActivityPayload = {
  /** APNs times are Unix seconds, not JavaScript milliseconds. */
  timestamp: number;
  contentState: { name: string; props: Record<string, NativeLiveActivityJson> };
} & (
  | { event: 'update'; staleDate?: number; dismissalDate?: never }
  | { event: 'end'; staleDate?: never; dismissalDate?: number }
);

export interface NativePushRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  http2?: boolean;
}
export interface NativePushResponse {
  status: number;
  body: string;
}
/** Structural subset of PoHostCryptoService used for JWT signing. */
export interface NativePushCrypto {
  signSync?(
    algorithm: 'sha256' | null,
    data: Uint8Array,
    privateKey: string,
    dsaEncoding?: 'der' | 'ieee-p1363',
  ): Uint8Array;
}

export interface NativePushHttp2Session {
  request(request: Request): Promise<Response>;
  close(): Promise<void>;
}

/** Host-owned runner for Effect work bridged into Promise-returning APIs. */
export type NativePushRunEffect = <A, E>(work: Effect.Effect<A, E>) => Promise<A>;

/** Promise-based HTTP/2 transport adapter bridged from HostNetwork by the host runtime. */
export interface NativePushNetwork {
  connectHttp2?(origin: string, signal: AbortSignal): Promise<NativePushHttp2Session>;
  fetch?(url: string, init?: RequestInit): Promise<Response>;
}

export interface NativePushSenderOptions {
  apns?: { key: string; keyId: string; teamId: string };
  fcm?: { clientEmail: string; privateKey: string; projectId: string };
  hostCrypto?: NativePushCrypto;
  hostNetwork?: NativePushNetwork;
  runEffect?: NativePushRunEffect;
  now?: () => number;
  request?: (request: NativePushRequest) => Promise<NativePushResponse>;
  timeoutMs?: number;
  diagnostic?: (event: {
    provider: 'apns' | 'fcm';
    outcome: 'failed' | 'unavailable' | 'invalid';
    status?: number;
    reason?: string;
  }) => void;
}
export type NativePushRefKind = 'approval' | 'feedback' | 'idle-feedback' | 'message' | 'objectives';

export interface NativePushSendMeta {
  readonly refKind?: NativePushRefKind;
  readonly refId?: string;
  readonly eventKey?: string;
}

export interface NativePushSender {
  send(
    registration: NativePushRegistration,
    notification: PoNotificationEntryData,
    sessionId?: string,
    meta?: NativePushSendMeta,
  ): Promise<{ invalid: boolean }>;
  sendLiveActivity(
    registration: NativeLiveActivityRegistration,
    payload: NativeLiveActivityPayload,
  ): Promise<{ invalid: boolean }>;
  close(): void;
}
