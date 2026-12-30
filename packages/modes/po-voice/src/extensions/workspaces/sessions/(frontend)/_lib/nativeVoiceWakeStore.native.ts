import { clientMetadata, defineHostStore, defineSessionStore } from '@agimon-ai/po-core/native';
import type { Static } from 'typebox';

import type { VoiceMediaNegotiation } from '../../../../../dataTypes/voiceMediaClient';
import type { voiceControlV2Method } from '../../../../../schemas/voiceControl';
import { VOICE_MEDIA_WAKE_TYPE, type VoiceMediaWake } from '../../../../../types/clientMedia';
import {
  parseVoiceMediaWakePayload,
  voiceMediaDeviceMatchesClient,
  waitForMediaWake,
} from '../../../../../types/voiceMediaWake';
import {
  VOICE_OWNERSHIP_FRAME_TYPE,
  parseBrowserVoiceOwnershipPayload,
  type BrowserVoiceOwnershipPayload,
  type VoiceOwnershipDevice,
} from '../../../../../types/voiceOwnership';
import { createArmedApproval } from './armedApproval';
import { boundLiveCaption, type VoiceLiveCaptionState } from './voiceLiveCaption';

export const nativeArmedApproval = createArmedApproval(defineHostStore);
const wakes = defineSessionStore<VoiceMediaWake | undefined>(undefined);
export const nativeDeviceSelection = defineHostStore<VoiceOwnershipDevice | undefined>(undefined);
export const nativeVoiceOwnership = defineHostStore<BrowserVoiceOwnershipPayload | undefined>(undefined);
/** Ephemeral, owner-scoped Live caption and delegation projection for native. Never persist. */
export const nativeVoiceLiveCaption = defineHostStore<VoiceLiveCaptionState | undefined>(undefined);

export function clearNativeVoiceLiveCaption(): void {
  nativeVoiceLiveCaption.reset();
}

export function setNativeVoiceLiveCaption(next: VoiceLiveCaptionState | undefined): void {
  if (next === undefined) {
    nativeVoiceLiveCaption.reset();
    return;
  }
  const caption = boundLiveCaption(next.caption);
  nativeVoiceLiveCaption.update(() => ({
    ownerSessionId: next.ownerSessionId,
    ...(caption === undefined ? {} : { caption }),
    ...(next.speaker === undefined ? {} : { speaker: next.speaker }),
    delegation: next.delegation,
  }));
}
export const nativeVoiceMediaWakeChannel = {
  channel: VOICE_MEDIA_WAKE_TYPE,
  parse: parseVoiceMediaWakePayload,
  apply(sessionId: string, payload: VoiceMediaWake) {
    wakes.update(sessionId, (current) =>
      current?.eventEpoch === payload.eventEpoch && payload.sequence <= current.sequence ? current : payload,
    );
  },
  drop(sessionId: string) {
    wakes.drop(sessionId);
    bindings.delete(sessionId);
    nativeVoiceControlState.drop(sessionId);
  },
};
// Do not replay snapshots when a lease starts or a session remounts.
let followLive: ((source: string, target: string, device: string) => void) | undefined;
const committed = new Set<string>();
export function followNativeLiveRoute(adopt: NonNullable<typeof followLive>): () => void {
  followLive = adopt;
  return () => {
    if (followLive === adopt) followLive = undefined;
  };
}
export const nativeVoiceOwnershipChannel = {
  channel: VOICE_OWNERSHIP_FRAME_TYPE,
  parse: (input: unknown) => parseBrowserVoiceOwnershipPayload(input) ?? null,
  apply(_sessionId: string, payload: BrowserVoiceOwnershipPayload) {
    if (!voiceMediaDeviceMatchesClient(payload.deviceId, clientMetadata())) return;
    applyDaily(payload);
    const route = payload.transfer;
    if (
      route?.mode === 'live' &&
      route.phase === 'committed' &&
      route.terminalOutcome === 'committed' &&
      route.targetSessionId &&
      route.targetSessionId === payload.activeSessionId &&
      route.targetDeviceId === payload.deviceId &&
      !committed.has(route.transferId)
    ) {
      committed.add(route.transferId);
      if (committed.size > 64) committed.delete(committed.values().next().value!);
      followLive?.(route.sourceSessionId, route.targetSessionId, payload.deviceId);
    }
    nativeVoiceOwnership.update(() => payload);
  },
  drop(sessionId: string) {
    const handoff = nativeVoiceOwnership.store.state?.handoff;
    if (handoff?.sourceSessionId === sessionId || handoff?.targetSessionId === sessionId) {
      cancelDaily();
      nativeVoiceOwnership.update(() => undefined);
      return;
    }
    nativeVoiceOwnership.update((current) =>
      current?.activeSessionId === sessionId && !current.handoff ? undefined : current,
    );
  },
};
export function waitForNativeVoiceMediaWake(
  sessionId: string,
  eventEpoch: string,
  after: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<VoiceMediaWake | undefined> {
  return waitForMediaWake(wakes, sessionId, eventEpoch, after, timeoutMs, signal);
}

type ControlStatus = Static<typeof voiceControlV2Method.output>;
export interface NativeVoiceIntent {
  action: 'activate' | 'deactivate' | 'switch';
  mode?: 'legacy' | 'live';
  requestId: string;
  outcome?: ControlStatus['switchOutcome'];
}
interface NativeVoiceControlState extends VoiceMediaNegotiation {
  pending?: NativeVoiceIntent;
  lastSwitch?: NativeVoiceIntent;
}
export const nativeVoiceControlState = defineSessionStore<NativeVoiceControlState>({});
const bindings = new Map<string, symbol>();

// Lease proofs and paired grant keys stay in the client/transport, never in observable state.
export function bindNativeVoiceNegotiation(sessionId: string, negotiation: VoiceMediaNegotiation): () => void {
  const { registrationGeneration, terminalDeviceRelease, capabilities, obligations, outputSuppressed } = negotiation;
  const binding = Symbol();
  bindings.set(sessionId, binding);
  nativeVoiceControlState.update(sessionId, ({ pending, lastSwitch }) => ({
    registrationGeneration,
    terminalDeviceRelease,
    capabilities,
    obligations,
    outputSuppressed,
    pending,
    lastSwitch,
  }));
  return () => {
    if (bindings.get(sessionId) !== binding) return;
    bindings.delete(sessionId);
    nativeVoiceControlState.update(sessionId, ({ pending, lastSwitch }) => ({ pending, lastSwitch }));
  };
}

export function beginNativeVoiceIntent(sessionId: string, intent: Omit<NativeVoiceIntent, 'outcome'>): boolean {
  const { capabilities, pending, lastSwitch } = nativeVoiceControlState.select(
    nativeVoiceControlState.store.state,
    sessionId,
  );
  if (
    !capabilities?.controlV2 ||
    !capabilities.switchRequestCorrelation ||
    !intent.requestId ||
    pending?.requestId === intent.requestId ||
    lastSwitch?.requestId === intent.requestId
  )
    return false;
  nativeVoiceControlState.update(sessionId, (state) => ({ ...state, pending: intent }));
  return true;
}

export function applyNativeVoiceStatus(
  sessionId: string,
  status: Pick<ControlStatus, 'capabilities' | 'obligations' | 'outputSuppressed' | 'requestId' | 'switchOutcome'>,
  registrationGeneration?: number,
): void {
  nativeVoiceControlState.update(sessionId, (state) => {
    if (registrationGeneration !== undefined && registrationGeneration !== state.registrationGeneration) return state;
    const { capabilities, obligations, outputSuppressed, requestId, switchOutcome } = status;
    const next = { ...state, capabilities, obligations, outputSuppressed };
    if (!requestId && !switchOutcome) return next;
    const { pending } = state;
    if (
      !capabilities?.controlV2 ||
      !capabilities.switchRequestCorrelation ||
      !pending ||
      pending.requestId !== requestId ||
      !switchOutcome ||
      (pending.outcome?.id && pending.outcome.id !== switchOutcome.id)
    )
      return state;
    const intent = { ...pending, outcome: switchOutcome };
    return switchOutcome.terminalPhase || switchOutcome.status === 'rejected' || switchOutcome.status === 'superseded'
      ? { ...next, pending: undefined, lastSwitch: intent }
      : { ...next, pending: intent };
  });
}

export interface NativeDailyHandoff {
  sourceSessionId: string;
  targetSessionId: string;
  deviceId: string;
  requestId: string;
  generation: number;
  signal: AbortSignal;
}
let followDaily: ((handoff: NativeDailyHandoff) => void) | undefined;
let generation = 0;
const seenDaily = new Set<string>();
let daily: AbortController | undefined;
function cancelDaily(): void {
  const previous = daily;
  daily = undefined;
  previous?.abort();
}
export function followNativeDailyHandoff(adopt: NonNullable<typeof followDaily>): () => void {
  cancelDaily();
  followDaily = adopt;
  return () => {
    if (followDaily !== adopt) return;
    followDaily = undefined;
    cancelDaily();
  };
}

function applyDaily({ handoff, transfer, deviceId }: BrowserVoiceOwnershipPayload): void {
  // Rebinding is published only after the source release barrier. Never open on prepare.
  if (handoff?.phase !== 'rebinding' || !handoff.targetSessionId || !followDaily) return cancelDaily();
  const { id: requestId, sourceSessionId, targetSessionId } = handoff;
  const key = JSON.stringify([requestId, targetSessionId]);
  if (
    transfer &&
    (transfer.mode !== 'dailyWork' ||
      transfer.phase !== 'rebinding' ||
      transfer.transferId !== requestId ||
      transfer.targetDeviceId !== deviceId ||
      transfer.sourceSessionId !== sourceSessionId ||
      transfer.targetSessionId !== targetSessionId ||
      transfer.deadlineMs <= Date.now())
  )
    return cancelDaily();
  if (seenDaily.delete(key)) {
    seenDaily.add(key);
    return;
  }
  cancelDaily();
  seenDaily.add(key);
  if (seenDaily.size > 64) seenDaily.delete(seenDaily.values().next().value!);
  daily = new AbortController();
  followDaily({
    sourceSessionId,
    targetSessionId,
    deviceId,
    requestId,
    generation: ++generation,
    signal: daily.signal,
  });
}
