import type { LiveDesktopGrantContext, LiveScreen } from '@agimon-ai/po-core/liveDesktop';
import type { RealtimeBrowserState as BrowserState } from '@agimon-ai/po-core/web';

export type { BrowserRealtimeOptions } from '@agimon-ai/po-core/web';

/** Projection only. Media readiness is neither route acknowledgement nor prompt admission. */
export interface LiveVoiceState {
  media: 'unavailable' | 'connecting' | 'connected' | 'recovering' | 'closed' | 'failed';
  speech?: 'listening' | 'muted' | 'speaking' | 'interrupted';
  delegation:
    | 'idle'
    | 'awaiting-transcript'
    | 'admitting'
    | 'working'
    | 'awaiting-approval'
    | 'completed'
    | 'rejected'
    | 'failed';
}

/** Only an acknowledged local route may expose finalized speech. Never persist this projection. */
export type LiveVoicePresentation = LiveVoiceState &
  (
    | { ownership: 'this-session'; sessionId: string; caption?: string }
    | {
        ownership: 'other-session' | 'other-device' | 'transferring' | 'unknown';
        sessionId?: never;
        caption?: never;
      }
  );
export interface RealtimeBrowserState extends BrowserState {
  acquisitionToken?: string;
  retirementGeneration?: number;
  hardwareReleased?: boolean;
  peerClosed?: boolean;
  teardownError?: string;
}

/** Host-only subscription credentials. Never serialize these to media clients or diagnostics. */
export interface RealtimeCredentials {
  accessToken: string;
  accountId: string;
}

export interface RealtimeAuth {
  credentials(signal: AbortSignal): Promise<RealtimeCredentials>;
  refresh(signal: AbortSignal): Promise<RealtimeCredentials>;
}

export interface RealtimeCallRequest {
  sdp: string;
  instructions: string;
}

export interface RealtimeCall {
  sdp: string;
  callId: string;
}

export interface RealtimeProtocolAdapter {
  receive(raw: string): RealtimeEvent[];
  send(messages: string[]): void;
  interrupt(itemId?: string, audioEndMs?: number): void;
  image(jpeg: Uint8Array): void;
  seal(): void;
  close(): void;
}

/** Stable host capability for one verified local physical call. Abort on loss of trust or consent. */
export interface RealtimeLoopback {
  readonly signal: AbortSignal;
  send(messages: string[]): void;
}

export interface ApprovalReadbackIdentity {
  activationId: string;
  readbackCorrelationId: string;
  approvalId: string;
  revision: number;
}

export interface ApprovalReadback extends ApprovalReadbackIdentity {
  kind: 'approval_readback';
  text: string;
}

export interface ApprovalReadbackReceipt extends ApprovalReadbackIdentity {
  type: 'approval_readback.completed';
  readbackCompletedAt: number;
}

export type ScreenAction =
  | { kind: 'press' | 'focus' | 'expand' | 'collapse' | 'scroll_to' }
  | { kind: 'type'; text: string }
  | { kind: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount: 'line' | 'page' };

export type ScreenStep =
  | { kind: 'highlight'; ref: string }
  | { kind: 'act'; ref: string; action: ScreenAction }
  | { kind: 'ask'; question: string }
  | { kind: 'hand_back' };

/** Host-only proposals. Never accept a grant, screen or finished speech from a relay. */
export type ScreenPlanner = (input: {
  grant: Pick<LiveDesktopGrantContext, 'provider' | 'billingSource' | 'model' | 'capabilities' | 'signal'>;
  words: string;
  screen: LiveScreen;
  signal: AbortSignal;
}) => Promise<readonly ScreenStep[]>;

/** Only the broker supplies the synchronous proof check for a provider dispatch. */
export type ProviderScreenPlanner = (
  input: Parameters<ScreenPlanner>[0] & { current: () => boolean },
) => ReturnType<ScreenPlanner>;

export interface RealtimeProvider {
  readonly planScreen?: ProviderScreenPlanner;
  readonly terminationMode?: 'server_hangup' | 'client_peer_close';
  /** Explicit host qualification only. A generic completed turn cannot establish utterance identity. */
  readonly exactReadbackCorrelation?: boolean;
  localLoopback?(
    binding: Readonly<{
      sessionId: string;
      activationId: string;
      mediaLeaseId: string;
      connectionId: string;
      hubConnectionId?: string;
      callGenerationId: string;
    }>,
  ): RealtimeLoopback | undefined;
  readonly desktop?: { provider: string; model: string; billingSource: string };
  readonly protocol?: 'openai-realtime' | 'quicksilver';
  readonly controlTransport?: 'host-sideband' | 'client-relay';
  select?(): Promise<RealtimeProvider>;
  describeFrame?(jpeg: Uint8Array, signal: AbortSignal, current: () => boolean): Promise<string>;
  sideband?(callId: string, onEvent: (event: RealtimeEvent) => void, signal: AbortSignal): RealtimeProtocolAdapter;
  terminateCall?(callId: string, reason: string, signal?: AbortSignal): Promise<void>;
  createCall(request: RealtimeCallRequest, signal: AbortSignal): Promise<RealtimeCall>;
}

/** The provider had no room for one more message. The call goes on, and only that message is lost. */
export const REALTIME_REFUSED = 'too_many_pending_appends';

export type RealtimeEvent = { origin?: 'host-sideband' | 'client-relay' } & (
  | { type: 'live-proposal'; requestId: string; grantId: string; epoch: number; action: unknown }
  | ApprovalReadbackReceipt
  | { type: 'ready' }
  | {
      type: 'transcript';
      role: 'user' | 'assistant';
      text: string;
      complete: boolean;
      turnId?: string;
      itemId?: string;
    }
  | { type: 'request'; requestId: string; text: string; turnId?: string }
  | { type: 'error'; code: string }
);

/** `too_long`: the person said more than one request may carry; the voice model asks them to split it. */
export type RealtimeDeliveryOutcome = 'submitted' | 'buffered' | 'busy' | 'uncertain' | 'rejected' | 'too_long';

export type RealtimeDeliveryReason =
  | 'awaiting_transcript'
  | 'pending'
  | 'dispatching'
  | 'duplicate'
  | 'blocked'
  | 'overflow'
  | 'stale_route'
  | 'timeout'
  | 'cancelled'
  | 'budget'
  | 'mismatch'
  | 'unowned'
  | 'invalid';

export interface RealtimeDeliveryDecision {
  outcome: RealtimeDeliveryOutcome;
  reason?: RealtimeDeliveryReason;
  retryable: boolean;
}

export type RealtimeDeliveryRetireReason =
  | 'broadcast'
  | 'repeated'
  | 'timeout'
  | 'cancelled'
  | 'overflow'
  | 'stale_route';

/** One finished line of the live call, kept so the agent sees the conversation behind a request. */
export interface VoiceLine {
  speaker: 'person' | 'voice';
  text: string;
}

export interface RealtimeActionRequest {
  activationId: string;
  requestId: string;
  text: string;
}

// Pin the wire bounds in the signed native bundle without requiring a new host SDK export.
// browserRealtimeSession.test.ts keeps both fields aligned with the shared session.
const REALTIME_WIRE_MAX_BYTES = 65_536;

export const REALTIME_LIMITS = {
  sdpBytes: REALTIME_WIRE_MAX_BYTES,
  eventBytes: REALTIME_WIRE_MAX_BYTES,
  instructionsCharacters: 16_384,
  textCharacters: 8_192,
  identifierCharacters: 256,
  pendingRequests: 1,
  retainedRequests: 128,
} as const;

export const REALTIME_ROUTES = {
  hostStart: '/host/realtime/start',
  hostStop: '/host/realtime/stop',
  hostPoll: '/host/realtime/poll',
  hostSend: '/host/realtime/send',
  hostControl: '/host/realtime/control',
  clientNegotiate: '/client/realtime/negotiate',
  clientEvent: '/client/realtime/event',
  clientState: '/client/realtime/state',
} as const;

export type RealtimeControl = 'mute' | 'unmute' | 'interrupt' | 'silenceOutput' | 'unsilenceOutput';

export interface RealtimeBinding {
  /** Memory-only acquisition proof. Never include in diagnostics or host snapshots. */
  acquisitionToken?: string;
  retirementGeneration?: number;
  callGenerationId?: string;
  protocol?: 'quicksilver' | 'openai-realtime';
  controlTransport?: 'client-relay' | 'host-sideband';
}
export type RealtimeMediaCommand = RealtimeBinding &
  (
    | {
        sequence: number;
        type: 'realtime-start';
        activationId: string;
        muted?: boolean;
        outputSuppressed?: boolean;
        exactReadbackCorrelation?: boolean;
      }
    /** `moving` says a replacement call follows on this lease, so the page must keep its client. */
    | { sequence: number; type: 'realtime-stop'; activationId: string; moving?: true; muted?: boolean }
    | { sequence: number; type: 'realtime-control'; activationId: string; action: RealtimeControl }
    | { sequence: number; type: 'realtime-send'; activationId: string; messages: string[] }
    | { sequence: number; type: 'approval-changed'; activationId: string }
    /** Asks the Live browser to show a session. Nothing sends it since Live binds to one session. */
    | { sequence: number; type: 'open-session'; activationId: string; sessionId: string }
  );

export interface RealtimeHostSnapshot extends Omit<RealtimeBinding, 'acquisitionToken'> {
  activationId: string;
  state: 'connecting' | 'active' | 'closed' | 'failed';
  cursor: number;
  events: { sequence: number; event: RealtimeEvent }[];
  browser?: Omit<RealtimeBrowserState, 'acquisitionToken'>;
}

/** All methods use the existing authenticated media transport and current connection lease. */
export interface RealtimeMediaTransport {
  realtimeNegotiate(
    clientId: string,
    connectionId: string,
    activationId: string,
    sdp: string,
    signal: AbortSignal,
    binding?: RealtimeBinding,
  ): Promise<string>;
  realtimeEvent(
    clientId: string,
    connectionId: string,
    activationId: string,
    event: string,
    binding?: RealtimeBinding,
  ): Promise<void>;
  realtimeState(
    clientId: string,
    connectionId: string,
    activationId: string,
    state: RealtimeBrowserState,
    binding?: RealtimeBinding,
  ): Promise<void>;
}
