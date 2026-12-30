export const COMPUTER_USE_IPC_VERSION = 1;
export const COMPUTER_USE_IPC_REQUEST = 'po:computer-use:request';
export const COMPUTER_USE_IPC_RESPONSE = 'po:computer-use:response';
export const COMPUTER_USE_IPC_CANCEL = 'po:computer-use:cancel';
export const COMPUTER_USE_MAX_IPC_BYTES = 8 * 1024 * 1024;

export type ComputerUseDesktopOperation =
  | 'status'
  | 'targets'
  | 'verify_window'
  | 'activate'
  | 'observe'
  | 'act'
  | 'stop'
  | 'annotate'
  | 'pause'
  | 'resume'
  | 'seal'
  | 'set_cursor_speed'
  | 'lease_status'
  | 'resync_sequence'
  | 'emergency_stop';
export interface DesktopComputerUsePolicySnapshot {
  readonly enabled: boolean;
  readonly liveDesktop: {
    readonly enabled: boolean;
    readonly vision: boolean;
    readonly control: boolean;
    readonly hybridInput: boolean;
    readonly defaultRetention: 'ephemeral' | 'record';
    readonly cursorSpeed: 'slow' | 'normal' | 'fast' | 'instant';
  };
}
export interface ComputerUseFailureDetails {
  readonly preExecution?: true;
  readonly sequence?: number;
  readonly authoritativeNextSequence?: number;
}
export type LiveEvent = { grantId: string; epoch: number; event: string };
export type LiveFrame = { meta: Record<string, unknown> & { grantId: string; epoch: number }; bytes: Buffer };
export type PolicyChange = {
  policy: DesktopComputerUsePolicySnapshot;
  revokedGrants?: { sessionId: string; grantId: string; reason: string }[];
};

export interface ComputerUseDesktopRequest {
  readonly type: typeof COMPUTER_USE_IPC_REQUEST | 'po:computer-use:control' | 'po:computer-use:emergency-stop';
  readonly version: 1 | 2;
  readonly requestId: string;
  readonly sessionId: string;
  readonly operation: ComputerUseDesktopOperation;
  readonly payload?: unknown;
}

export type ComputerUseDesktopResponse =
  | {
      readonly type: typeof COMPUTER_USE_IPC_RESPONSE;
      readonly version: 1 | 2;
      readonly requestId: string;
      readonly hostGeneration: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: typeof COMPUTER_USE_IPC_RESPONSE;
      readonly version: 1 | 2;
      readonly requestId: string;
      readonly hostGeneration: string;
      readonly ok: false;
      readonly error: string;
      readonly code: string;
      readonly details?: ComputerUseFailureDetails;
    };

export interface ComputerUseBackendGrant {
  readonly grantId: string;
  readonly runId: string;
  readonly expiresAt?: number | undefined;
}

export interface ComputerUseStopArtifact {
  readonly kind: 'screen_recording';
  readonly path: string;
  readonly contentType: 'video/mp4';
  /** Live recordings are video only. Legacy recordings may include the microphone. */
  readonly audioScope: 'none' | 'target_application' | 'target_application_and_microphone';
}

export interface ComputerUseStopResult {
  readonly stopped: boolean;
  readonly artifact?: ComputerUseStopArtifact;
  readonly trace?: {
    readonly kind: 'trace_jsonl';
    readonly path: string;
    readonly contentType: 'application/x-ndjson';
  };
  readonly windows?: readonly {
    readonly kind: 'window_png';
    readonly path: string;
    readonly contentType: 'image/png';
    readonly sequence: number;
    readonly width: number;
    readonly height: number;
  }[];
}

/** Sound from other apps as a base64 WAV file. Never saved. */
export interface ComputerUseHeard {
  readonly sound?: string;
  readonly soundFailed?: string;
}

export interface ComputerUseBackend {
  status(): Promise<unknown>;
  /** Existing exclusive grant only. Does not capture or authorize anything. */
  recordingStatus?(grantId: string): 'active' | 'ended' | 'error' | undefined;
  targets(live?: boolean): Promise<unknown>;
  verifyWindow?(input: {
    sessionId: string;
    grantId: string;
    epoch: number;
    bounds: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<unknown>;
  emergencyStop?(grantId: string): Promise<boolean>;
  control?(grantId: string, method: ComputerUseDesktopOperation, params: Record<string, unknown>): Promise<unknown>;
  subscribeLive?(event: (value: LiveEvent) => void, frame: (value: LiveFrame) => void): void;
  selectTarget?(signal?: AbortSignal): Promise<unknown>;
  activate(input: {
    sessionId: string;
    grantId: string;
    runId: string;
    expiresAt?: number | undefined;
    payload: unknown;
    signal?: AbortSignal;
  }): Promise<unknown>;
  observe(input: { sessionId: string; grantId: string; payload: unknown; signal?: AbortSignal }): Promise<unknown>;
  /** Starts listening to other apps and returns what they played since the last call. Off ends it. */
  hear?(input: { sessionId: string; grantId: string; on: boolean }): Promise<ComputerUseHeard>;
  act(input: {
    sessionId: string;
    grantId: string;
    sequence: number;
    epoch?: number;
    executionFence?: unknown;
    payload: unknown;
    signal?: AbortSignal;
  }): Promise<unknown>;
  stop(input: { sessionId: string; grantId: string; reason: string }): Promise<ComputerUseStopResult>;
}

/**
 * What the person approved. A server from before this field existed told the person that Po would
 * control and record, so an absent list means all of it.
 */
export function computerUseAccess(activation: unknown): {
  readonly control: boolean;
  readonly record: boolean;
  readonly hear: boolean;
} {
  const access =
    typeof activation === 'object' && activation !== null ? (activation as { access?: unknown }).access : undefined;
  if (access === undefined) return { control: true, record: true, hear: false };
  if (
    !Array.isArray(access) ||
    !access.includes('see') ||
    new Set(access).size !== access.length ||
    access.some((item) => item !== 'see' && item !== 'control' && item !== 'record' && item !== 'hear')
  )
    throw new Error('The approved computer access is invalid.');
  return { control: access.includes('control'), record: access.includes('record'), hear: access.includes('hear') };
}
