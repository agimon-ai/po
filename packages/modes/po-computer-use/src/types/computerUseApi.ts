import type { LiveActivationProposal } from '@agimon-ai/po-core/liveDesktop';

export const API_BASE_PATH = 'computer-use';
export const computerUseChannelType = 'computer_use_state';
export const COMPUTER_USE_MODE_ID = 'computer-use';
export const COMPUTER_USE_STATUS_KEY = 'po-computer-use';
export const COMPUTER_USE_MODE_STATUS_KEY = 'po-computer-use-mode';
export const COMPUTER_USE_MAX_DURATION_MS = 1_800 * 1_000;
export const COMPUTER_USE_DEFAULT_DURATION_MS = 300 * 1_000;
/** The session lengths a person can pick when granting control, up to the maximum. */
export const COMPUTER_USE_DURATION_CHOICES_MS = [
  COMPUTER_USE_DEFAULT_DURATION_MS,
  900_000,
  COMPUTER_USE_MAX_DURATION_MS,
] as const;
export const COMPUTER_USE_CONFIRMATION_WINDOW_MS = 2 * 60 * 1_000;

/**
 * Every path this API answers on, below its mount.
 *
 * The typed route table in `./apiRoutes` is built from this, the dispatcher
 * reads that table, and the hub channel addresses the broker with these same
 * strings, so a route cannot move on one side alone.
 */
export const COMPUTER_USE_ROUTES = {
  artifact: '/artifact',
  agentState: '/agent/state',
  agentObserve: '/agent/observe',
  agentAction: '/agent/action',
  agentStop: '/agent/stop',
  hubLiveDetails: '/hub/live-details',
  hubState: '/hub/state',
  hubActivation: '/hub/activation',
  hubAuthorization: '/hub/authorization',
  hubControlNext: '/hub/control-next',
  hubControlComplete: '/hub/control-complete',
  hubSpeed: '/hub/cursor-speed',
  hubResume: '/hub/resume',
  hubNext: '/hub/next',
  hubComplete: '/hub/complete',
  hubStop: '/hub/stop',
  hubRequestLiveActivation: '/hub/request-live-activation',
  hubRequestStop: '/hub/request-stop',
} as const;

export const COMPUTER_USE_WAKE_LIMIT = 1_000_000;

/** A consented trace extra, read through the same grant-bound host store as the recording. */
export interface ComputerUseTraceFileView {
  readonly artifactId: string;
  readonly sizeBytes: number;
  readonly sequence?: number;
}

export interface ComputerUseArtifactView {
  readonly artifactId: string;
  readonly status: 'ready' | 'failed';
  readonly sizeBytes?: number;
  readonly downloadUrl?: string;
  readonly previewUrl?: string;
  readonly actionCount?: number;
  readonly completedAt?: string;
  readonly trace?: ComputerUseTraceFileView;
  readonly windows?: readonly ComputerUseTraceFileView[];
  readonly failure?: { readonly code: string; readonly message: string };
}

export type CursorSpeed = 'slow' | 'normal' | 'fast' | 'instant';
export interface LiveActionView {
  readonly operation: 'act';
  readonly kind: string;
  readonly timestamp: number;
  readonly outcome: 'succeeded' | 'failed' | 'uncertain' | 'cancelled';
}

/** What one request asks for. The others all need see. Only the Fast computer use switch asks to hear. */
export type ComputerUseAccess = 'see' | 'control' | 'hear' | 'record';

export interface ComputerUseSessionView {
  /** What the person approved. Absent for Live Desktop, which reports its own capabilities. */
  readonly access?: readonly ComputerUseAccess[];
  readonly execution?: 'background';
  readonly live?: {
    readonly control: boolean;
    readonly retention: 'ephemeral' | 'record';
    readonly cursorSpeed: CursorSpeed;
    readonly latestAction?: LiveActionView;
    readonly feed?: readonly LiveActionView[];
  };
  readonly sessionId: string;
  readonly revision: number;
  readonly wake: number;
  readonly phase:
    | 'inactive'
    | 'awaiting_confirmation'
    | 'activating'
    | 'active'
    | 'paused_takeover'
    | 'paused_approval'
    | 'sealed'
    | 'resyncing'
    | 'stopping'
    | 'failed';
  readonly epoch?: number;
  readonly controlPending?: true;
  readonly requestId?: string;
  readonly target?: Record<string, unknown>;
  readonly durationMs?: number;
  readonly expiresAt?: number;
  readonly failure?: { readonly code: string; readonly message: string };
  readonly artifact?: ComputerUseArtifactView;
}

export interface ComputerUseActivationRequest {
  readonly requestId: string;
  /** Ordinary access only. Desktop records only when this includes record. */
  readonly access?: readonly ComputerUseAccess[];
  readonly execution?: 'background';
  readonly target?: Record<string, unknown>;
  /** Live only. Ordinary access has no time limit. */
  readonly durationSeconds?: number;
  readonly createdAt: number;
  readonly confirmationExpiresAt: number;
  /** Set by the session broker only after the person grants access. */
  readonly confirmedAt?: number;
  /** True only when the person approved keeping a redacted trace and window images for this one window. */
  readonly traceConsent: boolean;
  readonly caller:
    | { readonly locality: 'approval'; readonly approvalId: string }
    | { readonly locality: 'fast'; readonly requestId: string; readonly channel: 'web' | 'phone' };
}

export interface ComputerUseBrokerRequest {
  readonly id: string;
  readonly operation: 'observe' | 'act' | 'annotate';
  readonly executionFence?: Record<string, unknown>;
  readonly payload?: unknown;
  readonly grantId: string;
  readonly sequence?: number;
}

export interface ComputerUseChannelPayload {
  readonly liveDetails?: { approvalId: string; details: unknown };
  readonly owner?: true;
  readonly liveEnabled?: true;
  /** The host allows Live to click and type, still subject to approval. */
  readonly liveControl?: true;
  readonly vision?: { readonly provider: string; readonly model: string; readonly billingSource: string };
  readonly state: ComputerUseSessionView;
  readonly targets: readonly Record<string, unknown>[];
  readonly busy?: true;
}

export type ComputerUseBrowserCommand =
  | { readonly action: 'live_details'; readonly approvalId: string }
  | {
      readonly action: 'set_cursor_speed';
      readonly cursorSpeed: CursorSpeed;
      readonly expectedEpoch: number;
      readonly expectedRequestId: string;
    }
  | {
      readonly action: 'resume';
      readonly expectedEpoch: number;
      readonly expectedRequestId: string;
      readonly expectedPhase: 'paused_takeover' | 'sealed';
    }
  | { readonly action: 'status' | 'stop' | 'targets' }
  | { readonly action: 'request_live_activation'; readonly proposal: LiveActivationProposal };
export interface ComputerUseControlRequest {
  readonly id: string;
  readonly operation: 'pause' | 'seal' | 'resume' | 'resync_sequence' | 'set_cursor_speed' | 'lease_status';
  readonly grantId: string;
  readonly payload: Record<string, unknown>;
}
export const LEASE_HOLDING_PHASES = [
  'awaiting_confirmation',
  'activating',
  'active',
  'paused_takeover',
  'paused_approval',
  'sealed',
  'resyncing',
] as const;
