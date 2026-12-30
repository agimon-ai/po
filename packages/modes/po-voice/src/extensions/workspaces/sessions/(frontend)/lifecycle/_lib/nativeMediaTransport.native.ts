import { nativeApiTransport, sessionApiPath, type ApiTransport } from '@agimon-ai/po-core/native';

import type { ContactAwareMediaTransport } from '../../../../../../dataTypes/voiceMediaClient';
import { bufferVoicePlayback, readVoicePlaybackStream } from '../../../../../../dataTypes/voicePlaybackAudio';
import {
  VOICE_MEDIA_API_BASE_PATH,
  VOICE_MEDIA_CONTENT_TYPE,
  VOICE_MEDIA_EVENT_WAIT_NONE,
  VOICE_MEDIA_PROTOCOL_VERSION,
  VOICE_MEDIA_ROUTES,
  voiceMediaUrl,
  type VoiceDeviceRelease,
  type VoiceMediaCapabilities,
  type VoiceMediaClientEvent,
  type VoiceMediaConnectResult,
  type VoiceMediaConnectResponse,
  type VoiceMediaPlaybackResult,
} from '../../../../../../types/clientMedia';
import {
  REALTIME_LIMITS,
  REALTIME_ROUTES,
  type RealtimeBinding,
  type RealtimeBrowserState,
} from '../../../../../../types/realtime';
import type { VoiceDictationAck } from '../../../../../../types/voiceDictation';
import { parseVoiceMediaWakePayload } from '../../../../../../types/voiceMediaWake';
import { waitForNativeVoiceMediaWake } from '../../_lib/nativeVoiceWakeStore.native';

const PLAYBACK_RETRY_MS = 100;

function validEvent(value: unknown, after: number): VoiceMediaClientEvent {
  const event = value as VoiceMediaClientEvent;
  if (!Number.isSafeInteger(event.sequence) || event.sequence <= after)
    throw new Error('Voice media event sequence is invalid.');
  return event;
}
/** All network work is a finite read through the shell's sealed capability. */
export class NativeVoiceMediaTransport implements ContactAwareMediaTransport {
  private connection: (VoiceMediaConnectResult & { connectionId: string }) | undefined;
  private recoveryConnectionId?: string;
  /** A null session binds the host-global Live companion, which only carries realtime media. */
  public constructor(
    private readonly sessionId: string | null,
    private claimForActivation = false,
    private takeoverGeneration?: number,
    private readonly relay?: (
      route: string,
      init: NonNullable<Parameters<ApiTransport>[1]>,
      query: Record<string, string>,
    ) => Promise<Response>,
  ) {}

  private async request(
    route: string,
    init: NonNullable<Parameters<ApiTransport>[1]> = {},
    query: Record<string, string> = {},
  ): Promise<Response> {
    const response = this.relay
      ? await this.relay(route, init, query)
      : await nativeApiTransport(
          this.sessionId === null
            ? `/api/plugins/${VOICE_MEDIA_API_BASE_PATH}${route}?${new URLSearchParams(query).toString()}`
            : voiceMediaUrl(sessionApiPath(this.sessionId), this.sessionId, route, query),
          init,
        );
    if (!response.ok) {
      // The server's reason is the only record of why a playback or claim was refused.
      const body = (await response.json().catch(() => undefined)) as
        | { error?: unknown; code?: unknown; owner?: unknown }
        | undefined;
      throw Object.assign(
        new Error(
          typeof body?.error === 'string'
            ? body.error
            : `Voice media request failed with status ${String(response.status)}.`,
        ),
        { status: response.status, conflict: body },
      );
    }
    return response;
  }

  private post(route: string, body: object, query?: Record<string, string>): Promise<Response> {
    return this.request(
      route,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      query,
    );
  }

  public async connect(
    clientId: string,
    connectionId: string,
    capabilities: VoiceMediaCapabilities,
  ): Promise<VoiceMediaConnectResult> {
    this.connection = undefined;
    const claimForActivation = this.claimForActivation;
    this.claimForActivation = false;
    const takeoverGeneration = this.takeoverGeneration;
    this.takeoverGeneration = undefined;
    const response = await this.post(VOICE_MEDIA_ROUTES.clientConnect, {
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      clientId,
      connectionId,
      clientKind: 'native',
      controlLocation: 'remote',
      capabilities,
      acceptStandby: true,
      ...(claimForActivation ? { claimForActivation: true } : {}),
      ...(takeoverGeneration === undefined ? {} : { takeoverGeneration }),
    });
    const connected = (await response.json()) as VoiceMediaConnectResponse;
    if ('standby' in connected)
      throw Object.assign(new Error('Another client owns voice media for this session.'), {
        status: 409,
        standby: true,
        conflict: connected.conflict,
      });
    if (
      connected.version !== VOICE_MEDIA_PROTOCOL_VERSION ||
      !Number.isSafeInteger(connected.cursor) ||
      !connected.eventEpoch ||
      !Number.isSafeInteger(connected.heartbeatMs) ||
      (connected.heartbeatMs ?? 0) <= 0 ||
      (connected.heartbeatMs ?? 0) > 60_000
    ) {
      throw new Error('Native voice media connection is invalid.');
    }
    this.connection = { ...connected, connectionId: connected.mediaConnectionId ?? connectionId };
    this.recoveryConnectionId =
      connected.capabilities?.controlV2 && connected.capabilities.releaseRecovery
        ? this.connection.connectionId
        : undefined;
    return connected;
  }

  public async disconnect(clientId: string, connectionId: string): Promise<void> {
    if (this.connection?.connectionId === connectionId) this.connection = undefined;
    await this.post(VOICE_MEDIA_ROUTES.clientDisconnect, { clientId, connectionId });
  }

  public async nextEvent(
    clientId: string,
    connectionId: string,
    after: number,
    signal: AbortSignal,
    onHostContact?: () => void,
  ): Promise<VoiceMediaClientEvent | undefined> {
    const connected = this.connection;
    if (!connected?.eventEpoch || !connected.heartbeatMs) throw new Error('Native voice media is not connected.');
    const sessionId = this.sessionId;
    // Global media has no session wake channel; the server holds each poll open briefly instead.
    if (sessionId === null) {
      while (!signal.aborted) {
        const response = await this.request(
          VOICE_MEDIA_ROUTES.clientEvents,
          { signal: signal as unknown as NonNullable<Parameters<ApiTransport>[1]>['signal'] },
          { clientId, connectionId, after: String(after) },
        );
        if (signal.aborted || this.connection !== connected) return undefined;
        if (response.status !== 204) return validEvent(await response.json(), after);
        onHostContact?.();
      }
      return undefined;
    }
    while (!signal.aborted) {
      const pushed = await waitForNativeVoiceMediaWake(
        sessionId,
        connected.eventEpoch,
        after,
        connected.heartbeatMs,
        signal,
      );
      if (signal.aborted) return undefined;
      const wake =
        pushed ??
        parseVoiceMediaWakePayload(
          await (await this.post(VOICE_MEDIA_ROUTES.clientHeartbeat, { clientId, connectionId })).json(),
        );
      if (signal.aborted || this.connection !== connected) return undefined;
      if (!wake || wake.eventEpoch !== connected.eventEpoch) throw new Error('Voice media broker changed.');
      if (!pushed) onHostContact?.();
      if (wake.sequence <= after) continue;
      const response = await this.request(
        VOICE_MEDIA_ROUTES.clientEvents,
        { signal: signal as unknown as NonNullable<Parameters<ApiTransport>[1]>['signal'] },
        {
          clientId,
          connectionId,
          after: String(after),
          wait: VOICE_MEDIA_EVENT_WAIT_NONE,
        },
      );
      if (response.status === 204) throw new Error('Voice media wake could not be resolved.');
      return validEvent(await response.json(), after);
    }
    return undefined;
  }

  public async sendAudio(clientId: string, connectionId: string, captureId: string, pcm: Uint8Array): Promise<void> {
    await this.request(
      VOICE_MEDIA_ROUTES.clientAudio,
      {
        method: 'POST',
        headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE },
        body: new Uint8Array(pcm),
      },
      { clientId, connectionId, captureId },
    );
  }

  public async deviceReleased(_clientId: string, connectionId: string, proof: VoiceDeviceRelease): Promise<void> {
    const response = await this.post(
      VOICE_MEDIA_ROUTES.clientDeviceReleased,
      proof,
      this.relay ? { connectionId } : undefined,
    );
    if (response.status !== 204) throw new Error('Voice device release remains unconfirmed.');
  }

  public async dictationAck(ack: VoiceDictationAck): Promise<void> {
    const connected = this.connection;
    if (this.sessionId === null || !connected || connected.registrationGeneration !== ack.registrationGeneration)
      throw new Error('Voice dictation registration is unavailable.');
    const response = await this.post(
      VOICE_MEDIA_ROUTES.clientDictationAck,
      ack,
      this.relay ? { connectionId: connected.connectionId } : undefined,
    );
    if (response.status !== 204) throw new Error('Voice dictation acknowledgement failed.');
  }

  public async recoverRelease(
    _clientId: string,
    connectionId: string,
    input: Parameters<NonNullable<ContactAwareMediaTransport['recoverRelease']>>[2],
  ): Promise<void> {
    // Negotiated proof survives disconnect. Never route a paired proof to a local session.
    if (this.sessionId === null || this.relay || this.recoveryConnectionId !== connectionId)
      throw new Error('Voice release recovery is unavailable.');
    const response = await nativeApiTransport(`${sessionApiPath(this.sessionId)}/plugins/voice/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-po-voice-control-version': '2' },
      body: JSON.stringify(input),
    });
    if (!response.ok) throw new Error('Voice release recovery failed.');
    const status = (await response.json()) as Pick<VoiceMediaConnectResult, 'capabilities' | 'obligations'>;
    if (
      status.capabilities?.controlV2 !== true ||
      status.capabilities.releaseRecovery !== true ||
      !Array.isArray(status.obligations) ||
      status.obligations.some(
        (item) =>
          item.retirementGeneration === input.retirementGeneration && item.obligations.includes(input.obligation),
      )
    )
      throw new Error('Voice release remains unconfirmed.');
  }

  public async captureStopped(
    clientId: string,
    connectionId: string,
    captureId: string,
    error?: string,
  ): Promise<void> {
    await this.post(VOICE_MEDIA_ROUTES.clientCaptureStopped, {
      clientId,
      connectionId,
      captureId,
      ...(error ? { error } : {}),
    });
  }

  public async playbackFinished(
    clientId: string,
    connectionId: string,
    result: VoiceMediaPlaybackResult,
  ): Promise<void> {
    await this.post(VOICE_MEDIA_ROUTES.clientPlaybackResult, { clientId, connectionId, ...result });
  }

  public async realtimeNegotiate(
    clientId: string,
    connectionId: string,
    activationId: string,
    sdp: string,
    signal: AbortSignal,
    binding?: RealtimeBinding,
  ): Promise<string> {
    if (!sdp || new TextEncoder().encode(sdp).byteLength > REALTIME_LIMITS.sdpBytes)
      throw new Error('Realtime SDP is invalid.');
    const response = await this.request(REALTIME_ROUTES.clientNegotiate, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, connectionId, activationId, ...binding, sdp }),
      signal: signal as unknown as NonNullable<Parameters<ApiTransport>[1]>['signal'],
    });
    const result = (await response.json()) as { sdp?: unknown };
    if (
      typeof result.sdp !== 'string' ||
      !result.sdp ||
      new TextEncoder().encode(result.sdp).byteLength > REALTIME_LIMITS.sdpBytes
    )
      throw new Error('Realtime answer is invalid.');
    return result.sdp;
  }

  public async realtimeEvent(
    clientId: string,
    connectionId: string,
    activationId: string,
    event: string,
    binding?: RealtimeBinding,
  ): Promise<void> {
    if (new TextEncoder().encode(event).byteLength > REALTIME_LIMITS.eventBytes)
      throw new Error('Realtime event is too large.');
    await this.post(REALTIME_ROUTES.clientEvent, { clientId, connectionId, activationId, ...binding, event });
  }

  public async realtimeState(
    clientId: string,
    connectionId: string,
    activationId: string,
    state: RealtimeBrowserState,
    binding?: RealtimeBinding,
  ): Promise<void> {
    await this.post(REALTIME_ROUTES.clientState, { clientId, connectionId, activationId, ...binding, state });
  }

  public async receivePlaybackAudio(
    clientId: string,
    connectionId: string,
    playbackId: string,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    return bufferVoicePlayback(this.receivePlaybackAudioStream(clientId, connectionId, playbackId, signal));
  }

  public receivePlaybackAudioStream(
    clientId: string,
    connectionId: string,
    playbackId: string,
    signal: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    return readVoicePlaybackStream(
      signal,
      () =>
        this.request(
          VOICE_MEDIA_ROUTES.clientPlaybackAudio,
          { signal: signal as unknown as NonNullable<Parameters<ApiTransport>[1]>['signal'] },
          {
            clientId,
            connectionId,
            playbackId,
            wait: VOICE_MEDIA_EVENT_WAIT_NONE,
          },
        ),
      PLAYBACK_RETRY_MS,
    );
  }
}
