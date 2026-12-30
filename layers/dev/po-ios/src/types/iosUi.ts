/** JSON-only iOS UI contracts. Lease ownership and paths are resolved by the server. */
export const iosActivityChannel = 'ios_activity';
export const iosUiService = 'ios';
export const iosActivityReaderEvent = 'po-ios:activity-reader';

/** A pool simulator's stored lifecycle, as the pool records it. */
export const iosLifecycles = [
  'creating',
  'shutdown',
  'booting',
  'booted',
  'shutting_down',
  'erasing',
  'unknown',
] as const;
export type IosLifecycle = (typeof iosLifecycles)[number];

export interface IosDeviceView {
  id: string;
  name: string;
  kind: 'simulator' | 'device';
  /** Always present, so a client without the optional fields below still shows a row. */
  detail: string;
  /** Marketing name, such as `iPhone 16 Pro`. */
  model?: string;
  /** Platform and version, such as `iOS 18.5`. */
  runtime?: string;
  /** Simulators only. */
  lifecycle?: IosLifecycle;
  state: 'owned' | 'other-session' | 'available' | 'disconnected';
  /** Only present for a lease owned by this session's root. */
  leaseId?: string;
  capture: 'available' | 'unsupported';
}

export interface IosBuildView {
  id: string;
  name: string;
  size: number;
  /** Durable artifact-relative path, never a bearer URL. */
  artifactPath: string;
  registeredAt: string;
}

export interface IosActivityPayload {
  supported: boolean;
  devices: IosDeviceView[];
  build?: IosBuildView;
  error?: string;
}

export type IosFrameReply =
  | { state: 'ok'; src: string; hash: string; capturedAt: number }
  | { state: 'unchanged'; hash: string; capturedAt: number }
  | { state: 'released' }
  | { state: 'capture-unavailable'; message: string }
  | { state: 'error'; message: string };

export type IosBuildShareReply =
  | { ok: true; url: string; expiresAt: number }
  | { ok: false; reason: 'remote-off' | 'changed' | 'missing' | 'unavailable'; message: string };
