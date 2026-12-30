import { defineHostStore, defineSessionStore, type HostStore, type SessionStore } from '@agimon-ai/po-core/web';
import { clientMetadata } from '@agimon-ai/po-web-security/browser';

import type { VoiceMediaClient, VoiceMediaNegotiation } from '../../../../../dataTypes/voiceMediaClient';
import type { VoiceV2Input, VoiceV2Result, VoiceLegacyInput } from '../../../../../types/apiRoutes';
import { VOICE_MEDIA_WAKE_TYPE, type VoiceMediaWake } from '../../../../../types/clientMedia';
import {
  parseVoiceMediaWakePayload,
  voiceMediaDeviceMatchesClient,
  waitForMediaWake,
} from '../../../../../types/voiceMediaWake';

export { parseVoiceMediaWakePayload } from '../../../../../types/voiceMediaWake';

import type { RealtimeBrowserState } from '../../../../../types/realtime';
import {
  VOICE_OWNERSHIP_FRAME_TYPE,
  parseBrowserVoiceOwnershipPayload,
  type BrowserVoiceOwnershipPayload,
  type VoiceOwnershipDevice,
} from '../../../../../types/voiceOwnership';
import { createArmedApproval } from './armedApproval';
import { boundLiveCaption, type VoiceLiveCaptionState } from './voiceLiveCaption';

export interface VoiceMediaBrowserState {
  /** Null identifies the host-global live companion, not an absent browser lease. */
  sessionId: string | null;
  phase: 'connecting' | 'connected' | 'conflict';
  ownership?: { kind: 'conflict' | 'stale' | 'standby' | 'deviceLive'; ownerName?: string; deviceName?: string };
  ownershipConflict?: import('../../../../../types/clientMedia').VoiceOwnershipConflict;
  actions?: { takeOver: () => void; retry: () => void };
  realtime?: RealtimeBrowserState;
  realtimeOutputInterrupted?: boolean;
}

/** A mode switch the rail asked for and is still waiting on, so the group stays while voice is briefly off. */
export interface VoiceSwitchPending {
  sessionId: string;
  mode: 'legacy' | 'live';
  requestId?: string;
  id?: string;
}

/** The Voice switch asked for Live here. The Voice group starts it, so sign-in and errors show in one place. */
export interface VoiceLiveStart {
  sessionId: string;
  at: number;
  /** The Voice group took it. The request stays until Live opens or the person cancels, so a failure stays visible. */
  claimed?: boolean;
}

interface VoiceMediaPageState {
  approval: ReturnType<typeof createArmedApproval>;
  wakes: SessionStore<VoiceMediaWake | undefined>;
  replySession: HostStore<string | null>;
  activeSession: HostStore<string | null>;
  selection: HostStore<VoiceOwnershipDevice | undefined>;
  ownershipFrame: HostStore<BrowserVoiceOwnershipPayload | undefined>;
  handoff: HostStore<BrowserVoiceOwnershipPayload['handoff']>;
  browserState: HostStore<VoiceMediaBrowserState | undefined>;
  liveCaption: HostStore<VoiceLiveCaptionState | undefined>;
  realtimeControls: HostStore<VoiceRealtimeBrowserControls | undefined>;
  switchPending: HostStore<VoiceSwitchPending | undefined>;
  liveStart: HostStore<VoiceLiveStart | undefined>;
  session: HostStore<VoiceWebState | undefined>;
  global: HostStore<VoiceWebState | undefined>;
  runtime: HostStore<unknown>;
}

function createVoiceMediaPageState(): VoiceMediaPageState {
  return {
    approval: createArmedApproval(defineHostStore),
    wakes: defineSessionStore<VoiceMediaWake | undefined>(undefined),
    replySession: defineHostStore<string | null>(null),
    activeSession: defineHostStore<string | null>(null),
    selection: defineHostStore<VoiceOwnershipDevice | undefined>(undefined),
    ownershipFrame: defineHostStore<BrowserVoiceOwnershipPayload | undefined>(undefined),
    handoff: defineHostStore<BrowserVoiceOwnershipPayload['handoff']>(undefined),
    browserState: defineHostStore<VoiceMediaBrowserState | undefined>(undefined),
    liveCaption: defineHostStore<VoiceLiveCaptionState | undefined>(undefined),
    realtimeControls: defineHostStore<VoiceRealtimeBrowserControls | undefined>(undefined),
    switchPending: defineHostStore<VoiceSwitchPending | undefined>(undefined),
    liveStart: defineHostStore<VoiceLiveStart | undefined>(undefined),
    session: defineHostStore<VoiceWebState | undefined>(undefined),
    global: defineHostStore<VoiceWebState | undefined>(undefined),
    runtime: defineHostStore<unknown>(undefined),
  };
}

// Independently bundled contributions share one set of stores per browser page.
declare global {
  var __poVoiceMediaPageStateV9: VoiceMediaPageState | undefined;
}

const pageState = (globalThis.__poVoiceMediaPageStateV9 ??= createVoiceMediaPageState());
export const voiceArmedApproval = pageState.approval;
export const voiceMediaWakes = pageState.wakes;
export const replySession = pageState.replySession;
export const activeVoiceSession = pageState.activeSession;
export const voiceDeviceSelection = pageState.selection;
export const voiceOwnershipFrame = pageState.ownershipFrame;
export const voiceMediaHandoff = pageState.handoff;
export const voiceMediaBrowserState = pageState.browserState;
export const voiceLiveCaption = pageState.liveCaption;
export const voiceMediaPageRuntime = pageState.runtime;
export const voiceSwitchPending = pageState.switchPending;
export const voiceLiveStart = pageState.liveStart;

export {
  LIVE_CAPTION_MAX_CHARACTERS,
  applyRealtimeCaptionEvent,
  applyRealtimeDelegationMessage,
  boundLiveCaption,
  selectVoiceLiveCaption,
  type LiveDelegationPhase,
  type VoiceLiveCaptionState,
} from './voiceLiveCaption';

export function clearVoiceLiveCaption(): void {
  voiceLiveCaption.reset();
}

export function setVoiceLiveCaption(next: VoiceLiveCaptionState | undefined): void {
  if (next === undefined) {
    voiceLiveCaption.reset();
    return;
  }
  const caption = boundLiveCaption(next.caption);
  voiceLiveCaption.update(() => ({
    ownerSessionId: next.ownerSessionId,
    ...(caption === undefined ? {} : { caption }),
    ...(next.speaker === undefined ? {} : { speaker: next.speaker }),
    delegation: next.delegation,
  }));
}

export interface VoiceRealtimeBrowserControls {
  /** Null identifies the host-global live companion. */
  sessionId: string | null;
  mute(muted: boolean): void;
  interrupt(): void;
  end(): void;
}
export const voiceRealtimeBrowserControls = pageState.realtimeControls;

/**
 * The Voice group shows while voice runs anywhere: global Live, daily work in
 * any session (so another session can offer the move), or a switch this
 * session is waiting on.
 */
export const voiceGlobalActivitySource = {
  subscribe(listener: () => void): () => void {
    const subscriptions = [voiceMediaBrowserState, activeVoiceSession, voiceSwitchPending, voiceLiveStart].map(
      (source) => source.store.subscribe(listener),
    );
    return () => {
      for (const subscription of subscriptions) subscription.unsubscribe();
    };
  },
  isActive(sessionId: string | null): boolean {
    const state = voiceMediaBrowserState.store.state;
    const liveOpen =
      state?.sessionId === null && state.realtime !== undefined && state.realtime.connection !== 'closed';
    const pending = sessionId !== null && voiceSwitchPending.store.state?.sessionId === sessionId;
    const starting = sessionId !== null && voiceLiveStart.store.state?.sessionId === sessionId;
    return liveOpen || activeVoiceSession.store.state !== null || pending || starting;
  },
};

export const voiceMediaWakeChannel = {
  channel: VOICE_MEDIA_WAKE_TYPE,
  parse: parseVoiceMediaWakePayload,
  apply(sessionId: string, payload: VoiceMediaWake) {
    if (!voiceMediaDeviceMatchesClient(payload.deviceId, clientMetadata())) return;
    voiceMediaWakes.update(sessionId, (current) =>
      current?.eventEpoch === payload.eventEpoch && payload.sequence <= current.sequence ? current : payload,
    );
  },
  drop(sessionId: string) {
    voiceMediaWakes.drop(sessionId);
  },
};

export const voiceOwnershipChannel = {
  channel: VOICE_OWNERSHIP_FRAME_TYPE,
  parse(input: unknown): BrowserVoiceOwnershipPayload | null {
    return parseBrowserVoiceOwnershipPayload(input) ?? null;
  },
  apply(_sessionId: string, payload: BrowserVoiceOwnershipPayload) {
    if (!voiceMediaDeviceMatchesClient(payload.deviceId, clientMetadata())) return;
    voiceOwnershipFrame.update(() => payload);
    voiceMediaHandoff.update(() => payload.handoff);
    activeVoiceSession.update((current) => (current === payload.activeSessionId ? current : payload.activeSessionId));
  },
  drop(sessionId: string) {
    if (voiceMediaHandoff.store.state !== undefined) return;
    voiceOwnershipFrame.update((current) => (current?.activeSessionId === sessionId ? undefined : current));
    activeVoiceSession.update((current) => (current === sessionId ? null : current));
  },
};

export function waitForVoiceMediaWake(
  sessionId: string,
  eventEpoch: string,
  after: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<VoiceMediaWake | undefined> {
  return waitForMediaWake(voiceMediaWakes, sessionId, eventEpoch, after, timeoutMs, signal);
}

export const voiceWebSession = pageState.session;
export const voiceWebGlobal = pageState.global;

type V2Result = VoiceV2Result;
export type VoiceWebControlResult = Partial<V2Result>;
// TypeBox infers never for the legacy schema's mapped action literals.
type LegacyInput = Omit<VoiceLegacyInput, 'action'> & {
  action:
    | 'status'
    | 'manual'
    | 'activate'
    | 'deactivate'
    | 'switch'
    | 'mute'
    | 'unmute'
    | 'interrupt'
    | 'transfer'
    | 'cancelTransfer'
    | 'moveNow';
};
export type VoiceWebControlInput = LegacyInput | VoiceV2Input;
export type VoiceWebControlSender = (input: VoiceWebControlInput, version: 1 | 2) => Promise<VoiceWebControlResult>;
interface VoiceWebState extends VoiceMediaNegotiation {
  sessionId: string | null;
  actions: ReturnType<typeof bindVoiceMediaWeb>;
  autoplayBlocked: boolean;
  relayBinding?: { connectionId: string; expiresAt: number };
  requestId?: string;
  switchOutcome?: V2Result['switchOutcome'];
}

/** Each connection owns its callbacks. Only a pending intent survives registration rotation. */
export function bindVoiceMediaWeb(
  sessionId: string | null,
  client: Pick<VoiceMediaClient, 'negotiation' | 'recoverRelease'>,
  send?: VoiceWebControlSender,
) {
  const store = sessionId === null ? voiceWebGlobal : voiceWebSession;
  let resume: (() => Promise<void>) | undefined;
  let revision = 0;
  function current(): VoiceWebState {
    const state = store.store.state;
    if (state?.actions !== actions) throw new Error('Voice registration expired.');
    return state;
  }
  function update(patch: Partial<VoiceWebState>) {
    store.update((state) => (state?.actions === actions ? { ...state, ...patch } : state));
  }
  async function control(input: VoiceWebControlInput): Promise<VoiceWebControlResult> {
    const state = current();
    if (!send) throw new Error('Voice control unavailable.');
    const caps = state.capabilities;
    const v2 = caps?.controlV2 === true;
    const correlated = v2 && caps.switchRequestCorrelation;
    const switching = ['activate', 'deactivate', 'switch'].includes(input.action);
    const polling = input.action === 'outcome';
    if (
      (['silenceOutput', 'unsilenceOutput'].includes(input.action) && !(v2 && caps.outputSuppressionControl)) ||
      (input.action === 'recoverRelease' && !(v2 && caps.releaseRecovery)) ||
      ((polling || 'requestId' in input) && !correlated)
    )
      throw new Error('Voice control not negotiated.');
    const requestId =
      'requestId' in input ? input.requestId : switching && correlated ? crypto.randomUUID() : undefined;
    if (polling && (!requestId || requestId !== state.requestId)) throw new Error('Unknown Voice switch.');
    if (switching && requestId) {
      update({ requestId, switchOutcome: undefined });
      if (sessionId !== null)
        voiceSwitchPending.update(() => ({ sessionId, requestId, mode: ('mode' in input && input.mode) || 'legacy' }));
    }
    const sent = ++revision;
    const result = await send(requestId ? ({ ...input, requestId } as VoiceWebControlInput) : input, v2 ? 2 : 1);
    const latest = current();
    if (!v2) return result;
    if (requestId) {
      const outcome = result.switchOutcome;
      const marker = voiceSwitchPending.store.state;
      const id =
        latest.switchOutcome?.id ??
        (marker?.sessionId === sessionId && marker.requestId === requestId ? marker.id : undefined);
      if (latest.requestId !== requestId || result.requestId !== requestId || !outcome || (id && outcome.id !== id))
        throw new Error('Mismatched Voice switch outcome.');
      if (latest.switchOutcome?.terminalPhase) return result;
      update({ switchOutcome: outcome });
      voiceSwitchPending.update((pending) =>
        pending?.requestId !== requestId || pending.sessionId !== sessionId
          ? pending
          : outcome.terminalPhase
            ? undefined
            : { ...pending, id: outcome.id },
      );
    }
    if (sent === revision)
      update({
        outputSuppressed: result.outputSuppressed ?? latest.outputSuppressed,
        obligations: result.obligations ?? latest.obligations,
      });
    return result;
  }
  const actions = {
    control,
    refreshOutcome(): Promise<VoiceWebControlResult> {
      const { requestId } = current();
      if (!requestId) return Promise.reject(new Error('No Voice switch.'));
      return control({ action: 'outcome', requestId });
    },
    recoverRelease(generation: number): Promise<boolean> {
      current();
      return client.recoverRelease(generation);
    },
    relay(binding: { id: string; connectionId: string; expiresAt: number } | undefined) {
      update({ relayBinding: binding && { connectionId: binding.connectionId, expiresAt: binding.expiresAt } });
    },
    outputSuppressed(value: boolean) {
      ++revision;
      update({ outputSuppressed: value });
    },
    autoplayBlocked(retry?: () => Promise<void>) {
      resume = retry;
      update({ autoplayBlocked: retry !== undefined });
    },
    async resumeAudio(): Promise<void> {
      const retry = resume;
      if (!retry || current().outputSuppressed) return;
      await retry();
      if (resume !== retry) return;
      resume = undefined;
      update({ autoplayBlocked: false });
    },
    dispose() {
      resume = undefined;
      store.update((state) => (state?.actions === actions ? undefined : state));
    },
  };
  const pending = voiceSwitchPending.store.state;
  store.update(() => ({
    capabilities: client.negotiation?.capabilities,
    terminalDeviceRelease: client.negotiation?.terminalDeviceRelease,
    outputSuppressed: client.negotiation?.outputSuppressed,
    obligations: client.negotiation?.obligations,
    registrationGeneration: client.negotiation?.registrationGeneration,
    sessionId,
    actions,
    autoplayBlocked: false,
    requestId: pending?.sessionId === sessionId ? pending.requestId : undefined,
  }));
  return actions;
}
