import { clientMetadata, poClientMetadataFrom } from '@agimon-ai/po-core/native';
import {
  createApiClient,
  decodeBase64,
  encodeBase64,
  defineSessionStore,
  nativeApiTransport,
  sessionApiAddress,
  type ApiCallInit,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/native';
import { Context, Duration, Effect } from 'effect';
import type { Static } from 'typebox';

import { rethrowVoiceCause, voiceBoundaryFailure } from '../../../../../dataTypes/voiceBoundaryFailure';
import { VoiceMediaClient } from '../../../../../dataTypes/voiceMediaClient';
import type { voiceControlV2Method } from '../../../../../schemas/voiceControl';
import { routes } from '../../../../../types/apiRoutes';
import {
  VOICE_MEDIA_CONTENT_TYPE,
  VOICE_MEDIA_ROUTES,
  type VoiceMediaDevice,
  type VoiceOwnershipConflict,
} from '../../../../../types/clientMedia';
import { NativeVoiceMediaDevice, type NativeRecordingResult } from '../lifecycle/_lib/nativeMediaDevice.native';
import { NativeVoiceMediaTransport } from '../lifecycle/_lib/nativeMediaTransport.native';
import {
  applyNativeVoiceStatus,
  beginNativeVoiceIntent,
  bindNativeVoiceNegotiation,
  followNativeDailyHandoff,
  followNativeLiveRoute,
  nativeArmedApproval,
  clearNativeVoiceLiveCaption,
  nativeVoiceControlState,
  nativeVoiceLiveCaption,
  nativeVoiceOwnership,
  setNativeVoiceLiveCaption,
  type NativeDailyHandoff,
} from './nativeVoiceWakeStore.native';
import { bindVoiceDictation } from './voiceDictation.native';
import { applyRealtimeCaptionEvent, applyRealtimeDelegationMessage } from './voiceLiveCaption';
import { warnVoiceFrontend } from './voiceLogger';

export interface NativeVoiceState {
  phase: 'idle' | 'connecting' | 'connected' | 'conflict' | 'disconnected';
  pending: boolean;
  active: boolean;
  mode?: 'manual' | 'auto';
  muted?: boolean;
  /** This phone's global Live peer, tracked under its committed session. */
  live?: 'connecting' | 'connected' | 'closed' | 'failed';
  /** Full realtime media state reported by this phone's Live peer. */
  realtime?: {
    connection: 'connecting' | 'connected' | 'closed' | 'failed';
    listening: boolean;
    speaking: boolean;
    muted: boolean;
    error?: string;
  };
  error?: string;
  ownershipConflict?: VoiceOwnershipConflict;
  staleConflict?: boolean;
  recording?: NativeRecordingResult;
  liveStatus?: NativeLiveStatus;
}
export const nativeVoice = defineSessionStore<NativeVoiceState>({ phase: 'idle', pending: false, active: false });
const owners = new Map<string, VoiceMediaClient>();
type PlaybackOwner = () => Readonly<{ actorId: string }> | undefined;
const actors = new Map<string, PlaybackOwner>();

export function bindNativePlayback(
  sessionId: string,
  actor: PlaybackOwner,
  subscribe: import('@agimon-ai/po-core/native').WebPluginRuntime['onBeforeComposerSubmit'],
): () => boolean {
  actors.set(sessionId, actor);
  const current = () => (live?.sessionId === sessionId ? live.client : owners.get(sessionId));
  const unsubscribe = subscribe?.((input) => {
    const binding = actor();
    if (input.sessionId !== sessionId || !binding || input.actorId !== binding.actorId) return;
    const generation = activations.get(sessionId);
    const client = current();
    const stop = client?.capturePlayback(binding, input);
    return (
      stop &&
      (() => {
        if (
          activations.get(sessionId) === generation &&
          actors.get(sessionId) === actor &&
          binding === actor() &&
          current() === client
        )
          stop();
      })
    );
  });
  return () => {
    unsubscribe?.();
    if (actors.get(sessionId) !== actor) return false;
    actors.delete(sessionId);
    return true;
  };
}
const retries = new Map<string, (target: string, generation: number) => Promise<void>>();
const markers = new Map<string, () => void>();
type VoiceHost = Pick<WebPluginSlotProps, 'holdVoiceSession' | 'runNativeVoice' | 'nativeAudio'>;
type NativeAudio = NonNullable<WebPluginSlotProps['nativeAudio']>;
type SessionLease = {
  sessionId: string;
  audio: NativeAudio;
  host: VoiceHost;
  realtime?: WebPluginSlotProps['nativeRealtime'];
  controller: AbortController;
  unsubscribe?: () => void;
  closing?: Promise<void>;
  releaseSource?: () => void;
};
const leases = new Map<string, SessionLease>();
const disconnect = new Map<VoiceMediaClient, () => void>();
function bindConnection(sessionId: string, client: VoiceMediaClient, transport?: NativeVoiceMediaTransport) {
  disconnect.get(client)?.();
  const negotiation = client.negotiation;
  if (!negotiation) return;
  const unbind = bindNativeVoiceNegotiation(sessionId, negotiation);
  const dictation =
    transport && negotiation.registrationGeneration !== undefined
      ? bindVoiceDictation(sessionId, negotiation.registrationGeneration, (ack) => transport.dictationAck(ack))
      : undefined;
  disconnect.set(client, () => {
    disconnect.delete(client);
    unbind();
    dictation?.();
  });
}
function closeClient(client: VoiceMediaClient) {
  disconnect.get(client)?.();
  return client.stop(false);
}
function moveLease(source: string, target: string) {
  const lease = leases.get(source);
  if (!lease) return;
  leases.delete(source);
  lease.sessionId = target;
  leases.set(target, lease);
}
function releaseLease(sessionId: string) {
  const lease = leases.get(sessionId);
  leases.delete(sessionId);
  lease?.unsubscribe?.();
  lease?.releaseSource?.();
  lease?.controller.abort();
}
function releaseMarker(sessionId: string): void {
  releaseLease(sessionId);
  const release = markers.get(sessionId);
  markers.delete(sessionId);
  release?.();
}
function holdMarker(sessionId: string, host: VoiceHost): void {
  if (!markers.has(sessionId) && host.holdVoiceSession) markers.set(sessionId, host.holdVoiceSession(sessionId));
}
/** A new explicit start or committed route invalidates outstanding session work. */
const activations = new Map<string, number>();
function activate(sessionId: string): number {
  const generation = ++identity;
  activations.set(sessionId, generation);
  return generation;
}
/** The peer keeps its lease generation when its session activation changes. */
type NativeLive = {
  sessionId: string;
  client: VoiceMediaClient;
  leaseGeneration: number;
  activationGeneration: number;
  unfollow: () => void;
  stopping: boolean;
};
let live: NativeLive | undefined;

export function activeNativeLiveSession(): string | undefined {
  if (!live || live.stopping) return undefined;
  const state = nativeVoice.select(nativeVoice.store.state, live.sessionId);
  return state.active && state.live === 'connected' ? live.sessionId : undefined;
}

function currentLive(leaseGeneration: number): NativeLive | undefined {
  return live?.leaseGeneration === leaseGeneration && activations.get(live.sessionId) === live.activationGeneration
    ? live
    : undefined;
}
function adoptNativeLive(
  leaseGeneration: number,
  host: VoiceHost,
  source: string,
  target: string,
  device: string,
): void {
  const owner = currentLive(leaseGeneration);
  if (!owner || owner.stopping || owner.sessionId !== source || source === target || owners.has(target)) return;
  const origin = poClientMetadataFrom({ header: clientMetadata() });
  if (origin.status !== 'ok' || origin.metadata.deviceId !== device) return;
  const state = nativeVoice.select(nativeVoice.store.state, source);
  if (!state.active || state.live === 'closed' || state.live === 'failed') return;
  holdMarker(target, host);
  nativeArmedApproval.clear();
  moveLease(source, target);
  bindConnection(target, owner.client);
  owner.sessionId = target;
  owner.activationGeneration = activate(target);
  activations.delete(source);
  const retry = retries.get(source);
  if (retry) retries.set(target, retry);
  retries.delete(source);
  nativeVoice.update(target, (current) => ({
    ...current,
    phase: state.phase,
    active: true,
    pending: false,
    mode: 'auto',
    live: state.live,
    muted: state.muted,
    error: undefined,
    ownershipConflict: undefined,
  }));
  clearNativeVoiceLiveCaption();
  nativeVoice.update(source, ({ live: _live, realtime: _realtime, ...current }) => ({
    ...current,
    pending: false,
    active: false,
  }));
  releaseMarker(source);
}
let identity = 0;
function instanceId(): string {
  const origin = poClientMetadataFrom({ header: clientMetadata() });
  if (origin.status !== 'ok' || !origin.metadata.instanceId)
    throw new Error('Voice requires the shell client instance identity.');
  return origin.metadata.instanceId;
}
const CAPTURE_END_WAIT_MS = 10_000;
const REALTIME_UNAVAILABLE = 'Realtime media hardware is unavailable on this device.';
/** Global Live carries only the WebRTC peer, never PCM, exactly like the browser's global client. */
const LIVE_DEVICE: VoiceMediaDevice = {
  capabilities: {
    capture: false,
    playback: false,
    captureActivity: false,
    autonomousOrchestration: false,
    realtime: true,
    outputSuppression: true,
    terminalDeviceRelease: true,
  },
  async startCapture() {
    throw new Error('Global live Voice does not accept PCM capture.');
  },
  speak() {
    throw new Error('Global live Voice does not accept PCM playback.');
  },
  async close() {},
};

const api = createApiClient(routes, {
  scopes: ['session', 'host'] as const,
  basePath: 'voice',
  transport: nativeApiTransport,
  sessionAddress: sessionApiAddress,
});
/** Paired sessions never resolve to a local workspace media mount. */
function nativePeerRelay(target: string) {
  if (!target.startsWith('peer/')) return undefined;
  let lease: { connectionId: string; binding: string; expiresAt: number } | undefined;
  let promotedConnection: string | undefined;
  let attempt = 0;
  let renewal: Promise<void> | undefined;
  return async (
    route: string,
    init: NonNullable<Parameters<typeof nativeApiTransport>[1]>,
    query: Record<string, string>,
  ): Promise<Response> => {
    if (!/^peer\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(target))
      throw new Error('Invalid paired Voice target.');
    const metadata = clientMetadata();
    if (!metadata) throw new Error('Missing paired Voice origin.');
    const signal = (init.signal ?? undefined) as unknown as ApiCallInit['signal'];
    const json = typeof init.body === 'string' ? init.body : undefined;
    const connectionId: unknown = query.connectionId ?? (json ? JSON.parse(json).connectionId : undefined);
    if (typeof connectionId !== 'string' || !connectionId) throw new Error('Missing paired Voice connection.');
    const bootstrap = route === VOICE_MEDIA_ROUTES.clientConnect && query.refreshCapabilities === undefined;
    if (bootstrap) {
      attempt++;
      lease = undefined;
      renewal = undefined;
      promotedConnection = undefined;
    } else if (promotedConnection !== connectionId) throw new Error('Paired Voice connection changed.');
    const generation = attempt;
    const expired = () => generation !== attempt || signal?.aborted || metadata !== clientMetadata();
    if (!lease || lease.connectionId !== connectionId || lease.expiresAt <= Date.now() + 10_000) {
      const issue = async () => {
        const renewBinding = lease?.connectionId === connectionId ? lease.binding : undefined;
        const issued = await api.host.relayBinding({ body: { target, connectionId, renewBinding }, signal });
        if (!issued.ok) throw new Error(issued.error);
        if (
          typeof issued.data.binding !== 'string' ||
          !issued.data.binding ||
          !Number.isSafeInteger(issued.data.expiresAt) ||
          issued.data.expiresAt <= Date.now()
        )
          throw new Error('Invalid paired Voice binding.');
        if (expired()) throw new Error('Paired Voice request expired.');
        lease = { ...issued.data, connectionId };
      };
      await (renewal ??= issue().finally(() => {
        if (generation === attempt) renewal = undefined;
      }));
    }
    if (!lease || lease.connectionId !== connectionId) throw new Error('Paired Voice connection changed.');
    const current = lease;
    if (expired()) throw new Error('Paired Voice request expired.');
    const bytes = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(json ?? '');
    const headers: Array<[string, string]> = [['x-po-client-metadata', metadata]];
    if (init.body != null)
      headers.push(['content-type', json === undefined ? VOICE_MEDIA_CONTENT_TYPE : 'application/json']);
    const search = new URLSearchParams(query).toString();
    const result = await api.host.relay({
      signal,
      query: { binding: lease.binding },
      body: {
        method: init.method ?? 'GET',
        path: search ? route + '?' + search : route,
        headers,
        body: encodeBase64(bytes),
      },
    });
    if (!result.ok) throw new Error(result.error);
    if (expired()) throw new Error('Paired Voice request expired.');
    const envelope = result.data;
    if (!Number.isSafeInteger(envelope.status) || !Array.isArray(envelope.headers) || typeof envelope.body !== 'string')
      throw new Error('Invalid paired Voice response.');
    if (bootstrap && envelope.status === 200 && !envelope.relayBinding)
      throw new Error('Missing paired Voice promotion.');
    if (envelope.relayBinding) {
      const promoted = envelope.relayBinding;
      if (
        current !== lease ||
        !bootstrap ||
        envelope.status !== 200 ||
        promoted.id !== current.binding ||
        !promoted.connectionId ||
        typeof promoted.connectionId !== 'string' ||
        !Number.isSafeInteger(promoted.expiresAt) ||
        promoted.expiresAt <= Date.now() ||
        JSON.parse(new TextDecoder().decode(decodeBase64(envelope.body))).mediaConnectionId !== promoted.connectionId
      )
        throw new Error('Invalid paired Voice promotion.');
      promotedConnection = promoted.connectionId;
      current.connectionId = promoted.connectionId;
      current.expiresAt = promoted.expiresAt;
    }
    return new Response(envelope.body ? decodeBase64(envelope.body) : null, {
      status: envelope.status,
      headers: envelope.headers,
    });
  };
}

export type NativeVoiceMode = 'legacy' | 'live';
type LiveLease = { clientId: string; connectionId: string };
async function control(
  sessionId: string,
  action: string,
  mode?: NativeVoiceMode,
  browser?: LiveLease,
  takeoverGeneration?: number,
) {
  const generation = activations.get(sessionId);
  const signal = leases.get(sessionId)?.controller.signal;
  const current = () =>
    !signal?.aborted &&
    activations.get(sessionId) === generation &&
    !(action !== 'deactivate' && action !== 'switch' && live?.sessionId === sessionId && live.stopping);
  const snapshot = () => nativeVoiceControlState.select(nativeVoiceControlState.store.state, sessionId);
  const capabilities = snapshot().capabilities;
  if (
    (action === 'silenceOutput' || action === 'unsilenceOutput') &&
    !(capabilities?.controlV2 && capabilities.outputSuppressionControl)
  )
    throw new Error('Voice output suppression is unavailable.');
  const id = 'native-' + instanceId() + '-' + Date.now().toString(36) + '-' + (++identity).toString(36);
  const requestId =
    (action === 'activate' || action === 'switch' || action === 'deactivate') &&
    beginNativeVoiceIntent(sessionId, { action, mode, requestId: id })
      ? id
      : undefined;
  const send = (body: object) =>
    api.session(sessionId).control({
      body,
      signal: signal as unknown as ApiCallInit['signal'],
      ...(capabilities?.controlV2 ? { headers: { 'x-po-voice-control-version': '2' } } : {}),
    });
  // Admission may have succeeded even when the response was lost. Only replay the read.
  let registration = snapshot().registrationGeneration;
  let result = await send({ action, mode, browser, takeoverGeneration, requestId });
  const deadline = Date.now() + 35_000;
  let status: Static<typeof voiceControlV2Method.output>;
  for (;;) {
    if (!current()) return;
    if (result.ok) {
      status = result.data as typeof status;
      if (status.capabilities) applyNativeVoiceStatus(sessionId, status, registration);
      if (!requestId || status.ownershipConflict) break;
      const settled = snapshot().lastSwitch;
      if (settled?.requestId === requestId) {
        if (
          settled.outcome?.terminalPhase !== 'complete' ||
          settled.outcome.status === 'superseded' ||
          settled.outcome.status === 'rejected'
        )
          throw new Error(status.error ?? 'Voice switch failed.');
        break;
      }
    } else if (!requestId || (result.status >= 400 && result.status < 500)) throw new Error(result.error);
    if (Date.now() >= deadline || snapshot().pending?.requestId !== requestId)
      throw new Error('Voice switch outcome unavailable.');
    await Effect.runPromiseWith(Context.empty())(Effect.sleep(Duration.millis(250)));
    if (!current()) return;
    registration = snapshot().registrationGeneration;
    result = await send({ action: 'outcome', requestId });
  }
  if (status.ownershipConflict) {
    nativeVoice.update(sessionId, (current) => ({
      ...current,
      phase: 'conflict',
      ownershipConflict: status.ownershipConflict,
    }));
    throw Object.assign(new Error('Another device owns voice for this session.'), {
      status: 409,
      conflict: status.ownershipConflict,
    });
  }
  nativeVoice.update(sessionId, (current) => ({
    ...current,
    active: status.state !== 'disabled' || status.manual !== 'idle',
    muted: status.muted,
    error: status.error,
  }));
  if (action === 'activate' || action === 'switch') {
    void nativeApiTransport('/api/telemetry/browser', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        v: 1,
        events: [{ name: 'web.browser.narration_activation', attributes: { state: status.state, mode: status.mode } }],
      }),
    }).catch((error: unknown) => {
      // Native plugin diagnostics use the app's console capture and never affect activation.
      warnVoiceFrontend('Voice activation telemetry failed:', error instanceof Error ? error.name : 'unknown');
    });
    if (status.state === 'disabled') throw new Error(status.error ?? 'Voice activation did not start.');
  }
  return status;
}

/** Only an explicit start claims the host Live companion; its lease is what activation names as `browser`. */
async function claimNativeLive(
  sessionId: string,
  host: VoiceHost,
  realtime: WebPluginSlotProps['nativeRealtime'],
): Promise<LiveLease> {
  if (!realtime) throw new Error(REALTIME_UNAVAILABLE);
  if (live) throw new Error('Live voice already has an owner.');
  const id = `native-live-${Date.now().toString(36)}-${(++identity).toString(36)}`;
  const leaseGeneration = ++identity;
  let connected = false;
  const client: VoiceMediaClient = new VoiceMediaClient(
    instanceId(),
    id,
    new NativeVoiceMediaTransport(null, true),
    LIVE_DEVICE,
    (phase, error) => {
      const owner = currentLive(leaseGeneration);
      if (!owner) return;
      const sessionId = owner.sessionId;
      if (phase !== 'connected') nativeArmedApproval.clear();
      if (phase === 'connected') {
        connected = true;
        bindConnection(sessionId, client);
      } else disconnect.get(client)?.();
      if (error instanceof Error && 'conflict' in error)
        nativeVoice.update(sessionId, (current) => ({
          ...current,
          ownershipConflict: error.conflict as VoiceOwnershipConflict,
        }));
      // A refused claim fails activation; a lease displaced later ends Live here, keeping the conflict for Take over.
      if ((phase !== 'conflict' && phase !== 'disconnected') || !connected) return;
      nativeVoice.update(sessionId, (current) => ({ ...current, active: false }));
      void releaseNativeLive()
        .then(() => {
          if (activations.get(sessionId) === owner.activationGeneration && !owners.has(sessionId))
            releaseMarker(sessionId);
        })
        .catch((failure: unknown) => {
          if (activations.get(sessionId) === owner.activationGeneration) reportFailure(sessionId, failure);
        });
    },
    (state) => {
      const owner = currentLive(leaseGeneration);
      if (!owner) return;
      if (state?.connection !== 'connected') nativeArmedApproval.clear();
      if (!state && owner.stopping) return;
      // No state means the peer closed, such as when the computer ended Live.
      nativeVoice.update(owner.sessionId, (current) => {
        const { realtime: _prevRealtime, ...rest } = current;
        return {
          ...rest,
          live: state?.connection ?? 'closed',
          ...(state
            ? {
                muted: state.muted,
                realtime: {
                  connection: state.connection,
                  listening: state.listening,
                  speaking: state.speaking,
                  muted: state.muted,
                  ...(state.error === undefined ? {} : { error: state.error }),
                },
              }
            : {}),
          ...(state?.connection === 'failed' ? { active: false, error: state.error ?? 'Realtime media failed.' } : {}),
        };
      });
      if (!state || state.connection === 'closed' || state.connection === 'failed') {
        clearNativeVoiceLiveCaption();
        const id = owner.sessionId;
        nativeVoice.update(id, (current) => ({ ...current, active: false, pending: false }));
        // Defer teardown out of the client callback. A switch may be draining this peer.
        void Promise.resolve()
          .then(async () => {
            if (currentLive(leaseGeneration) !== owner || owner.stopping) return;
            await releaseNativeLive();
            if (activations.get(id) === owner.activationGeneration && !owners.has(id) && !live) releaseMarker(id);
          })
          .catch((error) => reportFailure(id, error));
      }
    },
    realtime,
    undefined,
    () => {
      const owner = currentLive(leaseGeneration);
      if (owner && !owner.stopping && nativeVoice.select(nativeVoice.store.state, owner.sessionId).live === 'connected')
        void nativeArmedApproval.refresh(api.host.liveStatus);
    },
    undefined,
    (event) => {
      const owner = currentLive(leaseGeneration);
      if (!owner || owner.stopping) return;
      const next = applyRealtimeCaptionEvent(event, owner.sessionId, nativeVoiceLiveCaption.store.state);
      if (next !== nativeVoiceLiveCaption.store.state) setNativeVoiceLiveCaption(next);
    },
    (event) => {
      const owner = currentLive(leaseGeneration);
      if (!owner || owner.stopping) return;
      const next = applyRealtimeDelegationMessage(event, owner.sessionId, nativeVoiceLiveCaption.store.state);
      if (next !== nativeVoiceLiveCaption.store.state) setNativeVoiceLiveCaption(next);
    },
  );
  live = {
    sessionId,
    client,
    leaseGeneration,
    activationGeneration: activations.get(sessionId)!,
    stopping: false,
    unfollow: followNativeLiveRoute((source, target, device) =>
      adoptNativeLive(leaseGeneration, host, source, target, device),
    ),
  };
  // The peer opens only once the computer negotiates, seconds after activation; show it connecting meanwhile.
  nativeVoice.update(sessionId, (current) => ({ ...current, live: 'connecting' }));
  client.start(actors.get(sessionId)?.());
  return client.waitForConnection();
}

async function releaseNativeLive(): Promise<void> {
  nativeArmedApproval.clear();
  clearNativeVoiceLiveCaption();
  const previous = live;
  live = undefined;
  previous?.unfollow();
  if (previous) nativeVoice.update(previous.sessionId, ({ live: _live, realtime: _realtime, ...current }) => current);
  if (previous) {
    const lease = leases.get(previous.sessionId);
    const closing = closeClient(previous.client);
    if (lease) lease.closing = closing;
    await closing;
  }
}

function reportFailure(sessionId: string, error: unknown): void {
  nativeVoice.update(sessionId, (current) => ({
    ...current,
    error: error instanceof Error ? error.message : String(error),
  }));
}

/** Frees a session whose client ended without a stop: the phone lost the mic, or another device took the lease. */
function retireNativeOwner(sessionId: string, client: VoiceMediaClient): void {
  const generation = activations.get(sessionId);
  owners.delete(sessionId);
  nativeVoice.update(sessionId, (current) => ({ ...current, active: false, pending: false }));
  const closing = live?.sessionId === sessionId ? releaseNativeLive() : undefined;
  const lease = leases.get(sessionId);
  const retirement = Promise.all([closeClient(client), closing]).then(() => {});
  if (lease) lease.closing = retirement;
  releaseMarker(sessionId);
  void retirement.catch((error: unknown) => {
    if (activations.get(sessionId) === generation) reportFailure(sessionId, error);
  });
}

/** The session's voice as the computer sees it, including whether any device is capturing. */
export async function readNativeVoiceStatus(sessionId: string) {
  const generation = activations.get(sessionId);
  const registration = nativeVoiceControlState.select(
    nativeVoiceControlState.store.state,
    sessionId,
  ).registrationGeneration;
  const result = await api.session(sessionId).status();
  if (!result.ok) throw new Error(result.error);
  const status = result.data as typeof result.data & Static<typeof voiceControlV2Method.output>;
  if (status.capabilities && generation === activations.get(sessionId))
    applyNativeVoiceStatus(sessionId, status, registration);
  return result.data;
}

export type NativeLiveStatus = {
  kind: 'checking' | 'signed-in' | 'signed-out' | 'unknown' | 'failed' | 'unsupported';
  unknownCount: number;
};

type LiveStatusResponse = Awaited<ReturnType<typeof api.host.liveStatus>>;

export async function checkNativeLiveStatus(
  read: () => Promise<LiveStatusResponse>,
  previousUnknownCount: number,
): Promise<NativeLiveStatus> {
  try {
    const result = await read();
    if (!result.ok) return { kind: result.status === 404 ? 'unsupported' : 'failed', unknownCount: 0 };
    const data = result.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'failed', unknownCount: 0 };
    if (data.signedIn === true) return { kind: 'signed-in', unknownCount: 0 };
    if (data.signedIn === false) return { kind: 'signed-out', unknownCount: 0 };
    return { kind: 'unknown', unknownCount: previousUnknownCount + 1 };
  } catch {
    return { kind: 'failed', unknownCount: 0 };
  }
}

export async function refreshNativeLiveStatus(sessionId: string): Promise<NativeLiveStatus> {
  const generation = activations.get(sessionId);
  const previous = nativeVoice.select(nativeVoice.store.state, sessionId).liveStatus;
  if (previous?.kind === 'checking') return previous;
  const unknownCount = previous?.unknownCount ?? 0;
  nativeVoice.update(sessionId, (current) => ({ ...current, liveStatus: { kind: 'checking', unknownCount } }));
  const liveStatus = await checkNativeLiveStatus(api.host.liveStatus, unknownCount);
  if (generation === activations.get(sessionId))
    nativeVoice.update(sessionId, (current) => ({ ...current, liveStatus }));
  return liveStatus;
}

async function admitLive(sessionId: string, allowUnknown: boolean): Promise<boolean> {
  const previous = nativeVoice.select(nativeVoice.store.state, sessionId).liveStatus;
  const status = await refreshNativeLiveStatus(sessionId);
  return (
    status.kind === 'signed-in' ||
    (status.kind === 'unknown' && allowUnknown && previous?.kind === 'unknown' && previous.unknownCount >= 2)
  );
}

/** Called only by an explicit user action. The owner survives Activity panel unmounts. */
export async function startNativeVoice(
  sessionId: string,
  audio: NonNullable<WebPluginSlotProps['nativeAudio']>,
  mode: 'manual' | 'auto' = 'manual',
  realtime?: WebPluginSlotProps['nativeRealtime'],
  voiceMode?: NativeVoiceMode,
  host: VoiceHost = {},
  takeoverGeneration?: number,
  operation?: 'switch',
  allowUnknown = false,
): Promise<void> {
  if (
    leases.has(sessionId) ||
    owners.has(sessionId) ||
    live?.sessionId === sessionId ||
    nativeVoice.select(nativeVoice.store.state, sessionId).pending
  )
    return;
  const generation = activate(sessionId);
  const currentActivation = () => activations.get(sessionId) === generation;
  retries.set(sessionId, (target, generation) =>
    startNativeVoice(target, audio, mode, realtime, voiceMode, host, generation, operation),
  );
  const release = host.holdVoiceSession?.(sessionId);
  const lease: SessionLease = { sessionId, audio, host, realtime, controller: new AbortController() };
  leases.set(sessionId, lease);
  nativeVoice.update(sessionId, (current) => ({ ...current, pending: true }));
  let adopted = false;
  try {
    let chosen = voiceMode;
    if (mode === 'auto' && chosen === undefined) {
      const status = await readNativeVoiceStatus(sessionId);
      chosen = status.mode === 'live' ? 'live' : undefined;
    }
    if (!currentActivation()) return release?.();
    if (mode === 'auto' && chosen === 'live' && !(await admitLive(sessionId, allowUnknown))) {
      release?.();
      if (!currentActivation()) return;
      releaseLease(sessionId);
      nativeVoice.update(sessionId, (current) => ({ ...current, pending: false }));
      return;
    }
    if (!currentActivation()) return release?.();
    const start = async (signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error('Voice start cancelled.');
      if (!currentActivation()) return release?.();
      adopted = true;
      if (release) markers.set(sessionId, release);
      const interrupt = () => {
        if (leases.get(lease.sessionId) === lease)
          void dropNativeVoice(lease.sessionId).catch((error) => reportFailure(lease.sessionId, error));
      };
      lease.unsubscribe = audio.subscribeInterruptions?.(interrupt);
      signal?.addEventListener('abort', interrupt, { once: true });
      try {
        await startVoice(sessionId, host, audio, mode, realtime, chosen, operation, takeoverGeneration);
      } finally {
        signal?.removeEventListener('abort', interrupt);
      }
    };
    if (host.runNativeVoice)
      await host.runNativeVoice(
        start,
        async () => {
          if (leases.get(lease.sessionId) === lease) await endNativeVoice(lease.sessionId);
          await lease.closing;
        },
        lease.controller.signal,
      );
    else await start();
  } catch (error) {
    if (!adopted) release?.();
    if (!currentActivation() || leases.get(sessionId) !== lease) return;
    if (adopted) releaseMarker(sessionId);
    else releaseLease(sessionId);
    nativeVoice.update(sessionId, (current) => ({
      ...current,
      pending: false,
      active: false,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

async function startVoice(
  sessionId: string,
  host: VoiceHost,
  audio: NonNullable<WebPluginSlotProps['nativeAudio']>,
  mode: 'manual' | 'auto' = 'manual',
  realtime?: WebPluginSlotProps['nativeRealtime'],
  voiceMode?: NativeVoiceMode,
  action?: 'switch' | 'handoff',
  takeoverGeneration?: number,
): Promise<void> {
  if (owners.has(sessionId)) return;
  const prior = nativeVoice.select(nativeVoice.store.state, sessionId);
  nativeVoice.update(sessionId, (current) => ({
    phase: 'connecting',
    active: false,
    pending: true,
    mode,
    ...(current.liveStatus ? { liveStatus: current.liveStatus } : {}),
  }));
  if (mode === 'auto' && voiceMode === 'live') {
    const generation = activations.get(sessionId)!;
    const valid = () => {
      const owner = live;
      return owner?.sessionId === sessionId && owner.activationGeneration === generation && !owner.stopping;
    };
    try {
      const lease = await claimNativeLive(sessionId, host, realtime);
      if (!valid()) return;
      await control(sessionId, action ?? 'activate', 'live', lease, takeoverGeneration);
      if (!valid()) return;
      nativeVoice.update(sessionId, (current) => ({
        ...current,
        pending: false,
        active: true,
        ownershipConflict: undefined,
      }));
    } catch (error) {
      if (activations.get(sessionId) !== generation) return;
      if (live?.activationGeneration === generation) await releaseNativeLive();
      if (activations.get(sessionId) !== generation) return;
      releaseMarker(sessionId);
      nativeVoice.update(sessionId, (current) => ({
        ...current,
        pending: false,
        active: false,
        staleConflict: takeoverGeneration !== undefined && !!current.ownershipConflict,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    return;
  }
  const id = `native-${Date.now().toString(36)}-${(++identity).toString(36)}`;
  const device = new NativeVoiceMediaDevice(
    audio,
    (recording, ended) => {
      if (owners.get(sessionId) !== client) return;
      // The phone ended capture on its own (a call, another app taking the mic), not a stop or start in
      // flight: free the session so the sheet offers the mic again instead of claiming it still listens.
      const dropped = ended === true && !nativeVoice.select(nativeVoice.store.state, sessionId).pending;
      nativeVoice.update(sessionId, (current) => ({
        ...current,
        recording,
        ...(recording.error ? { error: recording.error } : {}),
      }));
      if (dropped) retireNativeOwner(sessionId, client);
    },
    realtime !== undefined,
  );
  let connected = false;
  const transport = new NativeVoiceMediaTransport(
    sessionId,
    action !== 'handoff',
    takeoverGeneration,
    nativePeerRelay(sessionId),
  );
  const client = new VoiceMediaClient(
    instanceId(),
    id,
    transport,
    device,
    (phase, error) => {
      if (owners.get(sessionId) !== client) return;
      nativeVoice.update(sessionId, (current) => ({
        ...current,
        phase,
        ...(error instanceof Error && 'conflict' in error
          ? { ownershipConflict: error.conflict as VoiceOwnershipConflict }
          : {}),
      }));
      if (phase === 'connected') {
        bindConnection(sessionId, client, transport);
        connected = true;
      } else disconnect.get(client)?.();
      if (phase !== 'conflict' && phase !== 'disconnected') return;
      // waitForConnection owns the first attempt. Later displacement also fences pending control.
      if (connected) retireNativeOwner(sessionId, client);
    },
    (state) => {
      if (owners.get(sessionId) !== client || !state) return;
      nativeVoice.update(sessionId, (current) => ({
        ...current,
        muted: state.muted,
        ...(state.connection === 'failed' ? { active: false, error: state.error ?? 'Realtime media failed.' } : {}),
      }));
    },
    realtime,
  );
  owners.set(sessionId, client);
  client.start(actors.get(sessionId)?.());
  try {
    const lease = await client.waitForConnection();
    if (owners.get(sessionId) !== client) return;
    if (action !== 'handoff')
      await control(
        sessionId,
        action ?? (mode === 'auto' ? 'activate' : 'manual'),
        mode === 'auto' ? voiceMode : undefined,
        lease,
      );
    if (owners.get(sessionId) !== client) return;
    // A connected handoff is only staged. The coordinator publishes the commit separately.
    nativeVoice.update(sessionId, (current) => ({
      ...current,
      pending: action === 'handoff' && !current.active,
      active: action !== 'handoff' || current.active,
      ownershipConflict: undefined,
      staleConflict: undefined,
    }));
  } catch (error) {
    if (owners.get(sessionId) !== client) {
      warnVoiceFrontend(
        'Voice startup failed after ownership changed:',
        error instanceof Error ? error.name : 'unknown',
      );
      return;
    }
    const generation = activations.get(sessionId);
    owners.delete(sessionId);
    try {
      await closeClient(client);
    } finally {
      if (activations.get(sessionId) === generation && live?.sessionId !== sessionId) releaseMarker(sessionId);
    }
    if (activations.get(sessionId) !== generation) return;
    nativeVoice.update(sessionId, (current) => ({
      ...current,
      pending: false,
      active: false,
      ...(live?.sessionId === sessionId ? { ...prior, pending: false } : {}),
      staleConflict: takeoverGeneration !== undefined && !!current.ownershipConflict,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

export async function stopNativeVoice(sessionId: string): Promise<void> {
  if (switching.has(sessionId) || (leases.has(sessionId) && !owners.has(sessionId) && live?.sessionId !== sessionId))
    return dropNativeVoice(sessionId);
  const generation = activations.get(sessionId);
  const client = owners.get(sessionId);
  if (live?.sessionId === sessionId) {
    live.stopping = true;
    nativeArmedApproval.clear();
  }
  if (!client) {
    if (live?.sessionId === sessionId) await endNativeVoice(sessionId);
    else if (nativeVoice.select(nativeVoice.store.state, sessionId).pending) await dropNativeVoice(sessionId);
    return;
  }
  nativeVoice.update(sessionId, (current) => ({ ...current, pending: true }));
  try {
    const state = nativeVoice.select(nativeVoice.store.state, sessionId);
    await control(sessionId, state.mode === 'auto' ? 'deactivate' : 'manual');
    // Manual stop asks the host to finalize through this client; disconnecting first fails the capture
    // before its last audio and acknowledgement land, so nothing is transcribed.
    if (state.mode !== 'auto')
      await Effect.runPromiseWith(Context.empty())(
        Effect.tryPromise({ try: () => client.waitForCaptureEnd(), catch: voiceBoundaryFailure }).pipe(
          Effect.timeoutOption(Duration.millis(CAPTURE_END_WAIT_MS)),
        ),
      ).catch(rethrowVoiceCause);
  } catch (error) {
    if (activations.get(sessionId) === generation)
      nativeVoice.update(sessionId, (current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
  } finally {
    if (owners.get(sessionId) === client) owners.delete(sessionId);
    try {
      await closeClient(client);
      if (activations.get(sessionId) === generation && live?.sessionId === sessionId) await releaseNativeLive();
    } finally {
      if (activations.get(sessionId) === generation) releaseMarker(sessionId);
    }
    if (activations.get(sessionId) === generation)
      nativeVoice.update(sessionId, (current) => ({ ...current, active: false, pending: false }));
  }
}

export async function dropNativeVoice(sessionId: string): Promise<void> {
  // Detach synchronously: a prior mount's teardown must not release a later activation.
  activations.delete(sessionId);
  switching.delete(sessionId);
  const client = owners.get(sessionId);
  owners.delete(sessionId);
  const closing = live?.sessionId === sessionId ? releaseNativeLive() : undefined;
  retries.delete(sessionId);
  nativeVoice.drop(sessionId);
  nativeVoiceControlState.drop(sessionId);
  const lease = leases.get(sessionId);
  const retirement = Promise.all([lease?.closing, closing, client && closeClient(client)]).then(() => {});
  if (lease) lease.closing = retirement;
  releaseMarker(sessionId);
  await retirement;
}

export function backgroundNativeVoice(android = false): void {
  for (const id of activations.keys()) {
    const state = nativeVoice.select(nativeVoice.store.state, id);
    const lease = leases.get(id);
    if (android && lease?.audio.getRecordingDiagnostics && owners.has(id) && !state.pending && !state.live) {
      void lease.audio
        .getRecordingDiagnostics()
        .catch(() => undefined)
        .then(async (diagnostics) => {
          if (leases.get(id) !== lease) return;
          if (diagnostics?.recording && diagnostics.foregroundServiceActive && !diagnostics.microphoneRevoked) return;
          await dropNativeVoice(id);
        })
        .catch((error) => reportFailure(id, error));
      continue;
    }
    if (lease || owners.has(id) || live?.sessionId === id || state.pending || state.liveStatus?.kind === 'checking')
      void dropNativeVoice(id).catch((error: unknown) =>
        warnVoiceFrontend('Background Voice cleanup failed:', error instanceof Error ? error.name : 'unknown'),
      );
  }
}

/** Ends autonomous voice whichever device is capturing it. */
export async function endNativeVoice(sessionId: string): Promise<void> {
  if (switching.has(sessionId) || (leases.has(sessionId) && !owners.has(sessionId) && live?.sessionId !== sessionId))
    return dropNativeVoice(sessionId);
  if (owners.has(sessionId)) return stopNativeVoice(sessionId);
  const generation = activations.get(sessionId);
  if (live?.sessionId === sessionId) {
    live.stopping = true;
    nativeArmedApproval.clear();
  }
  await runNativeVoice(sessionId, async () => {
    try {
      await control(sessionId, 'deactivate');
    } finally {
      try {
        if (live?.sessionId === sessionId && activations.get(sessionId) === generation) await releaseNativeLive();
      } finally {
        if (activations.get(sessionId) === generation) releaseMarker(sessionId);
      }
    }
    if (activations.get(sessionId) === generation)
      nativeVoice.update(sessionId, (current) => ({ ...current, active: false }));
  });
}

type SwitchResult = 'switched' | 'sign-in' | 'blocked';
const switching = new Map<string, Promise<SwitchResult>>();
/** Same-session switches keep the app lease and its stop callback. Replacing it would deactivate the source. */
export function switchNativeVoice(
  sessionId: string,
  mode: NativeVoiceMode,
  realtime?: WebPluginSlotProps['nativeRealtime'],
  host: VoiceHost = {},
  allowUnknown = false,
): Promise<SwitchResult> {
  const generation = activations.get(sessionId) ?? activate(sessionId);
  const previous = switching.get(sessionId);
  const run = async (): Promise<SwitchResult> => {
    if (previous) await previous;
    const current = () => generation === activations.get(sessionId);
    if (!current()) return 'blocked';
    const lease = leases.get(sessionId);
    if (nativeVoice.select(nativeVoice.store.state, sessionId).pending) return 'blocked';
    const audio = host.nativeAudio ?? lease?.audio;
    if (!lease && audio && !owners.has(sessionId) && live?.sessionId !== sessionId) {
      await startNativeVoice(sessionId, audio, 'auto', realtime, mode, host, undefined, 'switch', allowUnknown);
      const state = nativeVoice.select(nativeVoice.store.state, sessionId);
      return state.active ? 'switched' : state.liveStatus?.kind === 'signed-out' ? 'sign-in' : 'blocked';
    }
    const source = owners.get(sessionId);
    const peer = live?.sessionId === sessionId ? live : undefined;
    if (source && mode === 'legacy' && nativeVoice.select(nativeVoice.store.state, sessionId).mode === 'auto')
      return 'switched';
    if (peer && mode === 'live') return 'switched';
    const release = !lease && !source && !peer ? host.holdVoiceSession?.(sessionId) : undefined;
    if (mode === 'live' && !(await admitLive(sessionId, allowUnknown))) {
      release?.();
      return nativeVoice.select(nativeVoice.store.state, sessionId).liveStatus?.kind === 'signed-out'
        ? 'sign-in'
        : 'blocked';
    }
    if (!current() || (lease && leases.get(sessionId) !== lease)) {
      release?.();
      return 'blocked';
    }
    if (release) markers.set(sessionId, release);
    let succeeded = false;
    await runNativeVoice(sessionId, async () => {
      if (peer) peer.stopping = true;
      try {
        if (mode === 'legacy' && !source && audio) {
          await startVoice(sessionId, host, audio, 'auto', realtime, mode, 'switch');
          if (!current() || !owners.has(sessionId)) return;
        } else {
          const browser =
            mode === 'live'
              ? await claimNativeLive(sessionId, lease?.host ?? host, realtime ?? lease?.realtime)
              : await source?.waitForConnection();
          if (!current()) return;
          await control(sessionId, 'switch', mode, browser);
        }
        if (!current()) return;
        if (peer && peer === live) await releaseNativeLive();
        if (mode === 'live' && source && source === owners.get(sessionId)) {
          owners.delete(sessionId);
          await closeClient(source);
        }
        succeeded = true;
      } finally {
        if (!succeeded && current()) {
          if (peer) peer.stopping = false;
          if (!peer && live?.sessionId === sessionId) await releaseNativeLive();
          if (!source && !peer) releaseMarker(sessionId);
        }
      }
    });
    return succeeded && current() ? 'switched' : 'blocked';
  };
  const operation = run().finally(() => {
    if (switching.get(sessionId) === operation) switching.delete(sessionId);
  });
  switching.set(sessionId, operation);
  return operation;
}

/** A refused takeover only refreshes the conflict. Another attempt always requires another explicit press. */
export async function takeOverNativeVoice(sessionId: string): Promise<void> {
  const state = nativeVoice.select(nativeVoice.store.state, sessionId);
  if (state.pending || !state.ownershipConflict) return;
  const lease = leases.get(sessionId);
  if (lease?.closing) {
    const generation = activations.get(sessionId);
    await lease.closing;
    if (activations.get(sessionId) !== generation) return;
    if (leases.get(sessionId) === lease && !owners.has(sessionId) && live?.sessionId !== sessionId)
      releaseMarker(sessionId);
  }
  await retries.get(sessionId)?.(sessionId, state.ownershipConflict.owner.generation);
}

/** Clears the last ended run's recording and failure once the person has seen them. */
export function dismissNativeVoiceResult(sessionId: string): void {
  nativeVoice.update(sessionId, ({ recording: _recording, error: _error, ...current }) => current);
}

async function runNativeVoice(sessionId: string, work: () => Promise<void>): Promise<void> {
  const generation = activations.get(sessionId);
  const valid = () => activations.get(sessionId) === generation;
  nativeVoice.update(sessionId, (current) => ({ ...current, pending: true, error: undefined }));
  try {
    await work();
  } catch (error) {
    if (valid())
      nativeVoice.update(sessionId, (current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
  } finally {
    if (valid()) nativeVoice.update(sessionId, (current) => ({ ...current, pending: false }));
  }
}
/** Autonomous controls go to the same session authority as the browser, whichever device captures. */
export async function controlNativeVoice(
  sessionId: string,
  action: 'mute' | 'unmute' | 'interrupt' | 'silenceOutput' | 'unsilenceOutput',
): Promise<void> {
  const generation = activations.get(sessionId);
  const state = nativeVoice.select(nativeVoice.store.state, sessionId);
  if (state.pending) return;
  await runNativeVoice(sessionId, async () => {
    await control(sessionId, action);
    if (generation === activations.get(sessionId) && (action === 'mute' || action === 'unmute'))
      nativeVoice.update(sessionId, (current) => ({ ...current, muted: action === 'mute' }));
  });
}

// One host ownership channel is shared by all mounted session compositions.
let mounts = 0;
let unfollowDaily: (() => void) | undefined;
export function bindNativeDailyHandoff() {
  mounts++;
  unfollowDaily ??= followNativeDailyHandoff((handoff) => {
    void rebindDaily(handoff).catch((error) => reportFailure(handoff.sourceSessionId, error));
  });
  return () => {
    if (--mounts) return;
    unfollowDaily?.();
    unfollowDaily = undefined;
  };
}
async function rebindDaily(handoff: NativeDailyHandoff) {
  const { sourceSessionId: source, targetSessionId: target, signal } = handoff;
  const lease = leases.get(source);
  const client = owners.get(source);
  if (
    !lease ||
    !client ||
    source === target ||
    leases.has(target) ||
    live ||
    switching.has(source) ||
    nativeVoice.select(nativeVoice.store.state, source).mode !== 'auto'
  )
    return;
  // The host has acknowledged physical release. Join local teardown too, never carry a stream across sessions.
  owners.delete(source);
  nativeVoice.update(source, (state) => ({ ...state, active: false }));
  try {
    lease.closing = closeClient(client);
    await lease.closing;
    if (signal.aborted || leases.get(source) !== lease || leases.has(target) || owners.has(target) || live) return;
    holdMarker(target, lease.host);
    moveLease(source, target);
    activate(target);
    activations.delete(source);
    retries.delete(source);
    // Keep the source mounted until the terminal ownership frame arrives.
    lease.releaseSource = markers.get(source);
    markers.delete(source);
    const cancel = () => {
      // Ownership publishes its committed frame in the same turn as signal cancellation.
      void Promise.resolve()
        .then(async () => {
          if (leases.get(target) !== lease) return;
          const transfer = nativeVoiceOwnership.store.state?.transfer;
          if (
            transfer?.transferId === handoff.requestId &&
            transfer.mode === 'dailyWork' &&
            transfer.targetDeviceId === handoff.deviceId &&
            transfer.phase === 'committed' &&
            transfer.terminalOutcome === 'committed' &&
            transfer.sourceSessionId === source &&
            transfer.targetSessionId === target
          ) {
            lease.releaseSource?.();
            lease.releaseSource = undefined;
            nativeVoice.update(target, (state) => ({ ...state, active: true, pending: false }));
            return;
          }
          await dropNativeVoice(target);
        })
        .catch((error) => reportFailure(target, error));
    };
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    // Only the ownership coordinator can activate the staged destination.
    await startVoice(target, lease.host, lease.audio, 'auto', lease.realtime, 'legacy', 'handoff');
  } finally {
    if (leases.get(source) === lease) releaseMarker(source);
  }
}
