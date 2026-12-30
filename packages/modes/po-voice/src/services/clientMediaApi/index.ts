import {
  PO_CLIENT_METADATA_HEADER,
  poClientMetadataFrom,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import type { PoDirectEventBus, PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { HostMediaReleaseStore } from '@agimon-ai/po-core/serverPlugin';
import { Context, Deferred, Effect, type Path, Semaphore } from 'effect';

import { voiceBoundaryFailure, VoiceRefusal } from '../../dataTypes/voiceBoundaryFailure';
import { VoiceMediaRequestError } from '../../dataTypes/voiceServiceErrors';
import { voiceControlCapabilities } from '../../schemas/voiceControl';
import type { RealtimeHost } from '../../services/realtimeHost';
import { RealtimeMediaBroker } from '../../services/realtimeMediaBroker';
import type { IVoiceMediaHostConnection } from '../../types';
import {
  VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER,
  VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER,
  VOICE_MEDIA_ACTIVITY_EPOCH_HEADER,
  VOICE_MEDIA_ACTIVITY_LEVEL_HEADER,
  VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER,
  VOICE_MEDIA_ACTIVITY_STATE_HEADER,
  VOICE_MEDIA_API_BASE_PATH,
  VOICE_MEDIA_BITS_PER_SAMPLE,
  type VoiceMediaCaptureActivity,
  type VoiceMediaCaptureConfiguration,
  type VoiceMediaClientEvent,
  type VoiceMediaConnectRequest,
  VOICE_MEDIA_EVENT_WAIT_NONE,
  VOICE_MEDIA_HEARTBEAT_MS,
  type VoiceMediaPlaybackDelivery,
  type VoiceMediaPlaybackOutcome,
  type VoiceMediaPlaybackResult,
  VOICE_MEDIA_PLAYBACK_STATE_HEADER,
  type VoiceMediaWake,
  VOICE_MEDIA_WAKE_TYPE,
  VOICE_MEDIA_CHANNELS,
  VOICE_MEDIA_CONTENT_TYPE,
  VOICE_MEDIA_PROTOCOL_VERSION,
  VOICE_MEDIA_ROUTES,
  VOICE_MEDIA_SAMPLE_RATE,
  type VoiceSessionOwner,
  type VoiceOwnershipConflict,
} from '../../types/clientMedia';
import {
  REALTIME_LIMITS,
  REALTIME_ROUTES,
  type RealtimeBrowserState,
  type RealtimeProvider,
} from '../../types/realtime';
import {
  VOICE_OWNERSHIP_COMMAND_TIMEOUT_MS,
  VOICE_OWNERSHIP_FRAME_TYPE,
  VOICE_OWNERSHIP_LEASE_MS,
  VOICE_OWNERSHIP_ROUTES,
  parseVoiceOwnershipCommand,
  parseVoiceOwnershipSessionSnapshot,
  type VoiceOwnershipAcknowledgement,
  type VoiceOwnershipCommand,
  type VoiceOwnershipSessionSnapshot,
} from '../../types/voiceOwnership';
import { recordVoiceEvent, recordVoiceStage, type AutonomousVoiceTelemetrySink } from '../autonomousVoiceTelemetry';
import type { RealtimeRuntimeOptions } from '../realtimeRuntime';
import type { RealtimeSession } from '../realtimeSession';
import { copyAudio } from '../voiceBytes';
import { allocateAudio } from '../voiceBytes/sync';
import type { VoiceSessionOwners } from '../voiceSessionOwners';
import { defaultRealtimeProvider } from './sync';

const CLIENT_LEASE_MS = 15_000;
const CLIENT_CONNECT_WAIT_MS = 10_000;
const EVENT_WAIT_MS = 5_000;
const AUDIO_WAIT_MS = 500;
const MAX_AUDIO_CHUNK_BYTES = 64 * 1024;
const MAX_QUEUED_AUDIO_BYTES = 2 * 1024 * 1024;
const MAX_PLAYBACK_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_EVENT_HISTORY = 64;
const MAX_IDENTIFIER_LENGTH = 200;

interface MediaAcquisition {
  sessionId: string;
  retirementGeneration: number;
  provenance: PoHubMediaRegistration;
  negotiated: boolean;
  retiring: boolean;
  live: boolean;
  peerClose: boolean;
  fencing?: Promise<void>;
  released: Deferred.Deferred<void>;
}

function issueAcquisitionToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface ClientLease {
  outputSuppression: boolean;
  terminalDeviceRelease: boolean;
  registration?: PoHubMediaRegistration;
  endedBy?: 'displaced' | 'disconnect' | 'expired' | 'registration_changed';
  current?: () => boolean;
  id: string;
  connectionId: string;
  kind: VoiceMediaConnectRequest['clientKind'];
  metadata: PoClientMetadata & { instanceId: string };
  capture: boolean;
  playback: boolean;
  captureActivity: boolean;
  autonomousOrchestration: boolean;
  playbackDucking: boolean;
  controlLocation: VoiceMediaConnectRequest['controlLocation'];
  lastSeenAt: number;
  realtime: boolean;
}

type CaptureState = 'active' | 'stopping' | 'stopped' | 'aborted' | 'failed';

interface QueuedAudioBatch {
  pcm: Uint8Array;
  activity?: VoiceMediaCaptureActivity;
}

interface HostedCapture {
  uploads: PcmUploads;
  id: string;
  state: CaptureState;
  batches: QueuedAudioBatch[];
  queuedBytes: number;
  configuration: VoiceMediaCaptureConfiguration;
  lastActivity?: VoiceMediaCaptureActivity;
  lastEchoSpeechEpoch?: number;
  lastEchoSpeechMs?: number;
  error?: string;
}

interface HostedPlayback {
  startedAt: number;
  correlation: ReturnType<typeof crypto.randomUUID>;
  received?: boolean;
  dispatched?: boolean;
  uploads: PcmUploads;
  id: string;
  delivery: VoiceMediaPlaybackDelivery;
  audioChunks: Uint8Array[];
  audioBytes: number;
  audioSealed: boolean;
  audioError?: string;
  result?: VoiceMediaPlaybackResult;
}

type UnsequencedEvent<Event extends VoiceMediaClientEvent> = Event extends VoiceMediaClientEvent
  ? Omit<Event, 'sequence'>
  : never;

export interface VoiceMediaApiOptions {
  roleSignal?: () => AbortSignal;
  mediaRelease?: HostMediaReleaseStore;
  /** Mounted routes require a live host registration on every client request. */
  requireRegistration?: boolean;
  internalToken?: string;
  hubToken?: string;
  now?: () => number;
  clientConnectWaitMs?: number;
  eventEpoch?: string;
  directEvents?: PoDirectEventBus;
  ownershipCommandTimeoutMs?: number;
  mediaArbitration?: PoApiContext['mediaArbitration'];
  sessionId?: string;
  /** A global companion binds media to its browser lease, not an agent session. */
  globalLive?: { ready(): boolean; workSessionId?(): string | null; replacing?(): Promise<void> | undefined };
  realtimeProvider?: RealtimeProvider;
  resolveDeviceName?: (deviceId: string) => Promise<string | undefined>;
  sessionOwners?: VoiceSessionOwners;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
}

export function parseVoiceMediaRegistration(value: unknown): PoHubMediaRegistration | undefined {
  if (!isRecord(value)) return undefined;
  const {
    registrationId,
    registrationGeneration,
    verifiedPrincipal,
    originHostId,
    logicalDeviceId,
    instanceId,
    hubConnectionId,
    mediaConnectionId,
  } = value;
  if (
    !validId(registrationId) ||
    typeof registrationGeneration !== 'number' ||
    !Number.isSafeInteger(registrationGeneration) ||
    registrationGeneration < 1 ||
    typeof verifiedPrincipal !== 'string' ||
    !verifiedPrincipal ||
    !validId(originHostId) ||
    !validId(logicalDeviceId) ||
    !validId(instanceId) ||
    !validId(hubConnectionId) ||
    !validId(mediaConnectionId) ||
    hubConnectionId === mediaConnectionId
  )
    return undefined;
  return {
    registrationId,
    registrationGeneration,
    verifiedPrincipal,
    originHostId,
    logicalDeviceId,
    instanceId,
    hubConnectionId,
    mediaConnectionId,
  };
}

type MediaTransport = Parameters<PoApiHandler['fetch']>[2];

/** Resolve only through the admitted host transport, never from client-supplied headers. */
export function voiceMediaRegistration(
  request: Pick<Request, 'headers'>,
  transport?: MediaTransport,
): PoHubMediaRegistration | undefined {
  const client = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
  if (client.status !== 'ok' || !client.metadata.instanceId) return undefined;
  return resolveRegistration(client.metadata, transport);
}

function resolveRegistration(
  metadata: PoClientMetadata,
  transport: MediaTransport,
  rotate = false,
): PoHubMediaRegistration | undefined {
  // Validate without cloning: only the original host object carries admission authority.
  const registration = transport?.resolveMediaRegistration?.(metadata, rotate);
  return registration &&
    parseVoiceMediaRegistration(registration) &&
    registration.logicalDeviceId === metadata.deviceId &&
    registration.instanceId === metadata.instanceId
    ? registration
    : undefined;
}

function ownerScope(registration?: PoHubMediaRegistration): string | undefined {
  return registration && JSON.stringify([registration.verifiedPrincipal, registration.originHostId]);
}

function hostErrorResponse(error: unknown): Response {
  return errorResponse(
    error instanceof Error ? error.message : 'Voice media failed.',
    error instanceof VoiceMediaRequestError ? error.status : 503,
  );
}

function errorResponse(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function boundedRealtimeJson(request: Request): Promise<Record<string, unknown> | undefined> {
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > 262_144) return undefined;
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function jsonRecord(request: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = await request.json();
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function playbackOutcome(value: unknown): VoiceMediaPlaybackOutcome | undefined {
  if (value === 'completed' || value === 'stopped' || value === 'aborted' || value === 'failed') return value;
  return undefined;
}

function activityOrder(state: VoiceMediaCaptureActivity['state']): number {
  return state === 'listening' ? 0 : state === 'speech' ? 1 : 2;
}

function captureActivity(request: Request): VoiceMediaCaptureActivity | undefined | null {
  const state = request.headers.get(VOICE_MEDIA_ACTIVITY_STATE_HEADER);
  const level = request.headers.get(VOICE_MEDIA_ACTIVITY_LEVEL_HEADER);
  const elapsed = request.headers.get(VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER);
  const epoch = request.headers.get(VOICE_MEDIA_ACTIVITY_EPOCH_HEADER);
  const speechMs = request.headers.get(VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER);
  const echoSpeechMs = request.headers.get(VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER);
  if (
    state === null &&
    level === null &&
    elapsed === null &&
    epoch === null &&
    speechMs === null &&
    echoSpeechMs === null
  )
    return undefined;
  const levelDbfs = Number(level);
  const elapsedMs = Number(elapsed);
  const activityEpoch = epoch === null ? undefined : Number(epoch);
  const classifiedSpeechMs = speechMs === null ? undefined : Number(speechMs);
  const echoDiscriminatedSpeechMs = echoSpeechMs === null ? undefined : Number(echoSpeechMs);
  if (
    (state !== 'listening' && state !== 'speech' && state !== 'endpoint') ||
    !Number.isFinite(levelDbfs) ||
    levelDbfs < -120 ||
    levelDbfs > 0 ||
    !Number.isSafeInteger(elapsedMs) ||
    elapsedMs < 0 ||
    (activityEpoch !== undefined && (!Number.isSafeInteger(activityEpoch) || activityEpoch < 0)) ||
    (classifiedSpeechMs !== undefined && (!Number.isSafeInteger(classifiedSpeechMs) || classifiedSpeechMs < 0)) ||
    (echoDiscriminatedSpeechMs !== undefined &&
      (!Number.isSafeInteger(echoDiscriminatedSpeechMs) ||
        echoDiscriminatedSpeechMs < 0 ||
        classifiedSpeechMs === undefined ||
        echoDiscriminatedSpeechMs > classifiedSpeechMs))
  )
    return null;
  return {
    state,
    levelDbfs,
    elapsedMs,
    ...(activityEpoch === undefined ? {} : { epoch: activityEpoch }),
    ...(classifiedSpeechMs === undefined ? {} : { classifiedSpeechMs }),
    ...(echoDiscriminatedSpeechMs === undefined ? {} : { echoDiscriminatedSpeechMs }),
  };
}

function emptyOwnershipSnapshot(): VoiceOwnershipSessionSnapshot {
  return { targets: [] };
}

function sameOwnershipCommand(
  command: VoiceOwnershipCommand,
  acknowledgement: VoiceOwnershipAcknowledgement | undefined,
): boolean {
  return acknowledgement?.commandId === command.commandId && acknowledgement.action === command.action;
}

function sameOwnershipCommands(left: VoiceOwnershipCommand, right: VoiceOwnershipCommand): boolean {
  return (
    left.commandId === right.commandId &&
    left.activationRequestId === right.activationRequestId &&
    left.commitToken === right.commitToken &&
    left.commitMode === right.commitMode &&
    left.action === right.action &&
    JSON.stringify(left.targets) === JSON.stringify(right.targets) &&
    JSON.stringify(left.devices) === JSON.stringify(right.devices) &&
    left.catalogRevision === right.catalogRevision &&
    left.revision === right.revision &&
    left.leaseId === right.leaseId &&
    left.handoffId === right.handoffId &&
    left.controllerId === right.controllerId
  );
}

interface PendingOwnershipCommand {
  command: VoiceOwnershipCommand;
  completion: Promise<VoiceOwnershipAcknowledgement>;
  acknowledgement: Deferred.Deferred<VoiceOwnershipAcknowledgement, Error>;
}

// The broker also serves standalone HTTP consumers. Each request owns its dependency-free program.
const runRequest = Effect.runPromiseWith(Context.empty());

const readPcm = Effect.fnUntraced(function* (request: Request, limit: number) {
  if (!request.body) return new Uint8Array(0);
  let drained = false;
  const reader = yield* Effect.acquireRelease(
    Effect.sync(() => request.body!.getReader()),
    (reader) =>
      Effect.sync(() => {
        // A hostile source can also stall cancel(). Initiate cancellation without waiting for it.
        if (!drained) void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
  if (Number(request.headers.get('content-length')) > limit) return undefined;
  let size = 0;
  let pcm: Uint8Array | undefined;
  while (true) {
    const chunk = yield* Effect.tryPromise({ try: () => reader.read(), catch: voiceBoundaryFailure });
    if (chunk.done) {
      drained = true;
      return pcm?.byteLength === size ? pcm : (pcm?.slice(0, size) ?? new Uint8Array(0));
    }
    if (size + chunk.value.byteLength > limit) return undefined;
    if (!pcm) pcm = new Uint8Array(chunk.value);
    else {
      if (size + chunk.value.byteLength > pcm.byteLength) {
        const buffer = new Uint8Array(limit);
        buffer.set(pcm);
        pcm = buffer;
      }
      pcm.set(chunk.value, size);
    }
    size += chunk.value.byteLength;
  }
}, Effect.scoped);

// Reserve before waiting: even an undeclared, stalled request occupies a chunk slot.
// The permit spans both reading and publication, so a later body cannot overtake it.
class PcmUploads {
  private readonly order = Semaphore.makeUnsafe(1);
  private readonly lifetime = new AbortController();
  private reserved = 0;
  get busy(): boolean {
    return this.reserved !== 0;
  }
  close(): void {
    this.lifetime.abort();
  }
  async accept(
    request: Request,
    remaining: number,
    overflow: () => Response,
    commit: (pcm: Uint8Array) => Response,
  ): Promise<Response> {
    const limit = Math.min(MAX_AUDIO_CHUNK_BYTES, remaining - this.reserved);
    const signal = AbortSignal.any([request.signal, this.lifetime.signal]);
    const cancelled = () => errorResponse('Voice audio upload cancelled.', 409);
    try {
      if (limit <= 0) return overflow();
      this.reserved += limit;
      return await runRequest(
        this.order.withPermit(
          readPcm(request, limit).pipe(
            Effect.map((pcm) => {
              if (signal.aborted) return cancelled();
              if (!pcm)
                return limit < MAX_AUDIO_CHUNK_BYTES
                  ? overflow()
                  : errorResponse('Voice audio chunk is too large.', 413);
              return commit(pcm);
            }),
          ),
        ),
        { signal },
      );
    } catch (error) {
      if (signal.aborted) return cancelled();
      throw error;
    } finally {
      if (limit > 0) this.reserved -= limit;
      // Overflow and interrupted permit waiters have not acquired a scoped reader.
      if (request.body && !request.bodyUsed && !request.body.locked) void request.body.cancel().catch(() => undefined);
    }
  }
}

export class VoiceMediaBroker implements PoApiHandler {
  private readonly mediaRelease?: HostMediaReleaseStore;
  private acquisition?: MediaAcquisition;
  private readonly requireRegistration: boolean;
  public get mediaRegistration(): PoHubMediaRegistration | undefined {
    const client = this.client;
    return client?.registration && this.matchesClient(client.id, client.connectionId) ? client.registration : undefined;
  }
  private readonly now: () => number;
  private readonly internalToken: string | undefined;
  private readonly hubToken: string | undefined;
  private readonly clientConnectWaitMs: number;
  private readonly eventEpoch: string;
  private readonly directEvents: PoDirectEventBus | undefined;
  private readonly globalLive: VoiceMediaApiOptions['globalLive'];
  private readonly mediaArbitration: VoiceMediaApiOptions['mediaArbitration'];
  private readonly mediaBusy = (): boolean =>
    !this.closed &&
    (this.currentOwnershipSnapshot().registration?.active === true ||
      this.currentOwnershipSnapshot().handoff !== undefined ||
      (this.capture !== undefined && ['active', 'stopping'].includes(this.capture.state)) ||
      (this.playback !== undefined && this.playback.result === undefined) ||
      this.realtime?.active === true);
  private readonly unregisterMedia: () => void;
  private readonly ownershipCommandTimeoutMs: number;
  private minEventCursor = 0;
  private readonly retiredCallGenerations = new Set<string>();
  private readonly events: VoiceMediaClientEvent[] = [];
  private notification = Deferred.makeUnsafe<void>();
  private client: ClientLease | undefined;
  /** The device that asked for voice before any of its browsers connected, so the hub can wake that device. */
  private requestedDevice?: { requestId: string; deviceId: string; registration?: PoHubMediaRegistration };
  private get requestedRegistration(): PoHubMediaRegistration | undefined {
    const request = this.requestedDevice;
    return request && request.requestId === this.ownershipSnapshot.activation?.requestId
      ? request.registration
      : undefined;
  }
  private clientLeaseTimer: ReturnType<typeof setTimeout> | undefined;
  private capture: HostedCapture | undefined;
  private playback: HostedPlayback | undefined;
  private sequence = 0;
  private ownershipSnapshot = emptyOwnershipSnapshot();
  private ownershipSyncedAt: number | undefined;
  // A catalog refresh must not occupy the control slot. The bridge still drains one
  // command at a time, including when a control arrives during catalog delivery.
  private lastAcknowledged?: VoiceOwnershipCommand;
  private readonly ownershipSlots = new Map<'control' | 'catalog', PendingOwnershipCommand>();
  private delivering?: PendingOwnershipCommand;
  private closed = false;
  private retirement?: Promise<void>;

  public retire(): Promise<void> {
    this.failPendingPlayback('Voice media transport retiring.');
    return (this.retirement ??= Promise.resolve().then(() => this.releaseDevice()));
  }
  private realtime: RealtimeMediaBroker | undefined;
  private readonly realtimeProvider: RealtimeProvider | undefined;
  private readonly sessionId: string;
  private ownerGeneration = 0;
  private readonly displacedInstances = new Set<string>();
  private readonly resolveDeviceName: VoiceMediaApiOptions['resolveDeviceName'];
  private readonly sessionOwners: VoiceSessionOwners | undefined;
  private ownerHolder: object | undefined;

  private telemetry?: AutonomousVoiceTelemetrySink;
  public setTelemetry(sink: AutonomousVoiceTelemetrySink | undefined): void {
    this.telemetry = sink;
  }

  public constructor(options: VoiceMediaApiOptions) {
    this.roleSignal = options.roleSignal;
    this.mediaRelease = options.mediaRelease;
    this.requireRegistration = options.requireRegistration === true;
    this.internalToken = options.internalToken;
    this.realtimeProvider = options.realtimeProvider;
    this.globalLive = options.globalLive;
    this.mediaArbitration = options.mediaArbitration;
    this.resolveDeviceName = options.resolveDeviceName;
    this.sessionOwners = options.sessionOwners;
    this.sessionId = options.sessionId ?? 'voice-media';
    this.hubToken = options.hubToken;
    this.now = options.now ?? Date.now;
    this.clientConnectWaitMs = options.clientConnectWaitMs ?? CLIENT_CONNECT_WAIT_MS;
    this.eventEpoch = options.eventEpoch ?? crypto.randomUUID();
    if (!validId(this.eventEpoch)) throw new Error('Voice media event epoch is invalid.');
    this.directEvents = options.directEvents;
    this.ownershipCommandTimeoutMs = options.ownershipCommandTimeoutMs ?? VOICE_OWNERSHIP_COMMAND_TIMEOUT_MS;
    if (this.globalLive === undefined && !this.directEvents)
      throw new Error('Session voice media requires the direct event bus.');
    if (this.globalLive === undefined) {
      this.publishOwnershipSnapshot();
      this.directEvents?.publish(VOICE_MEDIA_WAKE_TYPE, this.sessionId, this.directPayload(this.currentWake()));
    }
    this.unregisterMedia =
      this.mediaArbitration?.register(this.mediaBusy, () => this.arbitrationKey()) ?? (() => undefined);
  }

  private arbitrationKey(): string | undefined {
    const client = this.client;
    const registration = client?.registration;
    return registration
      ? JSON.stringify([registration.verifiedPrincipal, registration.originHostId, registration.logicalDeviceId])
      : client?.metadata.deviceId;
  }

  private assertMediaAvailable(): void {
    const deviceId = this.arbitrationKey();
    if (!deviceId)
      throw new VoiceMediaRequestError({ message: 'Voice requires a declared client device.', status: 426 });
    if (this.mediaArbitration && !this.mediaArbitration.available(this.mediaBusy, deviceId))
      throw new VoiceMediaRequestError({ message: 'Another Voice session owns media on this device.', status: 409 });
  }

  public fetch(
    request: Request,
    _member?: Parameters<PoApiHandler['fetch']>[1],
    transport?: MediaTransport,
  ): Promise<Response> | Response {
    if (this.closed) return errorResponse('Voice media transport is closed.', 503);
    const url = new URL(request.url);
    if (
      this.retirement &&
      (request.method !== 'POST' ||
        (url.pathname !== VOICE_MEDIA_ROUTES.clientDeviceReleased && url.pathname !== REALTIME_ROUTES.clientState))
    )
      return errorResponse('Voice is retiring.', 503);
    const parsedClient = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
    const clientMetadata = parsedClient.status === 'ok' ? parsedClient.metadata : undefined;

    if (url.pathname.startsWith('/client/')) {
      if (!clientMetadata?.instanceId) return errorResponse('Update this client to use device-aware Voice.', 426);
      const registration = resolveRegistration(clientMetadata, transport);
      this.expireClientIfNeeded();
      if (
        registration &&
        request.method === 'POST' &&
        url.pathname === REALTIME_ROUTES.clientState &&
        (!this.client || this.retirement)
      ) {
        const report = this.retiringRealtimeReport();
        if (
          report &&
          report.provenance.registrationId === registration.registrationId &&
          report.provenance.registrationGeneration === registration.registrationGeneration &&
          JSON.stringify(report.provenance) === JSON.stringify(parseVoiceMediaRegistration(registration))
        )
          return boundedRealtimeJson(request).then(report.confirm);
      }
      if (this.retirement && url.pathname === REALTIME_ROUTES.clientState)
        return errorResponse('No matching retirement.', 409);
      if (registration && request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.clientDeviceReleased)
        return this.releaseReport(request, registration);
      if (
        (!registration && (this.requireRegistration || transport?.resolveMediaRegistration)) ||
        (url.pathname !== VOICE_MEDIA_ROUTES.clientConnect &&
          JSON.stringify(registration) !== JSON.stringify(this.client?.registration))
      )
        return errorResponse('Voice media registration is unavailable.', 409);
      if (
        url.pathname !== VOICE_MEDIA_ROUTES.clientConnect &&
        this.client &&
        (this.client.metadata.deviceId !== clientMetadata.deviceId ||
          this.client.metadata.instanceId !== clientMetadata.instanceId)
      )
        return errorResponse('Voice media client does not own this session.', 409);
    }
    if (url.pathname.startsWith('/host/')) {
      const authorized =
        this.internalToken !== undefined && request.headers.get('authorization') === `Bearer ${this.internalToken}`;
      if (!authorized) return errorResponse('Not found.', 404);
    }
    if (url.pathname.startsWith('/hub/')) {
      const authorized =
        this.hubToken !== undefined && request.headers.get('authorization') === `Bearer ${this.hubToken}`;
      if (!authorized) return errorResponse('Not found.', 404);
    }

    if (this.globalLive !== undefined) {
      const permitted: readonly string[] = [
        VOICE_MEDIA_ROUTES.clientConnect,
        VOICE_MEDIA_ROUTES.clientDisconnect,
        VOICE_MEDIA_ROUTES.clientHeartbeat,
        VOICE_MEDIA_ROUTES.clientEvents,
        REALTIME_ROUTES.clientNegotiate,
        REALTIME_ROUTES.clientEvent,
        REALTIME_ROUTES.clientState,
      ];
      if (!permitted.includes(url.pathname)) return errorResponse('Not found.', 404);
    }
    if (url.pathname.startsWith('/host/realtime/') || url.pathname.startsWith('/client/realtime/'))
      return this.realtimeRequest(request, url);
    if (request.method === 'POST' && url.pathname === VOICE_OWNERSHIP_ROUTES.openDaily) {
      if (!this.openDailyTarget || this.client || this.requestedDevice || this.mediaBusy())
        return errorResponse('Daily destination unavailable.', 409);
      return this.openDailyTarget().then(
        () => Response.json(this.currentOwnershipSnapshot()),
        () => errorResponse('Daily destination unavailable.', 409),
      );
    }
    if (request.method === 'GET' && url.pathname === VOICE_OWNERSHIP_ROUTES.state)
      return Response.json(this.currentOwnershipSnapshot());
    if (request.method === 'POST' && url.pathname === VOICE_OWNERSHIP_ROUTES.reject)
      return this.rejectActivation(request);
    if (request.method === 'POST' && url.pathname === VOICE_OWNERSHIP_ROUTES.command)
      return this.ownershipCommand(request);
    if (request.method === 'POST' && url.pathname === VOICE_OWNERSHIP_ROUTES.sync) return this.ownershipSync(request);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.clientConnect)
      return this.connect(request, clientMetadata!, transport);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.clientDisconnect)
      return this.disconnect(request);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.clientHeartbeat)
      return this.heartbeat(request);
    if (request.method === 'GET' && url.pathname === VOICE_MEDIA_ROUTES.clientEvents) return this.nextEvent(url);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.clientAudio)
      return this.acceptAudio(request, url);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.clientCaptureStopped)
      return this.captureStopped(request);
    if (request.method === 'GET' && url.pathname === VOICE_MEDIA_ROUTES.clientPlaybackAudio)
      return this.readPlaybackAudio(url);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.clientPlaybackResult)
      return this.playbackFinished(request);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostCaptureStart)
      return this.startCapture(request);
    if (request.method === 'GET' && url.pathname === VOICE_MEDIA_ROUTES.hostCaptureAudio) return this.readAudio(url);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostCaptureStop)
      return this.stopCapture(request, false);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostCaptureAbort)
      return this.stopCapture(request, true);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostPlaybackStart)
      return this.startPlayback(request);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostPlaybackAudio)
      return this.acceptPlaybackAudio(request, url);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostPlaybackAudioEnd)
      return this.sealPlaybackAudio(request);
    if (request.method === 'GET' && url.pathname === VOICE_MEDIA_ROUTES.hostPlaybackResult)
      return this.readPlaybackResult(url);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostPlaybackStop)
      return this.stopPlayback(request, false);
    if (request.method === 'POST' && url.pathname === VOICE_MEDIA_ROUTES.hostPlaybackAbort)
      return this.stopPlayback(request, true);
    return errorResponse('Not found.', 404);
  }

  private async realtimeRequest(request: Request, url: URL): Promise<Response> {
    const requestClient = this.client;
    const lifetime = this.clientSignal;
    const body = request.method === 'POST' ? await boundedRealtimeJson(request) : undefined;
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    const route = url.pathname;
    if (route.startsWith('/client/') && !this.matchesClient(body?.clientId, body?.connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    if (route === REALTIME_ROUTES.hostStart && request.method === 'POST') {
      if (
        !validId(body?.activationId) ||
        typeof body.instructions !== 'string' ||
        body.instructions.length > REALTIME_LIMITS.instructionsCharacters
      )
        return errorResponse('Invalid live voice activation.', 400);
      try {
        await this.startRealtime(body.activationId, body.instructions);
        return Response.json({}, { status: 201 });
      } catch (error) {
        return hostErrorResponse(error);
      }
    }
    const activationId = request.method === 'GET' ? url.searchParams.get('activationId') : body?.activationId;
    const realtime = this.realtime;
    if (!validId(activationId) || realtime?.activationId !== activationId)
      return errorResponse('Live voice activation does not own this session.', 409);
    const binding = realtime.binding;
    if (route.startsWith('/client/')) {
      const terminal =
        route === REALTIME_ROUTES.clientState &&
        isRecord(body?.state) &&
        (body.state.connection === 'closed' || body.state.connection === 'failed');
      if (
        body?.callGenerationId !== binding.callGenerationId ||
        (!terminal && this.retiredCallGenerations.has(binding.callGenerationId)) ||
        (body.protocol !== undefined && body.protocol !== binding.protocol) ||
        (body.controlTransport !== undefined && body.controlTransport !== binding.controlTransport)
      )
        return errorResponse('Live voice call no longer owns this session.', 409);
    }
    try {
      if (route === REALTIME_ROUTES.hostPoll && request.method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (!Number.isSafeInteger(after) || after < 0) return errorResponse('Invalid live event cursor.', 400);
        return Response.json(realtime.poll(after));
      }
      if (request.method !== 'POST' || body === undefined) return errorResponse('Invalid live voice request.', 400);
      if (route === REALTIME_ROUTES.hostStop) {
        const acquisition = this.acquisition;
        await realtime.closeAsync();
        if (acquisition?.live && acquisition === this.acquisition) await this.releaseDevice();
        return new Response(null, { status: 204 });
      }
      if (route === REALTIME_ROUTES.clientNegotiate) {
        if (typeof body.sdp !== 'string' || new TextEncoder().encode(body.sdp).byteLength > REALTIME_LIMITS.sdpBytes)
          return errorResponse('Invalid live SDP.', 400);
        const sdp = await realtime.negotiate(body.sdp);
        if (!this.matchesClient(body.clientId, body.connectionId) || this.realtime !== realtime)
          return errorResponse('Voice media changed.', 409);
        return Response.json({ sdp });
      }
      if (route === REALTIME_ROUTES.clientEvent) {
        if (
          typeof body.event !== 'string' ||
          new TextEncoder().encode(body.event).byteLength > REALTIME_LIMITS.eventBytes
        )
          return errorResponse('Invalid live event.', 400);
        if (!realtime.receive(body.event, requestClient?.registration?.hubConnectionId))
          return errorResponse('Untrusted live event.', 400);
        return new Response(null, { status: 204 });
      }
      if (route === REALTIME_ROUTES.clientState) {
        const state = body.state;
        if (
          !isRecord(state) ||
          !['connecting', 'connected', 'closed', 'failed'].includes(String(state.connection)) ||
          typeof state.listening !== 'boolean' ||
          typeof state.speaking !== 'boolean' ||
          typeof state.muted !== 'boolean'
        )
          return errorResponse('Invalid live media state.', 400);
        const acquisition = this.acquisition;
        realtime.updateBrowser({
          connection: state.connection as RealtimeBrowserState['connection'],
          listening: state.listening,
          speaking: state.speaking,
          muted: state.muted,
          ...(typeof state.error === 'string' ? { error: state.error.slice(0, 1024) } : {}),
        });
        if (
          acquisition?.live &&
          requestClient?.registration &&
          (state.connection === 'closed' || state.connection === 'failed') &&
          state.hardwareReleased === true
        )
          return this.confirmRelease(acquisition, requestClient.registration, state);
        return new Response(null, { status: 204 });
      }
      if (route === REALTIME_ROUTES.hostControl) {
        if (body.action !== 'mute' && body.action !== 'unmute' && body.action !== 'interrupt')
          return errorResponse('Invalid live media control.', 400);
        realtime.control(body.action);
        return new Response(null, { status: 204 });
      }
      if (route === REALTIME_ROUTES.hostSend) {
        if (
          !Array.isArray(body.messages) ||
          body.messages.length > 64 ||
          !body.messages.every((message) => typeof message === 'string') ||
          new TextEncoder().encode(JSON.stringify(body.messages)).byteLength > REALTIME_LIMITS.eventBytes
        )
          return errorResponse('Invalid live control messages.', 400);
        await realtime.send(body.messages, request.signal);
        return new Response(null, { status: 204 });
      }
      return errorResponse('Not found.', 404);
    } catch (error) {
      if (this.client === requestClient && binding.callGenerationId === realtime.binding.callGenerationId)
        realtime.close();
      if (isRecord(error) && (error.status === 400 || error.status === 502))
        return errorResponse('Invalid live SDP.', error.status);
      const cause = error instanceof Error ? ` ${error.message.slice(0, 300)}` : '';
      return errorResponse(`Live voice transport failed.${cause} Start a fresh activation.`, 503);
    }
  }

  public openDailyTarget?: () => Promise<void>;
  public onActivationRejected?: (requestId: string, reason: string) => void;

  private async rejectActivation(request: Request): Promise<Response> {
    const body = await jsonRecord(request);
    const snapshot = this.currentOwnershipSnapshot();
    const registration = this.requestedRegistration ?? this.mediaRegistration;
    if (
      this.closed ||
      !registration ||
      !snapshot.activation ||
      !snapshot.registration ||
      body?.registrationId !== registration.registrationId ||
      body.leaseId !== snapshot.registration.leaseId ||
      body.requestId !== snapshot.activation.requestId ||
      this.ownershipSlots.get('control')?.command.activationRequestId === body.requestId
    )
      return errorResponse('Voice activation changed.', 409);
    recordVoiceStage(this.telemetry, 'clientMediaApi', {
      stage: 'ownership_rejected',
      incoming_action: 'activate',
      rejection_reason: 'activation_denied',
    });
    this.onActivationRejected?.(snapshot.activation.requestId, 'Voice ownership activation was rejected.');
    return new Response(null, { status: 204 });
  }

  private async ownershipCommand(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const command = parseVoiceOwnershipCommand(await jsonRecord(request));
    this.expireClientIfNeeded();
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    if (this.closed) return errorResponse('Voice media transport is closed.', 503);
    if (command === undefined) return errorResponse('Invalid voice ownership command.', 400);
    const snapshot = this.currentOwnershipSnapshot();
    if (snapshot.registration === undefined) return errorResponse('Voice runtime is unavailable.', 503);
    if (sameOwnershipCommand(command, snapshot.acknowledgement)) {
      if (!this.lastAcknowledged || !sameOwnershipCommands(command, this.lastAcknowledged))
        return errorResponse('Voice ownership acknowledgement does not match.', 409);
      return Response.json(snapshot.acknowledgement);
    }
    const budget =
      command.transactionDeadlineMono === undefined
        ? this.ownershipCommandTimeoutMs
        : Math.min(this.ownershipCommandTimeoutMs, command.transactionDeadlineMono - performance.now());
    if (!(budget > 0)) return errorResponse('Voice ownership deadline expired.', 409);
    const slot = command.action === 'catalog' ? 'catalog' : 'control';
    const existing = this.ownershipSlots.get(slot);
    if (existing !== undefined) {
      if (!sameOwnershipCommands(existing.command, command)) {
        recordVoiceStage(this.telemetry, 'clientMediaApi', {
          stage: 'ownership_rejected',
          incoming_action: command.action,
          pending_action: existing.command.action,
          rejection_reason: 'command_pending',
        });
        const reason = 'Voice ownership command is pending: ' + existing.command.action + '.';
        if (
          !command.commitMode &&
          command.activationRequestId &&
          command.activationRequestId === snapshot.activation?.requestId &&
          command.activationRequestId !== existing.command.activationRequestId
        )
          this.onActivationRejected?.(command.activationRequestId, reason);
        return errorResponse(reason, 409);
      }
      try {
        const result = await existing.completion;
        return lifetime.aborted ? errorResponse('Voice media changed.', 409) : Response.json(result);
      } catch {
        return errorResponse('Voice ownership command failed.', 503);
      }
    }
    const acknowledgement = Deferred.makeUnsafe<VoiceOwnershipAcknowledgement, Error>();
    const completion = runRequest(
      Deferred.await(acknowledgement).pipe(
        Effect.timeoutOrElse({
          duration: budget,
          orElse: () => Effect.fail(new VoiceRefusal({ message: 'Voice ownership command timed out.' })),
        }),
      ),
      { signal: request.signal },
    );
    const pending = { command, completion, acknowledgement };
    this.ownershipSlots.set(slot, pending);
    try {
      const result = await completion;
      return lifetime.aborted ? errorResponse('Voice media changed.', 409) : Response.json(result);
    } catch (error) {
      return errorResponse(
        request.signal.aborted
          ? 'Voice ownership command aborted.'
          : error instanceof Error
            ? error.message
            : 'Voice ownership command failed.',
        503,
      );
    } finally {
      if (this.ownershipSlots.get(slot) === pending) this.ownershipSlots.delete(slot);
      if (this.delivering === pending) this.delivering = undefined;
    }
  }

  private async ownershipSync(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const snapshot = parseVoiceOwnershipSessionSnapshot(await jsonRecord(request));
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    if (this.closed) return errorResponse('Voice media transport is closed.', 503);
    if (snapshot === undefined) return errorResponse('Invalid voice ownership session snapshot.', 400);
    const command = await this.syncOwnership(snapshot);
    return lifetime.aborted ? errorResponse('Voice media changed.', 409) : Response.json({ command });
  }

  public async syncOwnership(snapshot: VoiceOwnershipSessionSnapshot): Promise<VoiceOwnershipCommand | undefined> {
    if (this.closed || this.retirement)
      throw new VoiceMediaRequestError({ message: 'Voice media transport is closed.', status: 503 });
    this.expireClientIfNeeded();
    this.ownershipSnapshot = snapshot;
    this.ownershipSyncedAt = this.now();
    this.publishOwnershipSnapshot();
    const pending = this.delivering;
    if (pending && sameOwnershipCommand(pending.command, snapshot.acknowledgement)) {
      this.lastAcknowledged = pending.command;
      this.ownershipSlots.delete(pending.command.action === 'catalog' ? 'catalog' : 'control');
      this.delivering = undefined;
      Deferred.doneUnsafe(pending.acknowledgement, Effect.succeed(snapshot.acknowledgement!));
    }
    this.delivering ??= this.ownershipSlots.get('control') ?? this.ownershipSlots.get('catalog');
    return this.delivering?.command;
  }

  private currentOwnershipSnapshot(): VoiceOwnershipSessionSnapshot {
    if (this.ownershipSyncedAt === undefined || this.now() - this.ownershipSyncedAt > VOICE_OWNERSHIP_LEASE_MS)
      return emptyOwnershipSnapshot();
    const registration = this.ownershipSnapshot.registration;
    if (!registration) return this.ownershipSnapshot;
    return {
      ...this.ownershipSnapshot,
      registration: {
        ...registration,
        active: registration.active && this.client !== undefined,
        ...(this.client
          ? { deviceId: this.client.metadata.deviceId }
          : this.requestedDevice && this.requestedDevice.requestId === this.ownershipSnapshot.activation?.requestId
            ? { deviceId: this.requestedDevice.deviceId }
            : {}),
      },
    };
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client = undefined;
    this.releaseOwnership();
    this.realtime?.close();
    this.failActiveClientWork('Voice media transport closed.');
    if (this.acquisition)
      this.mediaRelease?.end({
        sessionId: this.acquisition.sessionId,
        retirementGeneration: this.acquisition.retirementGeneration,
      });
    this.unregisterMedia();
    this.wake();
  }

  private async connect(request: Request, metadata: PoClientMetadata, transport?: MediaTransport): Promise<Response> {
    const role = this.roleSignal?.();
    const before = this.client;
    const admitted = resolveRegistration(metadata, transport);
    const body = await jsonRecord(request);
    if (role?.aborted || this.closed) return errorResponse('Voice media transport is closed.', 503);
    const capabilities = isRecord(body?.capabilities) ? body.capabilities : undefined;
    if (
      body?.version !== VOICE_MEDIA_PROTOCOL_VERSION ||
      !validId(body.clientId) ||
      !validId(body.connectionId) ||
      (body.clientKind !== 'browser' && body.clientKind !== 'native') ||
      (body.controlLocation !== 'local' && body.controlLocation !== 'remote') ||
      (body.acceptStandby !== undefined && typeof body.acceptStandby !== 'boolean') ||
      (body.claimForActivation !== undefined && typeof body.claimForActivation !== 'boolean') ||
      (body.takeoverGeneration !== undefined &&
        (!Number.isSafeInteger(body.takeoverGeneration) || (body.takeoverGeneration as number) < 0)) ||
      !metadata.instanceId ||
      body.clientId !== metadata.instanceId ||
      typeof capabilities?.capture !== 'boolean' ||
      typeof capabilities.playback !== 'boolean' ||
      typeof capabilities.captureActivity !== 'boolean' ||
      typeof capabilities.autonomousOrchestration !== 'boolean' ||
      (capabilities.outputSuppression !== undefined && typeof capabilities.outputSuppression !== 'boolean') ||
      (capabilities.terminalDeviceRelease !== undefined && typeof capabilities.terminalDeviceRelease !== 'boolean') ||
      (capabilities.playbackDucking !== undefined && typeof capabilities.playbackDucking !== 'boolean') ||
      (capabilities.realtime !== undefined && typeof capabilities.realtime !== 'boolean')
    ) {
      return errorResponse('Invalid voice media client declaration.', 400);
    }
    if (
      before !== this.client ||
      body.mediaConnectionId !== undefined ||
      JSON.stringify(admitted) !== JSON.stringify(resolveRegistration(metadata, transport))
    )
      return errorResponse('Voice media registration changed.', 409);
    if (this.realtime?.outputSuppressed && capabilities.outputSuppression !== true)
      return errorResponse('This client cannot preserve silenced Voice output.', 409);
    const declaration = body as unknown as VoiceMediaConnectRequest;
    this.expireClientIfNeeded();
    const existing = this.client;
    const refresh = new URL(request.url).searchParams.get('refreshCapabilities') === 'true';
    if (existing && ownerScope(existing.registration) !== ownerScope(admitted))
      return errorResponse('Voice media registration changed.', 409);
    if (
      refresh &&
      existing &&
      existing.terminalDeviceRelease !==
        (capabilities.terminalDeviceRelease === true && !!this.mediaRelease && !!admitted) &&
      this.acquisition &&
      !this.acquisition.retiring
    )
      return errorResponse('Voice release negotiation cannot change during capture.', 409);
    const registration = refresh ? admitted : resolveRegistration(metadata, transport, true);
    const scopeKey = ownerScope(registration);
    if (!registration && (this.requireRegistration || transport?.resolveMediaRegistration))
      return errorResponse('Voice media registration is unavailable.', 409);
    const current = registration
      ? () => JSON.stringify(resolveRegistration(metadata, transport)) === JSON.stringify(registration)
      : undefined;
    if (
      (admitted && (ownerScope(admitted) !== scopeKey || admitted.hubConnectionId !== registration?.hubConnectionId)) ||
      (registration &&
        refresh &&
        (declaration.connectionId !== registration.mediaConnectionId ||
          JSON.stringify(existing?.registration) !== JSON.stringify(registration))) ||
      (registration && !refresh && existing?.connectionId === registration.mediaConnectionId)
    )
      return errorResponse('Voice media registration changed.', 409);
    const connectionId = registration?.mediaConnectionId ?? declaration.connectionId;
    const instanceKey = `${metadata.deviceId}/${metadata.instanceId}`;
    const different =
      existing !== undefined &&
      (existing.metadata.deviceId !== metadata.deviceId ||
        existing.metadata.instanceId !== metadata.instanceId ||
        existing.connectionId !== connectionId);
    const takeover = declaration.takeoverGeneration !== undefined;
    const currentOwner = this.sessionOwners ? this.sessionOwners.get(this.sessionId, scopeKey) : this.owner;
    const standby = declaration.acceptStandby === true;
    const fallbackName = existing?.metadata.deviceName ?? 'Another device';
    if (takeover && (!currentOwner || declaration.takeoverGeneration !== currentOwner.generation))
      return currentOwner
        ? this.ownershipConflict(currentOwner, fallbackName, standby)
        : errorResponse('Voice ownership changed. Refresh before taking over.', 409);
    if (
      currentOwner &&
      ((currentOwner.deviceId !== metadata.deviceId && !takeover) ||
        ((this.displacedInstances.has(instanceKey) || (!existing && this.displacedInstances.size >= 256)) &&
          !declaration.claimForActivation &&
          !takeover))
    )
      return this.ownershipConflict(currentOwner, fallbackName, standby);
    const previousInstance = existing && `${existing.metadata.deviceId}/${existing.metadata.instanceId}`;
    if (
      different &&
      previousInstance !== instanceKey &&
      this.displacedInstances.size >= 256 &&
      !this.displacedInstances.has(previousInstance!)
    )
      return errorResponse('Too many Voice tab handoffs. Let the current lease expire before reconnecting.', 429);
    if (this.sessionOwners) {
      const holder = this.ownerHolder ?? {};
      const barriers = this.sessionOwners.revocations;
      if (barriers.blocked(this.sessionId)) return errorResponse('Voice teardown not confirmed.', 409);
      let claim;
      try {
        claim = this.sessionOwners.claim(
          this.sessionId,
          { deviceId: metadata.deviceId, instanceId: metadata.instanceId!, connectionId, scopeKey },
          holder,
          () => {
            if (this.ownerHolder !== holder) return;
            if (this.client && this.displacedInstances.size < 256)
              this.displacedInstances.add(`${this.client.metadata.deviceId}/${this.client.metadata.instanceId}`);

            this.releaseOwnership();
            if (this.client) this.client.endedBy = 'displaced';
            this.client = undefined;
            this.failActiveClientWork('Voice moved to another instance or device.');
            this.publishOwnershipSnapshot();
            this.wake();
          },
          declaration.takeoverGeneration,
        );
      } catch {
        return errorResponse('Voice media registration is unavailable.', 409);
      }
      if (!claim.ok) return this.ownershipConflict(claim.owner, fallbackName, standby);
      if (barriers.blocked(this.sessionId)) {
        try {
          await barriers.wait(this.sessionId);
        } catch {
          this.sessionOwners.release(this.sessionId, holder);
          return errorResponse('Voice teardown failed.', 409);
        }
        if (
          role?.aborted ||
          this.closed ||
          this.sessionOwners.get(this.sessionId, scopeKey)?.generation !== claim.owner.generation ||
          current?.() === false
        ) {
          this.sessionOwners.release(this.sessionId, holder);
          return errorResponse('Voice ownership changed.', 409);
        }
      }
      this.ownerHolder = holder;
      this.ownerGeneration = claim.owner.generation;
    } else if (!existing || different) this.ownerGeneration += 1;
    if (this.globalLive && this.realtime) {
      const replacing = this.globalLive.replacing?.();
      if (replacing) {
        try {
          await replacing;
        } catch {
          return errorResponse('Voice teardown failed.', 409);
        }
        if (role?.aborted || this.closed || existing !== this.client) return errorResponse('Voice media changed.', 409);
      }
    }
    if (current && !current()) {
      if (this.ownerHolder && !this.client) this.releaseOwnership();
      return errorResponse('Voice media registration changed.', 409);
    }
    const realtimeHandoff =
      !this.mediaRelease &&
      existing &&
      different &&
      existing.metadata.deviceId === metadata.deviceId &&
      this.realtime?.active
        ? this.realtime
        : undefined;
    if (existing && different) {
      // ponytail: retain at most 256 displaced tabs until lease expiry; a durable claim ledger is the upgrade.
      if (previousInstance !== instanceKey) this.displacedInstances.add(previousInstance!);
      this.failActiveClientWork('Voice moved to another tab or device.', !!realtimeHandoff);
      this.wake();
    }
    if (declaration.claimForActivation || takeover) this.displacedInstances.delete(instanceKey);
    const terminalDeviceRelease = !!registration && !!this.mediaRelease && capabilities.terminalDeviceRelease === true;
    this.client = {
      outputSuppression: capabilities.outputSuppression === true,
      terminalDeviceRelease,
      id: declaration.clientId,
      connectionId,
      registration,
      current,
      kind: declaration.clientKind,
      metadata: metadata as PoClientMetadata & { instanceId: string },
      capture: declaration.capabilities.capture,
      playback: declaration.capabilities.playback,
      captureActivity: declaration.capabilities.captureActivity,
      autonomousOrchestration: declaration.capabilities.autonomousOrchestration,
      playbackDucking: declaration.capabilities.playbackDucking === true,
      controlLocation: declaration.controlLocation,
      lastSeenAt: this.now(),
      realtime: declaration.capabilities.realtime === true,
    };
    recordVoiceStage(this.telemetry, 'clientMediaApi', { stage: 'device_lease', device_lease_outcome: 'connected' });
    this.touchClient();
    const cursor = this.sequence;
    if (realtimeHandoff) {
      const client = this.client;
      const registration = this.globalLive === undefined ? this.currentOwnershipSnapshot().registration : undefined;
      realtimeHandoff.handoff(
        {
          sessionId: this.sessionId,
          activationId: realtimeHandoff.activationId,
          mediaLeaseId: registration?.leaseId ?? client.id,
          hubConnectionId: client.registration?.hubConnectionId,
          connectionId: client.connectionId,
        },
        () =>
          this.client?.id === client.id &&
          this.client.connectionId === client.connectionId &&
          this.client.metadata.instanceId === client.metadata.instanceId &&
          this.matchesClient(client.id, client.connectionId) &&
          (this.globalLive === undefined
            ? this.currentOwnershipSnapshot().registration?.leaseId === registration?.leaseId
            : this.globalLive.ready()),
      );
    }
    this.publishOwnershipSnapshot();
    this.wake();
    return Response.json({
      version: VOICE_MEDIA_PROTOCOL_VERSION,
      cursor,
      ...(registration
        ? { mediaConnectionId: connectionId, registrationGeneration: registration.registrationGeneration }
        : {}),
      eventEpoch: this.eventEpoch,
      heartbeatMs: VOICE_MEDIA_HEARTBEAT_MS,
      ...(terminalDeviceRelease ? { terminalDeviceRelease: true, acquisitionToken: issueAcquisitionToken() } : {}),
      ...(this.mediaRelease && registration
        ? {
            capabilities: voiceControlCapabilities,
            obligations: this.mediaRelease
              .status(this.releaseSessionId)
              .map(({ retirementGeneration, obligations }) => ({ retirementGeneration, obligations })),
            outputSuppressed: this.realtime?.outputSuppressed ?? false,
          }
        : {}),
    });
  }

  public get owner(): VoiceSessionOwner | undefined {
    if (this.sessionOwners) return this.sessionOwners.get(this.sessionId, ownerScope(this.client?.registration));
    const client = this.client;
    return client
      ? {
          deviceId: client.metadata.deviceId,
          instanceId: client.metadata.instanceId,
          connectionId: client.connectionId,
          generation: this.ownerGeneration,
        }
      : undefined;
  }

  private clientLifetime = new AbortController();
  private readonly roleSignal?: () => AbortSignal;
  private roleLease?: { role: AbortSignal; client: AbortSignal; signal: AbortSignal };

  /** Output consent ends with this exact connection, including a same-device replacement. */
  public get clientSignal(): AbortSignal {
    const client = this.clientLifetime.signal;
    const role = this.roleSignal?.();
    if (!role) return client;
    if (this.roleLease?.role !== role || this.roleLease.client !== client)
      this.roleLease = { role, client, signal: AbortSignal.any([role, client]) };
    return this.roleLease.signal;
  }

  public get clientMetadata(): PoClientMetadata | undefined {
    return this.client ? { ...this.client.metadata } : undefined;
  }

  /** Names the device a device-less start (the mode toggle) came from. A connected browser takes precedence. */
  public requestDevice(requestId: string, metadata: PoClientMetadata, registration?: PoHubMediaRegistration): void {
    this.requestedDevice = {
      requestId,
      deviceId: metadata.deviceId,
      registration:
        registration?.logicalDeviceId === metadata.deviceId && registration.instanceId === metadata.instanceId
          ? registration
          : undefined,
    };
  }

  public clearRequestedDevice(requestId: string): void {
    if (this.requestedDevice?.requestId === requestId) this.requestedDevice = undefined;
  }

  public ownsClient(metadata: PoClientMetadata, browser?: { clientId: string; connectionId: string }): boolean {
    const client = this.client;
    return (
      client !== undefined &&
      metadata.deviceId === client.metadata.deviceId &&
      metadata.instanceId === client.id &&
      (browser === undefined || (browser.clientId === client.id && browser.connectionId === client.connectionId)) &&
      this.matchesClient(client.id, client.connectionId)
    );
  }

  public async conflictFor(metadata: PoClientMetadata): Promise<VoiceOwnershipConflict | undefined> {
    const owner = this.owner;
    if (!owner || (owner.deviceId === metadata.deviceId && owner.instanceId === metadata.instanceId)) return undefined;
    return {
      code: 'VOICE_OWNERSHIP_CONFLICT',
      owner: {
        ...owner,
        deviceName:
          (await this.resolveDeviceName?.(owner.deviceId)) ??
          (this.client?.metadata.deviceId === owner.deviceId ? this.client.metadata.deviceName : 'another device'),
      },
    };
  }

  private async ownershipConflict(
    identity: VoiceSessionOwner,
    fallbackName: string,
    standby: boolean,
  ): Promise<Response> {
    const owner = {
      ...identity,
      deviceName: (await this.resolveDeviceName?.(identity.deviceId)) ?? fallbackName,
    };
    const conflict = { code: 'VOICE_OWNERSHIP_CONFLICT', owner } as const;
    return Response.json(
      standby
        ? { version: VOICE_MEDIA_PROTOCOL_VERSION, standby: true, conflict }
        : { error: `Voice is active on ${owner.deviceName}`, ...conflict },
      { status: standby ? 200 : 409 },
    );
  }

  private async disconnect(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    // Nothing is connected, for example after the session restarted: already disconnected.
    if (this.client === undefined) return new Response(null, { status: 204 });
    if (!this.matchesClient(body?.clientId, body?.connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    this.client.endedBy = 'disconnect';
    this.client = undefined;
    this.releaseOwnership();
    this.failActiveClientWork('Voice media client disconnected.');
    this.displacedInstances.clear();
    this.publishOwnershipSnapshot();
    this.wake();
    return new Response(null, { status: 204 });
  }

  private async heartbeat(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    // A broker with no client is a new one, for example after the session restarted. Its wake
    // carries a different epoch, which tells the caller to reconnect; a 409 would say the same
    // thing as a failure. A client that another caller owns is still refused.
    if (this.client === undefined) return Response.json(this.currentWake());
    if (!this.matchesClient(body?.clientId, body?.connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    this.touchClient();
    return Response.json(this.currentWake());
  }

  private async nextEvent(url: URL): Promise<Response> {
    const clientId = url.searchParams.get('clientId');
    const connectionId = url.searchParams.get('connectionId');
    if (!this.matchesClient(clientId, connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    const eventWait = url.searchParams.get('wait');
    if (eventWait !== null && eventWait !== VOICE_MEDIA_EVENT_WAIT_NONE)
      return errorResponse('Invalid event wait mode.', 400);
    this.touchClient();
    const after = Number(url.searchParams.get('after') ?? '0');
    if (!Number.isSafeInteger(after) || after < 0) return errorResponse('Invalid event cursor.', 400);
    let event = this.events.find((candidate) => candidate.sequence > Math.max(after, this.minEventCursor));
    if (event === undefined && eventWait === null) {
      const admitted = this.client;
      await this.wait(EVENT_WAIT_MS);
      if (this.closed) return new Response(null, { status: 204 });
      if (!this.matchesClient(clientId, connectionId)) {
        if (this.telemetry) {
          const client = this.client;
          const reason =
            admitted?.endedBy ??
            (!client
              ? 'absent'
              : client.id !== clientId
                ? 'client_changed'
                : client.connectionId !== connectionId
                  ? 'connection_changed'
                  : this.now() - client.lastSeenAt > CLIENT_LEASE_MS
                    ? 'expired'
                    : 'registration_changed');
          recordVoiceEvent(this.telemetry, 'voice.live.poll.conflict', { poll_conflict: reason });
        }
        return errorResponse('Voice media client does not own this session.', 409);
      }
      this.touchClient();
      event = this.events.find((candidate) => candidate.sequence > Math.max(after, this.minEventCursor));
    }
    return event === undefined ? new Response(null, { status: 204 }) : Response.json(event);
  }

  private async acceptAudio(request: Request, url: URL): Promise<Response> {
    const clientId = url.searchParams.get('clientId');
    const connectionId = url.searchParams.get('connectionId');
    const captureId = url.searchParams.get('captureId');
    if (!this.matchesClient(clientId, connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    this.touchClient();
    const capture = this.capture;
    if (
      !validId(captureId) ||
      capture?.id !== captureId ||
      (capture.state !== 'active' && capture.state !== 'stopping')
    )
      return errorResponse('Voice capture is not active.', 409);
    const activity = captureActivity(request);
    if (activity === null) return errorResponse('Voice capture activity is invalid.', 400);
    if (activity !== undefined && capture.configuration.activityControl !== 'client')
      return errorResponse('Voice capture activity belongs to the host.', 409);
    if (request.headers.get('content-type') !== VOICE_MEDIA_CONTENT_TYPE)
      return errorResponse('Voice audio must be PCM16.', 415);
    return capture.uploads.accept(
      request,
      MAX_QUEUED_AUDIO_BYTES - capture.queuedBytes,
      () => errorResponse('Voice audio consumer is falling behind.', 429),
      (pcm) => {
        if (
          this.closed ||
          !this.matchesClient(clientId, connectionId) ||
          this.capture !== capture ||
          !['active', 'stopping'].includes(capture.state)
        )
          return errorResponse('Voice capture is not active.', 409);
        if (pcm.byteLength === 0 || pcm.byteLength % 2 !== 0)
          return errorResponse('Voice audio chunk must contain complete PCM16 samples.', 400);
        if (capture.queuedBytes + pcm.byteLength > MAX_QUEUED_AUDIO_BYTES)
          return errorResponse('Voice audio consumer is falling behind.', 429);
        let acceptedActivity: VoiceMediaCaptureActivity | undefined;
        const previousActivity = capture.lastActivity;
        const previousEpoch = previousActivity?.epoch ?? 0;
        const nextEpoch = activity?.epoch ?? 0;
        const echoSpeechMonotonic =
          activity?.echoDiscriminatedSpeechMs === undefined ||
          capture.lastEchoSpeechMs === undefined ||
          capture.lastEchoSpeechEpoch === undefined ||
          nextEpoch > capture.lastEchoSpeechEpoch ||
          (nextEpoch === capture.lastEchoSpeechEpoch && activity.echoDiscriminatedSpeechMs >= capture.lastEchoSpeechMs);
        if (
          activity !== undefined &&
          (previousActivity === undefined ||
            (activity.elapsedMs >= previousActivity.elapsedMs &&
              echoSpeechMonotonic &&
              (nextEpoch > previousEpoch ||
                (nextEpoch === previousEpoch &&
                  activityOrder(activity.state) >= activityOrder(previousActivity.state)))))
        ) {
          acceptedActivity = activity;
          capture.lastActivity = activity;
          if (activity.echoDiscriminatedSpeechMs !== undefined) {
            capture.lastEchoSpeechEpoch = nextEpoch;
            capture.lastEchoSpeechMs = activity.echoDiscriminatedSpeechMs;
          }
        }
        capture.batches.push({ pcm, ...(acceptedActivity === undefined ? {} : { activity: acceptedActivity }) });
        capture.queuedBytes += pcm.byteLength;
        this.wake();
        return new Response(null, { status: 204 });
      },
    );
  }

  private async captureStopped(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    if (!this.matchesClient(body?.clientId, body?.connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    this.touchClient();
    if (!validId(body?.captureId) || this.capture?.id !== body.captureId)
      return errorResponse('Voice capture does not match.', 409);
    this.capture.uploads.close();
    if (typeof body.error === 'string' && body.error.trim() !== '') {
      this.capture.state = 'failed';
      this.capture.error = body.error.slice(0, 500);
    } else if (this.capture.state !== 'aborted' && this.capture.state !== 'failed') {
      this.capture.state = 'stopped';
    }
    if (
      !this.acquisition?.live &&
      (!this.acquisition?.negotiated ||
        this.capture.configuration.mode !== 'autonomous' ||
        this.capture.state === 'failed')
    )
      this.retireAcquisition();
    this.wake();
    return new Response(null, { status: 204 });
  }

  private async playbackFinished(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    if (!this.matchesClient(body?.clientId, body?.connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    this.touchClient();
    const outcome = playbackOutcome(body?.outcome);
    if (!validId(body?.playbackId) || this.playback?.id !== body.playbackId || outcome === undefined)
      return errorResponse('Voice playback does not match.', 409);
    const result: VoiceMediaPlaybackResult = {
      playbackId: body.playbackId,
      outcome,
      ...(typeof body.error === 'string' ? { error: body.error.slice(0, 500) } : {}),
    };
    const previous = this.playback.result;
    if (previous)
      return previous.outcome === result.outcome && previous.error === result.error
        ? new Response(null, { status: 204 })
        : errorResponse('Voice playback already settled.', 409);
    this.settlePlayback(this.playback, result);
    return new Response(null, { status: 204 });
  }

  private failPendingPlayback(error: string): void {
    const playback = this.playback;
    if (playback && !playback.result)
      this.settlePlayback(playback, { playbackId: playback.id, outcome: 'failed', error });
  }

  private settlePlayback(playback: HostedPlayback, result: VoiceMediaPlaybackResult): void {
    playback.result = Object.freeze(result);
    playback.uploads.close();
    playback.audioChunks = [];
    playback.audioBytes = 0;
    playback.audioError = undefined;
    playback.audioSealed = true;
    this.wake();
  }

  public get releaseSessionId(): string {
    return this.acquisition?.sessionId ?? this.sessionId;
  }
  public get retirementGeneration(): number | undefined {
    return this.acquisition?.retirementGeneration;
  }

  public deviceReleased(): boolean {
    return !this.mediaRelease?.status(this.releaseSessionId).some(({ obligations }) => obligations.includes('device'));
  }

  private acquire(
    autonomous: boolean,
    live?: { session: RealtimeSession; provider: RealtimeProvider; workSessionId?: string },
  ) {
    const store = this.mediaRelease;
    if (this.retirement) throw new VoiceMediaRequestError({ message: 'Voice is retiring.', status: 503 });
    if (!store) return {};
    const client = this.client;
    // Do not retain the registration's host authorization callback in a host-lifetime cleanup handle.
    const provenance = parseVoiceMediaRegistration(client?.registration);
    if (!client || !provenance || client.current?.() === false)
      throw new VoiceMediaRequestError({ message: 'Voice media registration is unavailable.', status: 409 });
    const sessionId = live?.workSessionId ?? this.globalLive?.workSessionId?.() ?? this.sessionId;
    const previous = this.acquisition;
    const reuse =
      autonomous &&
      previous &&
      !previous.live &&
      !previous.retiring &&
      previous.negotiated &&
      client.terminalDeviceRelease &&
      previous.provenance.registrationId === provenance.registrationId &&
      previous.provenance.registrationGeneration === provenance.registrationGeneration &&
      this.capture?.state === 'stopped' &&
      this.capture.configuration.mode === 'autonomous' &&
      store
        .status(sessionId)
        .some(
          (row) => row.retirementGeneration === previous.retirementGeneration && row.obligations.includes('device'),
        );
    if (
      store.blocked({
        sessionId,
        provenance,
        excludeRetirementGeneration: reuse ? previous.retirementGeneration : undefined,
      })
    )
      throw new VoiceMediaRequestError({ message: 'Voice device release not confirmed.', status: 409 });
    const acquisitionToken = client.terminalDeviceRelease ? issueAcquisitionToken() : undefined;
    const retirementGeneration = reuse
      ? previous.retirementGeneration
      : store.begin({ sessionId, provenance, acquisitionToken });
    const key = { sessionId, retirementGeneration };
    if (reuse) {
      store.updateAcquisition({ ...key, provenance, acquisitionToken });
      this.forgetAcquisitionToken(retirementGeneration);
    } else {
      const terminationMode =
        live?.provider.terminationMode ?? (live?.provider.terminateCall ? 'server_hangup' : 'client_peer_close');
      const acquisition: MediaAcquisition = {
        ...key,
        provenance,
        negotiated: client.terminalDeviceRelease,
        live: !!live,
        peerClose: !!live && terminationMode === 'client_peer_close',
        retiring: false,
        released: Deferred.makeUnsafe<void>(),
      };
      this.acquisition = acquisition;
      store.require({ ...key, obligation: 'device' });
      store.require({ ...key, obligation: 'sessionRevocation', cleanup: async () => acquisition.retiring });
      if (live)
        store.require({
          ...key,
          obligation: 'provider',
          terminationMode,
          cleanup: async () => {
            await live.session.closeAsync();
            return !live.session.requiresPeerClose;
          },
        });
    }
    return acquisitionToken ? { acquisitionToken, retirementGeneration } : {};
  }

  private retireAcquisition(): void {
    const acquisition = this.acquisition;
    const store = this.mediaRelease;
    if (!store || !acquisition || acquisition.retiring) return;
    acquisition.retiring = true;
    const { sessionId, retirementGeneration, provenance, live } = acquisition;
    const key = { sessionId, retirementGeneration, provenance };
    const fenced = store.recover({ ...key, obligation: 'sessionRevocation' });
    const provider = live ? store.recover({ ...key, obligation: 'provider' }) : undefined;
    acquisition.fencing = Promise.all([fenced, provider])
      .then(() => {
        // Live Desktop may register its grant after a spontaneous browser close, at host stop.
        if (!live || this.closed) store.end({ sessionId, retirementGeneration });
        this.wake();
      })
      .catch(() => this.wake());
  }

  public async releaseDevice(): Promise<void> {
    const acquisition = this.acquisition;
    if (!acquisition || !this.mediaRelease) return;
    if (!acquisition.retiring) {
      if (acquisition.live) this.realtime?.close();
      else if (this.capture) {
        this.capture.uploads.close();
        this.capture.state = 'aborted';
        this.capture.batches = [];
        this.capture.queuedBytes = 0;
        this.publish({
          type: 'capture-abort',
          captureId: this.capture.id,
          ...(acquisition.negotiated
            ? { terminalDeviceRelease: true, retirementGeneration: acquisition.retirementGeneration }
            : {}),
        });
      }
      this.retireAcquisition();
    }
    await acquisition.fencing;
    this.mediaRelease.end({ sessionId: acquisition.sessionId, retirementGeneration: acquisition.retirementGeneration });
    const pending = () =>
      this.mediaRelease!.status(acquisition.sessionId)
        .filter((row) => row.retirementGeneration === acquisition.retirementGeneration)
        .flatMap((row) => row.obligations.filter((item) => item !== 'desktop'));
    if (!pending().length) return;
    if (acquisition.negotiated) {
      await runRequest(Deferred.await(acquisition.released).pipe(Effect.timeoutOption(EVENT_WAIT_MS), Effect.asVoid));
    }
    const outstanding = pending();
    if (outstanding.length) {
      if (this.telemetry)
        recordVoiceEvent(this.telemetry, 'voice.live.release.unconfirmed', {
          release_negotiated: acquisition.negotiated,
          device_pending: outstanding.includes('device'),
          provider_pending: outstanding.includes('provider'),
        });
      throw new VoiceMediaRequestError({ message: 'Voice device release not confirmed.', status: 409 });
    }
  }

  /** Capture only a terminal-report capability. The host store holds the secret, never the routing table. */
  public retiringRealtimeReport() {
    const acquisition = this.acquisition;
    const realtime = this.realtime;
    if (!acquisition?.live || !acquisition.negotiated || !realtime) return;
    const { provenance, retirementGeneration } = acquisition;
    const { callGenerationId } = realtime.binding;
    const activationId = realtime.activationId;
    return {
      provenance,
      retirementGeneration,
      callGenerationId,
      confirm: async (body: Record<string, unknown> | undefined) => {
        const state = body?.state;
        if (
          !acquisition.retiring ||
          !isRecord(state) ||
          !body ||
          body.clientId !== provenance.instanceId ||
          body.connectionId !== provenance.mediaConnectionId ||
          body.activationId !== activationId ||
          body.callGenerationId !== callGenerationId ||
          (state.connection !== 'closed' && state.connection !== 'failed')
        )
          return errorResponse('Voice acquisition does not match.', 409);
        return this.confirmRelease(acquisition, provenance, state);
      },
    };
  }

  private async releaseReport(request: Request, registration: PoHubMediaRegistration): Promise<Response> {
    const body = await boundedRealtimeJson(request);
    const acquisition = this.acquisition;
    if (
      !body ||
      !acquisition ||
      acquisition.live ||
      (body.clientId !== undefined && body.clientId !== registration.instanceId) ||
      (body.connectionId !== undefined && body.connectionId !== registration.mediaConnectionId) ||
      (!acquisition.retiring && this.capture?.state === 'active')
    )
      return errorResponse('Voice acquisition does not match.', 409);
    return this.confirmRelease(acquisition, registration, body);
  }

  private forgetAcquisitionToken(retirementGeneration: number): void {
    for (const event of this.events)
      if (
        'retirementGeneration' in event &&
        event.retirementGeneration === retirementGeneration &&
        'acquisitionToken' in event
      )
        delete event.acquisitionToken;
  }

  private async confirmRelease(
    acquisition: MediaAcquisition,
    provenance: PoHubMediaRegistration,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const { sessionId, retirementGeneration } = acquisition;
    const store = this.mediaRelease;
    if (
      !store ||
      !acquisition.negotiated ||
      body.retirementGeneration !== retirementGeneration ||
      !validId(body.acquisitionToken) ||
      body.hardwareReleased !== true ||
      (body.teardownError !== undefined && body.teardownError !== '')
    )
      return errorResponse('Voice release not confirmed.', 409);
    const proof = {
      sessionId,
      retirementGeneration,
      provenance,
      acquisitionToken: body.acquisitionToken,
      hardwareReleased: true,
      peerClosed: body.peerClosed === true,
    };
    const released = await store.recover({ ...proof, obligation: 'device' });
    const peer =
      acquisition.peerClose && proof.peerClosed && (await store.recover({ ...proof, obligation: 'provider' }));
    if (!released && !peer) return errorResponse('Voice release not confirmed.', 409);
    if (this.acquisition === acquisition) this.retireAcquisition();
    this.forgetAcquisitionToken(retirementGeneration);
    await acquisition.fencing;
    if (!acquisition.live) store.end({ sessionId, retirementGeneration });
    Deferred.doneUnsafe(acquisition.released, Effect.void);
    this.wake();
    return new Response(null, { status: 204 });
  }

  public async beginCapture(
    captureId: string,
    requested: VoiceMediaCaptureConfiguration = { mode: 'manual', activityControl: 'host' },
  ): Promise<VoiceMediaCaptureConfiguration['activityControl']> {
    if (this.closed || this.retirement)
      throw new VoiceMediaRequestError({ message: 'Voice media transport is closed.', status: 503 });
    if (this.realtime?.active)
      throw new VoiceMediaRequestError({ message: 'End live voice before starting legacy capture.', status: 409 });
    if (!validId(captureId))
      throw new VoiceMediaRequestError({ message: 'Voice capture id is required.', status: 400 });
    if (
      (requested?.mode !== 'manual' && requested?.mode !== 'autonomous') ||
      (requested.activityControl !== 'host' && requested.activityControl !== 'client') ||
      (requested.endpointSilenceMs !== undefined &&
        (typeof requested.endpointSilenceMs !== 'number' ||
          !Number.isSafeInteger(requested.endpointSilenceMs) ||
          requested.endpointSilenceMs < 250))
    )
      throw new VoiceMediaRequestError({ message: 'Voice capture configuration is invalid.', status: 400 });
    const lifetime = this.clientSignal;
    if (!(await this.clientAvailableAfterWait('capture')) || this.closed || this.retirement || lifetime.aborted)
      throw new VoiceMediaRequestError({ message: 'No capture-capable voice client is connected.', status: 503 });
    if (this.realtime?.active)
      throw new VoiceMediaRequestError({ message: 'End live voice before starting legacy capture.', status: 409 });
    if (
      this.capture !== undefined &&
      this.capture.state !== 'stopped' &&
      this.capture.state !== 'aborted' &&
      this.capture.state !== 'failed'
    )
      throw new VoiceMediaRequestError({ message: 'Voice capture is already active.', status: 409 });
    this.assertMediaAvailable();
    const configuration: VoiceMediaCaptureConfiguration = {
      mode: requested.mode,
      activityControl:
        requested.activityControl === 'client' &&
        this.client?.captureActivity &&
        (requested.mode !== 'autonomous' || this.client.autonomousOrchestration)
          ? 'client'
          : 'host',
      ...(typeof requested.endpointSilenceMs === 'number' ? { endpointSilenceMs: requested.endpointSilenceMs } : {}),
    };
    const acquisition = this.acquire(requested.mode === 'autonomous');
    this.capture = {
      uploads: new PcmUploads(),
      id: captureId,
      state: 'active',
      batches: [],
      queuedBytes: 0,
      configuration,
    };
    this.publish({
      type: 'capture-start',
      ...acquisition,
      captureId: captureId,
      sampleRate: VOICE_MEDIA_SAMPLE_RATE,
      channels: VOICE_MEDIA_CHANNELS,
      bitsPerSample: VOICE_MEDIA_BITS_PER_SAMPLE,
      configuration,
    });
    return configuration.activityControl;
  }

  public async captureAudio(captureId: string): Promise<Awaited<ReturnType<IVoiceMediaHostConnection['readCapture']>>> {
    this.expireClientIfNeeded();
    if (this.capture?.id !== captureId)
      throw new VoiceMediaRequestError({ message: 'Voice capture does not match.', status: 409 });
    const capture = this.capture;
    if (!this.capture.batches.length && ['active', 'stopping'].includes(this.capture.state))
      await this.wait(AUDIO_WAIT_MS);
    this.expireClientIfNeeded();
    if (capture !== this.capture)
      throw new VoiceMediaRequestError({ message: 'Voice capture does not match.', status: 409 });
    const batch = capture.batches.shift();
    if (batch) {
      capture.queuedBytes -= batch.pcm.byteLength;
      return { pcm: copyAudio(batch.pcm), state: 'active', ...(batch.activity ? { activity: batch.activity } : {}) };
    }
    if (capture.state === 'failed' || capture.state === 'aborted')
      throw new Error(capture.error ?? 'Voice media client stopped capture unexpectedly.');
    return { pcm: allocateAudio(0), state: capture.state };
  }

  public async endCapture(captureId: string, abort: boolean): Promise<void> {
    if (!validId(captureId) || this.capture?.id !== captureId)
      throw new VoiceMediaRequestError({ message: 'Voice capture does not match.', status: 409 });
    if (abort) {
      this.capture.uploads.close();
      this.capture.state = 'aborted';
      this.capture.batches = [];
      this.capture.queuedBytes = 0;
      this.publish({ type: 'capture-abort', captureId: captureId });
    } else if (this.capture.state === 'active') {
      this.capture.state = 'stopping';
      this.publish({ type: 'capture-stop', captureId: captureId });
    }
    this.wake();
  }

  public async beginPlayback(body: {
    playbackId: string;
    text: string;
    voice?: string;
    rate?: number;
  }): Promise<VoiceMediaPlaybackDelivery> {
    if (this.realtime?.active)
      throw new VoiceMediaRequestError({ message: 'Exact narration is unavailable during live voice.', status: 409 });
    if (!validId(body?.playbackId) || typeof body.text !== 'string' || body.text.trim() === '')
      throw new VoiceMediaRequestError({ message: 'Voice playback id and text are required.', status: 400 });
    const lifetime = this.clientSignal;
    if (!(await this.clientAvailableAfterWait('playback')) || this.closed || this.retirement || lifetime.aborted)
      throw new VoiceMediaRequestError({ message: 'No playback-capable voice client is connected.', status: 503 });
    if (this.realtime?.active)
      throw new VoiceMediaRequestError({ message: 'Exact narration is unavailable during live voice.', status: 409 });
    if (this.playback !== undefined && this.playback.result === undefined)
      throw new VoiceMediaRequestError({ message: 'Voice playback is already active.', status: 409 });
    this.assertMediaAvailable();
    const delivery: VoiceMediaPlaybackDelivery =
      this.client?.kind === 'browser' || this.client?.controlLocation === 'remote' ? 'streamed' : 'client';
    const correlation = crypto.randomUUID();
    this.playback = {
      correlation,
      startedAt: this.now(),
      uploads: new PcmUploads(),
      id: body.playbackId,
      delivery,
      audioChunks: [],
      audioBytes: 0,
      audioSealed: false,
    };
    recordVoiceStage(this.telemetry, 'clientMediaApi', {
      stage: 'tts',
      correlation_id: correlation,
      tts_mode: delivery,
    });
    this.publish({
      type: 'playback-start',
      playbackId: body.playbackId,
      text: body.text,
      delivery,
      ...(typeof body.voice === 'string' && body.voice !== '' ? { voice: body.voice } : {}),
      ...(typeof body.rate === 'number' && Number.isFinite(body.rate) ? { rate: body.rate } : {}),
    });
    return delivery;
  }

  private async startCapture(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    try {
      await this.beginCapture(
        body?.captureId as string,
        body?.configuration as VoiceMediaCaptureConfiguration | undefined,
      );
      if (lifetime.aborted || !this.capture) return errorResponse('Voice media changed.', 409);
      return Response.json({ configuration: this.capture.configuration }, { status: 201 });
    } catch (error) {
      return hostErrorResponse(error);
    }
  }

  private async readAudio(url: URL): Promise<Response> {
    this.expireClientIfNeeded();
    const captureId = url.searchParams.get('captureId');
    if (!validId(captureId) || this.capture?.id !== captureId)
      return errorResponse('Voice capture does not match.', 409);
    const capture = this.capture;
    if (
      capture.batches.length === 0 &&
      capture.state !== 'stopped' &&
      capture.state !== 'aborted' &&
      capture.state !== 'failed'
    ) {
      await this.wait(AUDIO_WAIT_MS);
      this.expireClientIfNeeded();
      if (capture !== this.capture) return errorResponse('Voice capture does not match.', 409);
    }
    const batch = capture.batches.shift();
    if (batch !== undefined) {
      capture.queuedBytes -= batch.pcm.byteLength;
      return new Response(new Uint8Array(batch.pcm), {
        headers: {
          'content-type': VOICE_MEDIA_CONTENT_TYPE,
          ...(batch.activity === undefined
            ? {}
            : {
                [VOICE_MEDIA_ACTIVITY_STATE_HEADER]: batch.activity.state,
                [VOICE_MEDIA_ACTIVITY_LEVEL_HEADER]: String(batch.activity.levelDbfs),
                [VOICE_MEDIA_ACTIVITY_ELAPSED_HEADER]: String(batch.activity.elapsedMs),
                ...(batch.activity.epoch === undefined
                  ? {}
                  : { [VOICE_MEDIA_ACTIVITY_EPOCH_HEADER]: String(batch.activity.epoch) }),
                ...(batch.activity.classifiedSpeechMs === undefined
                  ? {}
                  : { [VOICE_MEDIA_ACTIVITY_SPEECH_MS_HEADER]: String(batch.activity.classifiedSpeechMs) }),
                ...(batch.activity.echoDiscriminatedSpeechMs === undefined
                  ? {}
                  : {
                      [VOICE_MEDIA_ACTIVITY_ECHO_SPEECH_MS_HEADER]: String(batch.activity.echoDiscriminatedSpeechMs),
                    }),
              }),
        },
      });
    }
    if (capture.state === 'aborted' || capture.state === 'failed')
      return errorResponse(capture.error ?? 'Voice media client stopped capture unexpectedly.', 410);
    return new Response(null, { status: 204, headers: { 'x-po-capture-state': capture.state } });
  }

  private async stopCapture(request: Request, abort: boolean): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    try {
      await this.endCapture(body?.captureId as string, abort);
      return new Response(null, { status: 204 });
    } catch (error) {
      return hostErrorResponse(error);
    }
  }

  private async startPlayback(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    if (!body) return errorResponse('Voice playback id and text are required.', 400);
    try {
      return Response.json(
        { delivery: await this.beginPlayback(body as { playbackId: string; text: string }) },
        { status: 201 },
      );
    } catch (error) {
      return hostErrorResponse(error);
    }
  }

  private firstPlaybackByte(playback: HostedPlayback): void {
    if (playback.received) return;
    playback.received = true;
    recordVoiceStage(this.telemetry, 'clientMediaApi', {
      stage: 'tts_first_byte',
      correlation_id: playback.correlation,
      tts_first_byte_ms: Math.max(0, this.now() - playback.startedAt),
    });
  }

  private async acceptPlaybackAudio(request: Request, url: URL): Promise<Response> {
    const playbackId = url.searchParams.get('playbackId');
    const playback = this.playback;
    if (!validId(playbackId) || playback?.id !== playbackId || playback.delivery !== 'streamed')
      return errorResponse('Voice playback does not match streamed delivery.', 409);
    if (playback.audioSealed || playback.result) return errorResponse('Voice playback audio is already sealed.', 409);
    if (request.headers.get('content-type') !== VOICE_MEDIA_CONTENT_TYPE)
      return errorResponse('Voice playback audio must be PCM16.', 415);
    return playback.uploads.accept(
      request,
      MAX_PLAYBACK_AUDIO_BYTES - playback.audioBytes,
      () => errorResponse('Voice playback audio is too large.', 413),
      (pcm) => {
        this.expireClientIfNeeded();
        if (this.closed || this.playback !== playback || playback.audioSealed || playback.result)
          return errorResponse('Voice playback is no longer active.', 409);
        if (pcm.byteLength === 0 || pcm.byteLength % 2 !== 0)
          return errorResponse('Voice playback audio chunk must contain complete PCM16 samples.', 400);
        if (playback.audioBytes + pcm.byteLength > MAX_PLAYBACK_AUDIO_BYTES)
          return errorResponse('Voice playback audio is too large.', 413);
        this.firstPlaybackByte(playback);
        playback.audioChunks.push(pcm);
        playback.audioBytes += pcm.byteLength;
        this.wake();
        return new Response(null, { status: 204 });
      },
    );
  }

  private async sealPlaybackAudio(request: Request): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    const playback = this.playback;
    if (!validId(body?.playbackId) || playback?.id !== body.playbackId || playback.delivery !== 'streamed')
      return errorResponse('Voice playback does not match streamed delivery.', 409);
    if (playback.uploads.busy || this.closed) return errorResponse('Voice playback audio is not ready to seal.', 409);
    playback.audioSealed = true;
    if (typeof body.error === 'string' && body.error.trim() !== '') playback.audioError = body.error.slice(0, 500);
    this.wake();
    return new Response(null, { status: 204 });
  }

  private async readPlaybackAudio(url: URL): Promise<Response> {
    const clientId = url.searchParams.get('clientId');
    const connectionId = url.searchParams.get('connectionId');
    const playbackId = url.searchParams.get('playbackId');
    if (!this.matchesClient(clientId, connectionId))
      return errorResponse('Voice media client does not own this session.', 409);
    this.touchClient();
    const playback = this.playback;
    if (!validId(playbackId) || playback?.id !== playbackId || playback.delivery !== 'streamed')
      return errorResponse('Voice playback does not match streamed delivery.', 409);
    if (
      playback.audioChunks.length === 0 &&
      !playback.audioSealed &&
      url.searchParams.get('wait') !== VOICE_MEDIA_EVENT_WAIT_NONE
    ) {
      await this.wait(AUDIO_WAIT_MS);
      if (!this.matchesClient(clientId, connectionId) || playback !== this.playback)
        return errorResponse('Voice playback does not match.', 409);
    }
    const chunk = playback.audioChunks.shift();
    if (chunk !== undefined) {
      // First client pull is the server-observable playout boundary, not hardware onset.
      if (!playback.dispatched) {
        playback.dispatched = true;
        recordVoiceStage(this.telemetry, 'clientMediaApi', {
          stage: 'playout_start',
          correlation_id: playback.correlation,
          playout_start_ms: Math.max(0, this.now() - playback.startedAt),
        });
      }
      playback.audioBytes -= chunk.byteLength;
      return new Response(new Uint8Array(chunk), { headers: { 'content-type': VOICE_MEDIA_CONTENT_TYPE } });
    }
    if (playback.audioError) return errorResponse(playback.audioError, 410);
    return new Response(null, {
      status: 204,
      headers: { [VOICE_MEDIA_PLAYBACK_STATE_HEADER]: playback.audioSealed ? 'sealed' : 'active' },
    });
  }

  private async readPlaybackResult(url: URL): Promise<Response> {
    this.expireClientIfNeeded();
    const playbackId = url.searchParams.get('playbackId');
    if (!validId(playbackId) || this.playback?.id !== playbackId)
      return errorResponse('Voice playback does not match.', 409);
    const playback = this.playback;
    if (playback.result === undefined) await this.wait(AUDIO_WAIT_MS);
    this.expireClientIfNeeded();
    return playback.result === undefined ? new Response(null, { status: 204 }) : Response.json(playback.result);
  }

  private async stopPlayback(request: Request, abort: boolean): Promise<Response> {
    const lifetime = this.clientSignal;
    const body = await jsonRecord(request);
    if (lifetime.aborted) return errorResponse('Voice media changed.', 409);
    if (!validId(body?.playbackId) || this.playback?.id !== body.playbackId)
      return errorResponse('Voice playback does not match.', 409);
    if (this.playback.result === undefined)
      this.publish({ type: abort ? 'playback-abort' : 'playback-stop', playbackId: body.playbackId });
    return new Response(null, { status: 204 });
  }

  public readonly media: IVoiceMediaHostConnection = {
    captureLease: () => this.clientSignal,
    releaseDevice: () => this.releaseDevice(),
    startCapture: (id, config) => this.beginCapture(id, config),
    readCapture: (id) => this.captureAudio(id),
    stopCapture: (id) => this.endCapture(id, false),
    abortCapture: (id) => this.endCapture(id, true),
    startPlayback: (input) => this.beginPlayback(input),
    sendPlaybackAudio: async (id, pcm) => {
      this.expireClientIfNeeded();
      const playback = this.playback;
      if (
        this.closed ||
        playback?.id !== id ||
        playback.delivery !== 'streamed' ||
        playback.audioSealed ||
        playback.result ||
        playback.uploads.busy
      )
        throw new VoiceMediaRequestError({ message: 'Voice playback does not match streamed delivery.', status: 409 });
      if (
        !pcm.length ||
        pcm.length % 2 ||
        pcm.length > MAX_AUDIO_CHUNK_BYTES ||
        playback.audioBytes + pcm.length > MAX_PLAYBACK_AUDIO_BYTES
      )
        throw new Error('Invalid voice playback audio chunk.');
      this.firstPlaybackByte(playback);
      playback.audioChunks.push(new Uint8Array(pcm));
      playback.audioBytes += pcm.length;
      this.wake();
    },
    sealPlaybackAudio: async (id, error) => {
      if (this.playback?.id !== id)
        throw new VoiceMediaRequestError({ message: 'Voice playback does not match.', status: 409 });
      if (this.playback.uploads.busy || this.closed)
        throw new VoiceMediaRequestError({ message: 'Voice playback audio is not ready to seal.', status: 409 });
      this.playback.audioSealed = true;
      this.playback.audioError = error;
      this.wake();
    },
    readPlayback: async (id) => {
      this.expireClientIfNeeded();
      if (this.playback?.id !== id)
        throw new VoiceMediaRequestError({ message: 'Voice playback does not match.', status: 409 });
      const playback = this.playback;
      if (!playback.result) await this.wait(AUDIO_WAIT_MS);
      // A silent client cannot keep the server's narration waiter alive past its 15-second lease.
      this.expireClientIfNeeded();
      return playback.result;
    },
    stopPlayback: async (id) => this.endPlayback(id, false),
    abortPlayback: async (id) => this.endPlayback(id, true),
  };

  private endPlayback(id: string, abort: boolean): void {
    if (this.playback?.id !== id)
      throw new VoiceMediaRequestError({ message: 'Voice playback does not match.', status: 409 });
    if (!this.playback.result) this.publish({ type: abort ? 'playback-abort' : 'playback-stop', playbackId: id });
  }

  private async startRealtime(activationId: string, instructions: string): Promise<void> {
    if (this.realtime?.activationId === activationId) {
      if (this.realtime.active) return;
      throw new VoiceMediaRequestError({ message: 'Live activation ended. Start a fresh activation.', status: 409 });
    }
    if (this.realtime?.active)
      throw new VoiceMediaRequestError({ message: 'Live voice is already active.', status: 409 });
    if (this.realtimeProvider === undefined)
      throw new VoiceMediaRequestError({ message: 'Live voice is unavailable on this host.', status: 503 });
    if (this.globalLive === undefined) await this.clientAvailableAfterWait('capture');
    const lifetime = this.clientSignal;
    const provider = this.realtimeProvider.select ? await this.realtimeProvider.select() : this.realtimeProvider;
    if (lifetime.aborted) throw new VoiceMediaRequestError({ message: 'Voice media changed.', status: 409 });
    if (provider.protocol === 'openai-realtime' && provider.controlTransport !== 'host-sideband')
      throw new VoiceMediaRequestError({ message: 'Live voice requires host-sideband control.', status: 503 });
    if (this.closed || this.retirement)
      throw new VoiceMediaRequestError({ message: 'Voice media transport is closed.', status: 503 });
    if (this.realtime?.active)
      throw new VoiceMediaRequestError({ message: 'Live voice is already active.', status: 409 });
    const client = this.client;
    const registration = this.globalLive === undefined ? this.currentOwnershipSnapshot().registration : undefined;
    // The media owner may be a browser or the native app; either must declare realtime media.
    if (
      !client ||
      !client.realtime ||
      (this.globalLive === undefined
        ? !this.clientAvailable('capture') || !registration?.eligible
        : this.now() - client.lastSeenAt > CLIENT_LEASE_MS || !this.globalLive.ready())
    )
      throw new VoiceMediaRequestError({ message: 'Live voice requires the active media owner.', status: 503 });
    if (
      (this.capture && ['active', 'stopping'].includes(this.capture.state)) ||
      (this.playback && this.playback.result === undefined)
    )
      throw new VoiceMediaRequestError({
        message: 'Stop legacy capture and playback before starting live voice.',
        status: 409,
      });
    this.assertMediaAvailable();
    const identity = {
      sessionId: this.sessionId,
      activationId: activationId,
      mediaLeaseId: registration?.leaseId ?? client.id,
      hubConnectionId: client.registration?.hubConnectionId,
      connectionId: client.connectionId,
    };
    this.realtime = new RealtimeMediaBroker({
      desktopSource: () => ({ registration: this.mediaRegistration, sessionId: this.globalLive?.workSessionId?.() }),
      onDiagnostic: () => this.telemetry?.recordEvent('voice.live.handoff_cleanup.failed', {}),
      supportsOutputSuppression: () => this.client?.outputSuppression === true,
      identity,
      instructions: instructions,
      provider,
      acquire: (session, workSessionId) => this.acquire(false, { session, provider, workSessionId }),
      retiring: () => {
        if (this.acquisition?.live) this.retireAcquisition();
      },
      clock: { now: this.now, setTimeout, setInterval, clear: (timer) => clearTimeout(timer) },
      ownsMedia: () =>
        this.matchesClient(client.id, client.connectionId) &&
        (this.globalLive === undefined
          ? this.currentOwnershipSnapshot().registration?.leaseId === registration?.leaseId
          : this.globalLive.ready()),
      publish: (command) => this.publish(command),
      purge: (generation, retired, suppressing) => {
        if (retired) {
          this.retiredCallGenerations.add(generation);
          if (this.retiredCallGenerations.size > MAX_EVENT_HISTORY)
            this.retiredCallGenerations.delete(this.retiredCallGenerations.values().next().value!);
        }
        for (let index = this.events.length - 1; index >= 0; index--) {
          const event = this.events[index]!;
          if (
            'callGenerationId' in event &&
            event.callGenerationId === generation &&
            (retired || event.type === 'realtime-send')
          ) {
            if (!suppressing) this.minEventCursor = Math.max(this.minEventCursor, event.sequence);
            this.events.splice(index, 1);
          }
        }
      },
    });
    try {
      this.realtime.start();
    } catch (error) {
      this.realtime.close();
      throw error;
    }
  }

  public readonly live: RealtimeHost = {
    start: async (id, instructions, signal) => {
      signal.throwIfAborted();
      await this.startRealtime(id, instructions);
      if (signal.aborted) {
        this.realtime?.close();
        signal.throwIfAborted();
      }
    },
    poll: async (id, after, signal) => {
      signal.throwIfAborted();
      return this.requireRealtime(id).poll(after);
    },
    onEvent: (id, cursor, listener) =>
      this.realtime?.activationId === id ? this.realtime.onEvent(cursor, listener) : () => undefined,
    send: async (id, messages, signal) => {
      signal.throwIfAborted();
      await this.requireRealtime(id).send(messages, signal);
    },
    control: async (id, action, signal) => {
      signal.throwIfAborted();
      this.requireRealtime(id).control(action);
    },
    stop: async (id) => {
      if (this.realtime?.activationId !== id) return;
      const acquisition = this.acquisition;
      await this.realtime.closeAsync();
      if (acquisition?.live && acquisition === this.acquisition) await this.releaseDevice();
    },
  };

  public desktopChannel(activationId: string, listener: Parameters<RealtimeMediaBroker['desktopChannel']>[0]) {
    return this.requireRealtime(activationId).desktopChannel(listener);
  }

  public async handoffRealtime(activationId: string, instructions: string, workSessionId?: string): Promise<void> {
    const broker = this.requireRealtime(activationId);
    if (this.mediaRelease) return broker.handoffReleasedRoute(instructions, workSessionId, () => this.releaseDevice());
    broker.handoffRoute(instructions);
    return broker.awaitHandoff();
  }

  public sealRealtime(activationId: string): void {
    this.requireRealtime(activationId).seal();
  }

  public approvalChanged(): void {
    if (!this.closed && this.globalLive) this.realtime?.approvalChanged();
  }

  /** Asks the browser holding this Live activation to show a session. */
  public openSession(activationId: string, sessionId: string): void {
    this.requireRealtime(activationId).openSession(sessionId);
  }

  private requireRealtime(id: string): RealtimeMediaBroker {
    if (this.closed || this.realtime?.activationId !== id)
      throw new VoiceMediaRequestError({ message: 'Live voice activation does not own this session.', status: 409 });
    return this.realtime;
  }

  /** Never substitute a background lease for the browser or app that requested activation. */
  public ownsBrowser(browser: { clientId: string; connectionId: string } | undefined): boolean {
    this.expireClientIfNeeded();
    return (
      browser !== undefined &&
      this.client !== undefined &&
      this.client.realtime &&
      this.client.id === browser.clientId &&
      this.client.connectionId === browser.connectionId
    );
  }

  public get browserConnected(): boolean {
    this.expireClientIfNeeded();
    return this.client?.realtime === true;
  }

  public get realtimeActive(): boolean {
    this.realtime?.check();
    return this.realtime?.active ?? false;
  }

  public readiness() {
    this.expireClientIfNeeded();
    return {
      closed: this.closed,
      capture: this.clientAvailable('capture'),
      playback: this.clientAvailable('playback'),
      realtime: !!this.realtimeProvider,
    };
  }

  private matchesClient(clientId: unknown, connectionId: unknown): clientId is string {
    return (
      validId(clientId) &&
      validId(connectionId) &&
      this.client?.id === clientId &&
      this.now() - this.client.lastSeenAt <= CLIENT_LEASE_MS &&
      this.client.connectionId === connectionId &&
      this.client.current?.() !== false
    );
  }

  private touchClient(): void {
    if (this.closed || !this.client) return;
    this.client.lastSeenAt = this.now();
    clearTimeout(this.clientLeaseTimer);
    this.clientLeaseTimer = setTimeout(() => this.expireClientIfNeeded(), CLIENT_LEASE_MS + 1);
  }

  private clientAvailable(capability: 'capture' | 'playback'): boolean {
    const client = this.client;
    if (
      this.closed ||
      client === undefined ||
      this.now() - client.lastSeenAt > CLIENT_LEASE_MS ||
      client.current?.() === false
    )
      return false;
    return client[capability];
  }

  /** The hub can grant a cold start before the selected browser has attached. */
  public async waitForCaptureRegistration(deadline: number): Promise<void> {
    const lifetime = this.clientSignal;
    const until = Math.min(deadline, performance.now() + this.clientConnectWaitMs);
    while (!this.client && !this.closed && !this.retirement && !lifetime.aborted) {
      const remaining = until - performance.now();
      if (remaining <= 0) break;
      await this.wait(remaining);
    }
    if (lifetime.aborted || !this.mediaRegistration || !this.clientAvailable('capture'))
      throw new VoiceMediaRequestError({ message: 'No capture-capable voice client is connected.', status: 503 });
  }

  private async clientAvailableAfterWait(capability: 'capture' | 'playback'): Promise<boolean> {
    if (this.closed || this.retirement)
      throw new VoiceMediaRequestError({ message: 'Voice media transport is closed.', status: 503 });
    if (this.clientAvailable(capability)) return true;
    if (this.clientConnectWaitMs > 0) await this.wait(this.clientConnectWaitMs);
    return this.clientAvailable(capability);
  }

  private expireClientIfNeeded(): void {
    if (!this.client) return;
    const inLease = this.now() - this.client.lastSeenAt <= CLIENT_LEASE_MS;
    if (inLease && this.client.current?.() !== false) return;
    this.client.endedBy = inLease ? 'registration_changed' : 'expired';
    this.client = undefined;
    this.releaseOwnership();
    this.failActiveClientWork('Voice media client lease expired.');
    this.displacedInstances.clear();
    this.publishOwnershipSnapshot();
    this.wake();
  }

  private publish(event: UnsequencedEvent<VoiceMediaClientEvent>): void {
    this.sequence += 1;
    this.events.push({ ...event, sequence: this.sequence } as VoiceMediaClientEvent);
    if (this.events.length > MAX_EVENT_HISTORY) this.events.splice(0, this.events.length - MAX_EVENT_HISTORY);
    this.wake();
    this.directEvents?.publish(VOICE_MEDIA_WAKE_TYPE, this.sessionId, this.directPayload(this.currentWake()));
  }

  private currentWake(): VoiceMediaWake {
    return {
      eventEpoch: this.eventEpoch,
      sequence: this.sequence,
      ...(this.client ? { deviceId: this.client.metadata.deviceId } : {}),
    };
  }

  private directPayload(payload: VoiceMediaWake | VoiceOwnershipSessionSnapshot) {
    const registration = this.mediaRegistration;
    // Hub events carry routing fields, never the host admission capability.
    return registration ? { ...payload, mediaRegistration: { ...registration } } : payload;
  }

  private publishOwnershipSnapshot(): void {
    const snapshot = this.currentOwnershipSnapshot();
    // Idle heartbeats must not consume a pending wake. Only its matching activation may use it.
    if (this.client) this.requestedDevice = undefined;
    // An authenticated mode request can route the initial wake before a media client attaches.
    // Never use this registration for client controls or as proof of capture ownership.
    const payload = this.requestedRegistration
      ? { ...snapshot, mediaRegistration: { ...this.requestedRegistration } }
      : this.directPayload(snapshot);
    this.directEvents?.publish(VOICE_OWNERSHIP_FRAME_TYPE, this.sessionId, payload);
  }

  private failActiveClientWork(message: string, preserveRealtime = false): void {
    this.retireAcquisition();
    this.clientLifetime.abort();
    this.clientLifetime = new AbortController();
    this.capture?.uploads.close();
    this.failPendingPlayback(message);
    if (!preserveRealtime) this.realtime?.close();
    if (this.requireRegistration) {
      this.capture = undefined;
      this.playback = undefined;
    }
    this.events.length = 0;
    this.minEventCursor = this.sequence;
    if (this.capture) {
      this.capture.batches = [];
      this.capture.queuedBytes = 0;
    }
    for (const pending of this.ownershipSlots.values())
      Deferred.doneUnsafe(pending.acknowledgement, Effect.fail(new VoiceRefusal({ message: message })));
    this.ownershipSlots.clear();
    this.delivering = undefined;
    if (this.capture !== undefined && this.capture.state !== 'stopped' && this.capture.state !== 'aborted') {
      this.capture.state = 'failed';
      this.capture.error ??= message;
    }
  }

  private wait(milliseconds: number): Promise<void> {
    return runRequest(Deferred.await(this.notification).pipe(Effect.timeoutOption(milliseconds), Effect.asVoid));
  }

  private releaseOwnership(): void {
    if (this.ownerHolder && this.realtime && this.sessionOwners)
      this.sessionOwners.revocations.register([this.sessionId], this.realtime.closeAsync());
    clearTimeout(this.clientLeaseTimer);
    this.clientLeaseTimer = undefined;
    if (this.ownerHolder) this.sessionOwners?.release(this.sessionId, this.ownerHolder);
    this.ownerHolder = undefined;
  }

  private wake(): void {
    const notification = this.notification;
    this.notification = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(notification, Effect.void);
  }
}

export function createVoiceMediaApi(options: VoiceMediaApiOptions): PoApiHandler {
  return new VoiceMediaBroker(options);
}

/** Standalone package API over an admitted host filesystem, which `PoApiContext` does not carry. */
export function createApi(
  fileSystem: FileSystem,
  hostCrypto?: { readonly timingSafeEqual: NonNullable<RealtimeRuntimeOptions['timingSafeEqual']> },
  path?: Pick<Path.Path, 'join' | 'resolve'>,
): PoApi {
  return {
    basePath: VOICE_MEDIA_API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      if (context.directEvents === undefined) throw new Error('Voice media API requires the session direct event bus.');
      return createVoiceMediaApi({
        requireRegistration: true,
        directEvents: context.directEvents,
        internalToken: context.internalToken,
        sessionId: context.sessionId,
        realtimeProvider: defaultRealtimeProvider(context, fileSystem, hostCrypto, path),
        hubToken: context.hubToken,
        mediaArbitration: context.mediaArbitration,
        resolveDeviceName: async (deviceId) => (await context.clientDevices?.get(deviceId))?.deviceName,
      });
    },
  };
}
