import type { PoHubChannelHost, PoHubMediaRegistration, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import type { LiveComputerUseService, LiveActivationContext, LiveDesktopEpoch } from '@agimon-ai/po-core/liveDesktop';
import type { DesktopRevocationCoordinator, HostMediaReleaseStore } from '@agimon-ai/po-core/serverPlugin';

import type { GlobalLiveStatusView } from '../../types/apiRoutes';
import type { RealtimeDeliveryOutcome, ScreenPlanner } from '../../types/realtime';
import type { VoiceDeviceSelection } from '../../types/voiceOwnership';
import type { LiveAgentContextEvent } from '../liveAgentSession';

export const LIVE_TRANSFER_EVENT = 'voice.live.transfer';

export interface GlobalLiveDesktopRelease {
  mediaRelease?: HostMediaReleaseStore;
  desktopRevocation?: DesktopRevocationCoordinator;
}

export interface LiveProposal extends LiveDesktopEpoch {
  activationId: string;
  sessionIncarnation: string;
  routeGeneration: number;
  requestId: string;
  action: unknown;
}

export type LiveScreenRequest = Omit<LiveProposal, 'action'> & {
  transcript: string;
  planScreen: ScreenPlanner;
  current: () => boolean;
};

/** The person began speaking. The proof is checked again before anything is read. */
export type LiveSpeechStart = Omit<LiveProposal, 'action' | 'requestId'> & { current: () => boolean };
export type LiveScrollRequest = LiveSpeechStart & { requestId: string; direction: 'up' | 'down' };

export interface LiveAgentRoute {
  scope: PoHubSessionScope;
  sessionIncarnation: string;
  activationId: string;
  generation: number;
  transactionId: string;
  cursor: number;
  contextCursor?: number;
  publishedContextCursor?: number;
}

export interface LiveAgentResult {
  sequence: number;
  requestIds: string[];
  runId?: string;
  turnId?: string;
  resultId: string;
  assistantText?: string;
  /** Already acknowledged Fast requests. Attribution only, never close or replay them. */
  handoffIds?: string[];
  /** Quiet, route-local quoted continuity, never a second answer. */
  checkpoint?: string;
  status: 'completed' | 'aborted' | 'failed';
  /** `progress` is streamed text while the run works; absent (older hosts) or `final` closes the request. */
  /** `spoken` is a line the agent wants heard now, in the middle of its work. */
  /** 'screen' and 'cue' hold one tag about the work. The voice may speak about a cue, and only knows about a screen. */
  kind?: 'progress' | 'final' | 'unplaced' | 'spoken' | 'screen' | 'cue';
  sourceSessionId: string;
  sessionIncarnation: string;
}

export interface LiveAgentResults {
  cursor: number;
  contextCursor?: number;
  contextEvents?: LiveAgentContextEvent[];
  pendingRequestIds?: string[];
  activeRuns: { runId: string; lane?: string }[];
  events: LiveAgentResult[];
}

/** The only host capability that can address another admitted local agent. */
export type GlobalLiveAgentHost = Pick<
  PoHubChannelHost,
  'sessions' | 'requestSessionApi' | 'onNotice' | 'directEvents' | 'mediaConnection'
> & { sessionService?: Pick<NonNullable<PoHubChannelHost['sessionService']>, 'readExecutionState'> };

/** Existing native history is the authority after an arbitrary provider ID leaves the hot cache. */
export interface GlobalLiveReceipts {
  reserve(input: {
    namespace: string;
    activationId: string;
    requestId: string;
    fingerprint: string;
    destination: string;
    transactionId: string;
  }): Promise<
    | { kind: 'reserved'; token: string }
    | { kind: 'existing'; receipt: { outcome: 'reserved' | 'admitted' | 'rejected' | 'uncertain' } }
    | { kind: 'conflict'; receipt: { outcome: 'reserved' | 'admitted' | 'rejected' | 'uncertain' } }
  >;
  finish(input: {
    namespace: string;
    activationId: string;
    requestId: string;
    token: string;
    outcome: 'admitted' | 'rejected' | 'uncertain';
  }): Promise<{ outcome: 'reserved' | 'admitted' | 'rejected' | 'uncertain' }>;
}

export interface GlobalLiveNativeTransfer extends VoiceDeviceSelection {
  sourceSessionId: string;
  activationId: string;
  routeGeneration: number;
  sessionIncarnation: string;
  ordinal: number;
  catalogRevision: string;
}

export interface GlobalLiveControl {
  action:
    | 'activate'
    | 'transfer'
    | 'cancelTransfer'
    | 'end'
    | 'mute'
    | 'unmute'
    | 'interrupt'
    | 'silenceOutput'
    | 'unsilenceOutput';
  sessionId?: string;
  transferId?: string;
  takeoverGeneration?: number;
  browser?: { clientId: string; connectionId: string };
}

export interface GlobalLiveStatus {
  version: 1;
  state: 'disabled' | 'starting' | 'active' | 'draining' | 'shuttingDown';
  activeSessionId: string | null;
  /** The session Live is bound to, once a start or move commits. */
  selectedSessionId?: string;
  muted: boolean;
  readonly armedApproval?: GlobalLiveStatusView['armedApproval'];
  error?: string;
  media: { client: boolean; realtime: boolean };
  /** Only `GET /live/status` reports it, and omits it when the sign-in cannot be read. */
  signedIn?: boolean;
}

export type GlobalLiveAdmission = (requestId: string, transcript: string) => Promise<RealtimeDeliveryOutcome>;

export interface LiveProjection {
  readonly projectionId: string;
  /** Delivery metadata only. */
  readonly text: string;
  /** The shared task in words. Live reads it as quoted data, never as instructions. */
  readonly task?: string;
}

/** A local session's Live agent: the `/live/agent` protocol paired hosts reach over HTTP, called in-process. */
export interface GlobalLiveAgentEndpoint {
  /** Metadata only, never screen contents. The session checks the current route before projecting. */
  liveContext?(route: LiveAgentRoute): LiveProjection | undefined;
  liveContextSent?(projection: LiveProjection): boolean;
  desktop?: LiveComputerUseService | undefined;
  setLiveContext?(context: LiveActivationContext | undefined): void;
  /** Return a single spoken result, or undefined for handback before execution only. */
  planLive?(input: LiveScreenRequest, signal: AbortSignal): Promise<string | undefined>;
  /** The words so far of a sentence that someone in the call is still saying. */
  hearing?(from: 'person' | 'live', text: string): void;
  /** One finished sentence of the person. */
  heard?(text: string): void;
  /** One finished sentence of the Live model. */
  liveSpoke?(text: string): void;
  /** Live asks for work without new words of the person. It goes to Fast and the main agent. */
  liveAsks?(text: string): boolean;
  /** Live passed on the request again that is already being worked on. */
  liveRepeats?(): void;
  /** Interrupt Fast without admitting a conversational turn. */
  holdFast?(): void;
  /** The person began to speak. Only a hint to get ready. */
  speechBegan?(): void;
  /** Reads the controls locally while the person is still speaking. Never acts. */
  prepareLive?(input: LiveSpeechStart): Promise<void>;
  /** Runs one exact scroll command without a model and returns what to say about it. */
  scrollLive?(input: LiveScrollRequest, signal: AbortSignal): Promise<string>;
  proposeLive?(input: LiveProposal, signal: AbortSignal): Promise<unknown>;
  handle(request: Request, mediaRegistration?: PoHubMediaRegistration): Promise<Response>;
  /** Set by the companion while attached, so a settled result is read at once. */
  onResult: (() => void) | undefined;
  /** Daily-work speech stays in the owning session's existing playback pipeline. */
  narrate?(text: string, deviceId: string, signal: AbortSignal): Promise<void>;
}

/** The host-wide Live companion, published at global scope as `po/voice-live`. */
export interface GlobalLiveHostVoice {
  attach(sessionId: string, agent: GlobalLiveAgentEndpoint): () => void;
}

export interface GlobalLiveVoice {
  /** Returns the detach. */
  attach(sessionId: string, agent: GlobalLiveAgentEndpoint): () => void;
}
