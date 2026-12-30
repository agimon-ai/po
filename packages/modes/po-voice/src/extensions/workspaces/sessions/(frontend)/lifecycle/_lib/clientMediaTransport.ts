import {
  PO_CLIENT_METADATA_HEADER,
  encodePoClientMetadata,
  poClientMetadataFrom,
} from '@agimon-ai/po-core/clientMetadata';
import type { ApiResult } from '@agimon-ai/po-core/web';
import { clientMetadata, browserTransport } from '@agimon-ai/po-web-security/browser';

import { voice, voiceMedia } from '../../../../../../../generated/client';
import { boundedControlRequest, type ContactAwareMediaTransport } from '../../../../../../dataTypes/voiceMediaClient';
import { bufferVoicePlayback, readVoicePlaybackStream } from '../../../../../../dataTypes/voicePlaybackAudio';
import {
  VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER,
  VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER,
  VOICE_MEDIA_ACTIVITY_EPOCH_HEADER,
  VOICE_MEDIA_ACTIVITY_LEVEL_HEADER,
  VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER,
  VOICE_MEDIA_ACTIVITY_STATE_HEADER,
  type VoiceMediaCaptureActivity,
  VOICE_MEDIA_CONTENT_TYPE,
  type VoiceMediaClientEvent,
  type VoiceMediaConnectResult,
  type VoiceMediaConnectResponse,
  type VoiceMediaCapabilities,
  VOICE_MEDIA_EVENT_WAIT_NONE,
  type VoiceMediaPlaybackResult,
  type VoiceMediaWake,
  VOICE_MEDIA_PROTOCOL_VERSION,
  VOICE_MEDIA_ROUTES,
  type VoiceDeviceRelease,
} from '../../../../../../types/clientMedia';
import { REALTIME_ROUTES, type RealtimeBinding, type RealtimeBrowserState } from '../../../../../../types/realtime';
import type { VoiceDictationAck } from '../../../../../../types/voiceDictation';
import {
  type VoiceWebControlSender,
  type VoiceWebControlResult,
  parseVoiceMediaWakePayload,
  waitForVoiceMediaWake,
} from '../../_lib/voiceMediaWakeStore';

const JSON_CONTENT_TYPE = 'application/json';
const MAX_HEARTBEAT_MS = 60_000;
const MAX_EVENT_EPOCH_LENGTH = 200;
const CONTROL_REQUEST_DEADLINE_MS = 8_000;
const REALTIME_NEGOTIATION_DEADLINE_MS = 20_000;

interface PushConnection {
  eventEpoch: string;
  heartbeatMs: number;
}

function pushConnection(result: VoiceMediaConnectResult): PushConnection | undefined {
  return typeof result.eventEpoch === 'string' &&
    result.eventEpoch.length > 0 &&
    result.eventEpoch.length <= MAX_EVENT_EPOCH_LENGTH &&
    Number.isSafeInteger(result.heartbeatMs) &&
    (result.heartbeatMs ?? 0) > 0 &&
    (result.heartbeatMs ?? 0) <= MAX_HEARTBEAT_MS
    ? { eventEpoch: result.eventEpoch, heartbeatMs: result.heartbeatMs as number }
    : undefined;
}

/**
 * The message a declared call reported.
 *
 * `status: 0` is the one case the transport never answered at all, which the
 * hand-built `fetch` used to surface as the thrown network error. The client
 * catches that and reports it as a status, so the status is what is said.
 */
function resultError(result: Extract<ApiResult<unknown>, { ok: false }>): Error {
  // The status travels with the error: a 409 means another client owns the media, which the
  // client treats differently from a failure, and matching on message text was fragile.
  return Object.assign(
    new Error(result.error === '' ? `Voice media request failed with status ${String(result.status)}.` : result.error),
    { status: result.status, conflict: result.data },
  );
}

function connectedResult(result: ApiResult<VoiceMediaConnectResponse>): VoiceMediaConnectResult {
  if (!result.ok) throw resultError(result);
  // Reuse the client's bounded conflict recovery without emitting an HTTP error for normal standby.
  if ('standby' in result.data)
    throw Object.assign(new Error('Another client owns voice media for this session.'), {
      status: 409,
      standby: true,
      conflict: result.data.conflict,
    });
  return result.data;
}

async function responseError(response: Response): Promise<Error> {
  let message = `Voice media request failed with status ${String(response.status)}.`;
  let conflict: unknown;
  try {
    const body: unknown = await response.json();
    conflict = body;
    if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') {
      message = body.error;
    }
  } catch {
    // A response without JSON still carries its HTTP status above.
  }
  return Object.assign(new Error(message), { status: response.status, conflict });
}

function jsonBody(value: object): RequestInit {
  return { method: 'POST', headers: { 'content-type': JSON_CONTENT_TYPE }, body: JSON.stringify(value) };
}

function route(path: string, query: Record<string, string | number | undefined> = {}): string {
  const url = new URL(path, 'http://po.local');
  for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, String(value));
  return `${url.pathname}${url.search}`;
}

interface RelayBinding {
  id: string;
  connectionId: string;
  expiresAt: number;
}

export class BrowserVoiceMediaTransport implements ContactAwareMediaTransport {
  private push: PushConnection | undefined;
  private controlLocation: 'local' | 'remote' | undefined;
  private mediaConnectionId?: string;
  private issuedLease = false;
  private binding?: RelayBinding;
  private renewal?: Promise<void>;
  private attempt = 0;
  private negotiated?: VoiceMediaConnectResult['capabilities'];

  /** A null session binds the single host-global companion, never a Pi agent session. */
  public constructor(
    private readonly sessionId: string | null,
    private claimForActivation = false,
    private takeoverGeneration?: number,
    private readonly onRelay?: (binding: RelayBinding | undefined) => void,
  ) {}

  /**
   * This session's `voice-media` mount, resolved per call.
   *
   * Not cached: the address is read through the host's session-to-workspace
   * binding, and a held client would outlive a rebinding.
   */
  private media(): ReturnType<typeof voiceMedia.session> {
    if (this.sessionId === null) throw new Error('PCM routes are session-scoped, not global live media.');
    return voiceMedia.session(this.sessionId);
  }

  private remote(): boolean {
    return (
      this.sessionId !== null &&
      /^peer\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(this.sessionId)
    );
  }

  private async issueBinding(connectionId: string, attempt: number, previous?: RelayBinding): Promise<RelayBinding> {
    const issued = await voice.host.relayBinding({
      body: { target: this.sessionId, connectionId, ...(previous ? { renewBinding: previous.id } : {}) },
    });
    if (!issued.ok) throw resultError(issued);
    const { binding, expiresAt } = issued.data;
    if (
      typeof binding !== 'string' ||
      !binding ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() ||
      this.attempt !== attempt ||
      this.binding !== previous
    )
      throw new Error('Paired Voice media binding is invalid.');
    this.binding = { id: binding, connectionId, expiresAt };
    if (previous) this.onRelay?.(this.binding);
    return this.binding;
  }

  public async rebind(): Promise<void> {
    if (!this.remote()) return;
    const binding = this.binding;
    if (!binding || !this.controlLocation) throw new Error('Voice media client is not connected.');
    if (!this.renewal) {
      const attempt = this.attempt;
      this.renewal = this.issueBinding(binding.connectionId, attempt, binding)
        .then(() => undefined)
        .finally(() => {
          if (this.attempt === attempt) this.renewal = undefined;
        });
    }
    return this.renewal;
  }

  private async fetch(path: string, directUrl: string, init: RequestInit = {}): Promise<Response> {
    if (!this.remote()) return browserTransport.fetch(directUrl, init);
    const attempt = this.attempt;
    const headers = new Headers(init.headers);
    const origin = poClientMetadataFrom({ header: clientMetadata() });
    if (origin.status === 'ok') headers.set(PO_CLIENT_METADATA_HEADER, encodePoClientMetadata(origin.metadata));
    const request = new Request(new URL(path, 'http://po.local'), { ...init, headers });
    const bytes = new Uint8Array(await request.arrayBuffer());
    const requestUrl = new URL(request.url);
    let connectionId = requestUrl.searchParams.get('connectionId') ?? undefined;
    if (!connectionId && bytes.byteLength > 0) {
      try {
        const value = JSON.parse(new TextDecoder().decode(bytes)) as { connectionId?: unknown };
        if (typeof value.connectionId === 'string') connectionId = value.connectionId;
      } catch {
        connectionId = undefined;
      }
    }
    if (!connectionId) throw new Error('Paired Voice request has no connection binding.');
    // The nonce handle authorizes only its initial connect, never media or a failed promotion.
    if (path !== VOICE_MEDIA_ROUTES.clientConnect && connectionId !== this.mediaConnectionId)
      throw new Error('Voice media registration changed.');
    if (!this.binding || this.binding.connectionId !== connectionId)
      throw new Error('Voice media registration changed.');
    if (this.binding.expiresAt <= Date.now() + CONTROL_REQUEST_DEADLINE_MS) await this.rebind();
    init.signal?.throwIfAborted();
    const binding = this.binding;
    if (attempt !== this.attempt || !binding || binding.connectionId !== connectionId)
      throw new Error('Voice media registration changed.');
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const result = await voice.host.relay({
      signal: init.signal ?? undefined,
      query: { binding: binding.id },
      body: {
        targetSessionId: '',
        method: request.method === 'GET' ? 'GET' : 'POST',
        path,
        headers: [...request.headers.entries()],
        body: btoa(binary),
      },
    });
    if (!result.ok) throw resultError(result);
    if (attempt !== this.attempt) throw new Error('Voice media registration changed.');
    init.signal?.throwIfAborted();
    const envelope = result.data;
    if (!Number.isSafeInteger(envelope.status) || !Array.isArray(envelope.headers) || typeof envelope.body !== 'string')
      throw new Error('Paired Voice relay response is invalid.');
    if (path === VOICE_MEDIA_ROUTES.clientConnect && envelope.relayBinding) {
      const promoted = envelope.relayBinding;
      if (
        this.binding !== binding ||
        promoted.id !== binding.id ||
        typeof promoted.connectionId !== 'string' ||
        !promoted.connectionId ||
        !Number.isSafeInteger(promoted.expiresAt) ||
        promoted.expiresAt <= Date.now()
      )
        throw new Error('Voice media promotion failed.');
      this.binding = promoted;
    }
    const decoded = atob(envelope.body);
    const body = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
    return new Response(body.byteLength === 0 ? null : body, {
      status: envelope.status,
      headers: envelope.headers,
    });
  }

  private async remoteResult<T>(path: string, directUrl: string, init: RequestInit): Promise<ApiResult<T>> {
    const response = await this.fetch(path, directUrl, init);
    let data: unknown;
    try {
      data = response.status === 204 ? undefined : await response.json();
    } catch {
      data = undefined;
    }
    if (response.ok) return { ok: true, status: response.status, data: data as T, response };
    return {
      ok: false,
      status: response.status,
      error:
        typeof data === 'object' && data !== null && 'error' in data && typeof data.error === 'string'
          ? data.error
          : `Voice media request failed with status ${String(response.status)}.`,
      data,
      response,
    };
  }

  private resetConnection(): void {
    ++this.attempt;
    this.push = undefined;
    this.controlLocation = undefined;
    this.mediaConnectionId = undefined;
    this.binding = undefined;
    this.renewal = undefined;
    this.negotiated = undefined;
  }

  public async connect(
    clientId: string,
    connectionId: string,
    capabilities: VoiceMediaCapabilities,
  ): Promise<VoiceMediaConnectResult> {
    this.resetConnection();
    const attempt = this.attempt;
    const controlLocation = browserTransport.active() ? 'remote' : 'local';
    const claimForActivation = this.claimForActivation;
    this.claimForActivation = false;
    const takeoverGeneration = this.takeoverGeneration;
    this.takeoverGeneration = undefined;
    const bootstrap = this.remote() ? await this.issueBinding(connectionId, attempt) : undefined;
    const result = await this.declareClient(
      clientId,
      connectionId,
      capabilities,
      controlLocation,
      claimForActivation,
      takeoverGeneration,
    );
    const connected = connectedResult(result);
    if (this.attempt !== attempt) throw new Error('Voice media registration changed.');
    const binding = this.binding;
    if (bootstrap && (!binding || binding === bootstrap || binding.connectionId !== connected.mediaConnectionId))
      throw new Error('Voice media promotion failed.');
    this.mediaConnectionId = connected.mediaConnectionId ?? connectionId;
    this.issuedLease = !!connected.mediaConnectionId;
    this.negotiated = connected.capabilities;
    this.controlLocation = controlLocation;
    if (binding) this.onRelay?.(binding);
    // Global media has no session-addressed wake channel; use authenticated bounded HTTP polling.
    this.push = this.sessionId === null ? undefined : pushConnection(connected);
    return connected;
  }

  public async refreshCapabilities(
    clientId: string,
    connectionId: string,
    capabilities: VoiceMediaCapabilities,
  ): Promise<void> {
    const controlLocation = this.controlLocation;
    if (controlLocation === undefined) throw new Error('Voice media client is not connected.');
    const claimForActivation = this.claimForActivation;
    this.claimForActivation = false;
    if (this.mediaConnectionId && this.mediaConnectionId !== connectionId)
      throw new Error('Voice media registration changed.');
    const result = await this.declareClient(
      clientId,
      connectionId,
      capabilities,
      controlLocation,
      claimForActivation,
      undefined,
      this.issuedLease,
    );
    connectedResult(result);
  }

  public async disconnect(clientId: string, connectionId: string): Promise<void> {
    if (this.mediaConnectionId && this.mediaConnectionId !== connectionId) return;
    const attempt = this.attempt;
    try {
      const body = { clientId, connectionId };
      const result =
        this.sessionId === null
          ? await voiceMedia.host.clientDisconnect({ body })
          : this.remote()
            ? await this.remoteResult(VOICE_MEDIA_ROUTES.clientDisconnect, '', jsonBody(body))
            : await this.media().clientDisconnect({ body });
      if (!result.ok && result.status !== 409) throw resultError(result);
    } finally {
      if (attempt === this.attempt) {
        this.resetConnection();
        this.onRelay?.(undefined);
      }
    }
  }

  public readonly control: VoiceWebControlSender = async (input, version) => {
    if (this.remote() || this.sessionId === null) throw new Error('Voice session control unavailable.');
    if (version === 2 && !this.negotiated?.controlV2) throw new Error('Voice control not negotiated.');
    const attempt = this.attempt;
    const url = voice.session(this.sessionId).control.url();
    return boundedControlRequest(
      url,
      {
        ...jsonBody(input),
        headers: { 'content-type': JSON_CONTENT_TYPE, 'x-po-voice-control-version': String(version) },
      },
      CONTROL_REQUEST_DEADLINE_MS,
      async (response) => {
        if (!response.ok) throw await responseError(response);
        const result = (await response.json()) as VoiceWebControlResult;
        if (attempt !== this.attempt) throw new Error('Voice media registration changed.');
        if (version === 2 && !result.capabilities?.controlV2) throw new Error('Voice control V2 response is invalid.');
        return result;
      },
      undefined,
      (path, init) => browserTransport.fetch(path, init),
    );
  };

  public async recoverRelease(
    _clientId: string,
    connectionId: string,
    input: Parameters<NonNullable<ContactAwareMediaTransport['recoverRelease']>>[2],
  ): Promise<void> {
    if (this.mediaConnectionId !== connectionId || !this.negotiated?.releaseRecovery)
      throw new Error('Voice release recovery unavailable.');
    const result = await this.control(input, 2);
    if (
      !result.obligations ||
      result.obligations.some(
        (row) => row.retirementGeneration === input.retirementGeneration && row.obligations.includes(input.obligation),
      )
    )
      throw new Error('Voice release remains unconfirmed.');
  }

  private async acknowledge(path: string, directUrl: string, body: object, connectionId?: string): Promise<void> {
    if (this.remote() && !connectionId) throw new Error('Voice media client is not connected.');
    await boundedControlRequest(
      directUrl,
      jsonBody(body),
      CONTROL_REQUEST_DEADLINE_MS,
      async (response) => {
        if (response.status !== 204) throw await responseError(response);
      },
      undefined,
      (_url, init) => this.fetch(route(path, { connectionId }), directUrl, init),
    );
  }

  public deviceReleased(_clientId: string, connectionId: string, proof: VoiceDeviceRelease): Promise<void> {
    const url = this.remote()
      ? ''
      : (this.sessionId === null ? voiceMedia.host : this.media()).clientDeviceReleased.url();
    return this.acknowledge(VOICE_MEDIA_ROUTES.clientDeviceReleased, url, proof, connectionId);
  }

  public dictationAck(ack: VoiceDictationAck): Promise<void> {
    const url = this.remote() ? '' : this.media().clientDictationAck.url();
    return this.acknowledge(VOICE_MEDIA_ROUTES.clientDictationAck, url, ack, this.mediaConnectionId);
  }

  public async nextEvent(
    clientId: string,
    connectionId: string,
    after: number,
    signal: AbortSignal,
    onHostContact?: () => void,
  ): Promise<VoiceMediaClientEvent | undefined> {
    const push = this.push;
    const sessionId = this.sessionId;
    if (push === undefined || sessionId === null) {
      const event = await this.fetchEvent(clientId, connectionId, after, signal, false);
      if (!signal.aborted) onHostContact?.();
      return event;
    }
    while (!signal.aborted) {
      const channelWake = await waitForVoiceMediaWake(sessionId, push.eventEpoch, after, push.heartbeatMs, signal);
      if (signal.aborted) return undefined;
      const wake = channelWake ?? (await this.heartbeat(clientId, connectionId));
      if (wake.eventEpoch !== push.eventEpoch) throw new Error('Voice media broker changed.');
      if (signal.aborted) return undefined;
      if (!channelWake) onHostContact?.();
      if (wake.sequence <= after) continue;
      const event = await this.fetchEvent(clientId, connectionId, after, signal, true);
      if (event === undefined) throw new Error('Voice media wake could not be resolved.');
      return event;
    }
    return undefined;
  }

  private declareClient(
    clientId: string,
    connectionId: string,
    capabilities: VoiceMediaCapabilities,
    controlLocation: 'local' | 'remote',
    claimForActivation = false,
    takeoverGeneration?: number,
    refresh = false,
  ): Promise<ApiResult<VoiceMediaConnectResponse>> {
    const body = {
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      clientId,
      connectionId,
      clientKind: 'browser' as const,
      controlLocation,
      capabilities,
      acceptStandby: true,
      ...(claimForActivation ? { claimForActivation: true } : {}),
      ...(takeoverGeneration === undefined ? {} : { takeoverGeneration }),
    };
    if (refresh) {
      const direct =
        this.sessionId === null
          ? voiceMedia.host.clientConnect.url()
          : this.remote()
            ? ''
            : this.media().clientConnect.url();
      const query = '?refreshCapabilities=true';
      return this.remoteResult(VOICE_MEDIA_ROUTES.clientConnect + query, direct + query, jsonBody(body));
    }
    return this.sessionId === null
      ? voiceMedia.host.clientConnect({ body })
      : this.remote()
        ? this.remoteResult(VOICE_MEDIA_ROUTES.clientConnect, '', jsonBody(body))
        : this.media().clientConnect({ body });
  }

  private async fetchEvent(
    clientId: string,
    connectionId: string,
    after: number,
    signal: AbortSignal,
    nonblocking: boolean,
  ): Promise<VoiceMediaClientEvent | undefined> {
    const path = route(VOICE_MEDIA_ROUTES.clientEvents, {
      clientId,
      connectionId,
      after,
      ...(nonblocking ? { wait: VOICE_MEDIA_EVENT_WAIT_NONE } : {}),
    });
    const query = { clientId, connectionId, after, ...(nonblocking ? { wait: VOICE_MEDIA_EVENT_WAIT_NONE } : {}) };
    const directUrl =
      this.sessionId === null
        ? voiceMedia.host.clientEvents.url({ query })
        : this.remote()
          ? ''
          : this.media().clientEvents.url({ query });
    return boundedControlRequest(
      directUrl,
      {},
      CONTROL_REQUEST_DEADLINE_MS,
      async (response) => {
        if (response.status === 204) return undefined;
        if (!response.ok) throw await responseError(response);
        return (await response.json()) as VoiceMediaClientEvent;
      },
      signal,
      (_input, init) => this.fetch(path, directUrl, init),
    );
  }

  private heartbeat(clientId: string, connectionId: string): Promise<VoiceMediaWake> {
    const path = VOICE_MEDIA_ROUTES.clientHeartbeat;
    const directUrl =
      this.sessionId === null
        ? voiceMedia.host.clientHeartbeat.url()
        : this.remote()
          ? ''
          : this.media().clientHeartbeat.url();
    return boundedControlRequest(
      directUrl,
      jsonBody({ clientId, connectionId }),
      CONTROL_REQUEST_DEADLINE_MS,
      async (response) => {
        if (!response.ok) throw await responseError(response);
        const wake = parseVoiceMediaWakePayload(await response.json());
        if (wake === null) throw new Error('Voice media heartbeat response is invalid.');
        return wake;
      },
      undefined,
      (_input, init) => this.fetch(path, directUrl, init),
    );
  }

  public async sendAudio(
    clientId: string,
    connectionId: string,
    captureId: string,
    pcm: Uint8Array,
    activity?: VoiceMediaCaptureActivity,
  ): Promise<void> {
    const query = { clientId, connectionId, captureId };
    const headers = {
      'content-type': VOICE_MEDIA_CONTENT_TYPE,
      ...(activity === undefined
        ? {}
        : {
            [VOICE_MEDIA_ACTIVITY_STATE_HEADER]: activity.state,
            [VOICE_MEDIA_ACTIVITY_LEVEL_HEADER]: String(activity.levelDbfs),
            [VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER]: String(activity.elapsedMs),
            ...(activity.epoch === undefined ? {} : { [VOICE_MEDIA_ACTIVITY_EPOCH_HEADER]: String(activity.epoch) }),
            ...(activity.classifiedSpeechMs === undefined
              ? {}
              : { [VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER]: String(activity.classifiedSpeechMs) }),
            ...(activity.echoDiscriminatedSpeechMs === undefined
              ? {}
              : { [VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER]: String(activity.echoDiscriminatedSpeechMs) }),
          }),
    };
    const body = new Blob([new Uint8Array(pcm)], { type: VOICE_MEDIA_CONTENT_TYPE });
    const result = this.remote()
      ? await this.remoteResult(route(VOICE_MEDIA_ROUTES.clientAudio, query), '', { method: 'POST', headers, body })
      : await this.media().clientAudio({ query, headers, body });
    if (!result.ok) throw resultError(result);
  }

  public async captureStopped(
    clientId: string,
    connectionId: string,
    captureId: string,
    error?: string,
  ): Promise<void> {
    const body = { clientId, connectionId, captureId, ...(error === undefined ? {} : { error }) };
    const result = this.remote()
      ? await this.remoteResult(VOICE_MEDIA_ROUTES.clientCaptureStopped, '', jsonBody(body))
      : await this.media().clientCaptureStopped({ body });
    if (!result.ok) throw resultError(result);
  }

  /**
   * Polls the streamed playback bytes.
   *
   * Addressed through the declaration but fetched directly, because the answer
   * is PCM rather than JSON: the call surface buffers and parses a body before
   * it returns, so `result.response` reaches this route with its body already
   * consumed. `url()` exists for exactly this.
   */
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
    const path = route(VOICE_MEDIA_ROUTES.clientPlaybackAudio, { clientId, connectionId, playbackId });
    const url = this.remote()
      ? ''
      : this.media().clientPlaybackAudio.url({ query: { clientId, connectionId, playbackId } });
    return readVoicePlaybackStream(signal, () => this.fetch(path, url, { signal }), 0, responseError);
  }

  public async playbackFinished(
    clientId: string,
    connectionId: string,
    result: VoiceMediaPlaybackResult,
  ): Promise<void> {
    const body = { clientId, connectionId, ...result };
    const answer = this.remote()
      ? await this.remoteResult(VOICE_MEDIA_ROUTES.clientPlaybackResult, '', jsonBody(body))
      : await this.media().clientPlaybackResult({ body });
    if (!answer.ok) throw resultError(answer);
  }

  public async realtimeNegotiate(
    clientId: string,
    connectionId: string,
    activationId: string,
    sdp: string,
    signal: AbortSignal,
    binding?: RealtimeBinding,
  ): Promise<string> {
    const path = REALTIME_ROUTES.clientNegotiate;
    const directUrl =
      this.sessionId === null
        ? voiceMedia.host.realtimeNegotiate.url()
        : this.remote()
          ? ''
          : this.media().realtimeNegotiate.url();
    return boundedControlRequest(
      directUrl,
      jsonBody({ clientId, connectionId, activationId, ...binding, sdp }),
      REALTIME_NEGOTIATION_DEADLINE_MS,
      async (response) => {
        if (!response.ok) throw await responseError(response);
        const body: unknown = await response.json();
        if (typeof body !== 'object' || body === null || typeof (body as { sdp?: unknown }).sdp !== 'string')
          throw new Error('Realtime negotiation response is invalid.');
        return (body as { sdp: string }).sdp;
      },
      signal,
      (_input, init) => this.fetch(path, directUrl, init),
    );
  }

  public async realtimeEvent(
    clientId: string,
    connectionId: string,
    activationId: string,
    event: string,
    binding?: RealtimeBinding,
  ): Promise<void> {
    const directUrl =
      this.sessionId === null
        ? voiceMedia.host.realtimeEvent.url()
        : this.remote()
          ? ''
          : this.media().realtimeEvent.url();
    await this.postRealtime(REALTIME_ROUTES.clientEvent, directUrl, {
      clientId,
      connectionId,
      activationId,
      ...binding,
      event,
    });
  }

  public async realtimeState(
    clientId: string,
    connectionId: string,
    activationId: string,
    state: RealtimeBrowserState,
    binding?: RealtimeBinding,
  ): Promise<void> {
    const directUrl =
      this.sessionId === null
        ? voiceMedia.host.realtimeState.url()
        : this.remote()
          ? ''
          : this.media().realtimeState.url();
    await this.postRealtime(REALTIME_ROUTES.clientState, directUrl, {
      clientId,
      connectionId,
      activationId,
      ...binding,
      state,
    });
  }

  private postRealtime(path: string, directUrl: string, body: object): Promise<void> {
    return boundedControlRequest(
      directUrl,
      jsonBody(body),
      CONTROL_REQUEST_DEADLINE_MS,
      async (response) => {
        if (!response.ok) throw await responseError(response);
      },
      undefined,
      (_input, init) => this.fetch(path, directUrl, init),
    );
  }
}
