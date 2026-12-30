import {
  PO_CLIENT_METADATA_HEADER,
  MAX_PO_CLIENT_METADATA_ENCODED_BYTES,
  encodePoClientMetadata,
  poClientMetadataFrom,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import {
  poApiCallerFrom,
  type PoApi,
  type PoApiContext,
  type PoApiHandler,
  type PoPeerAgentRegistry,
} from '@agimon-ai/po-core/packageApi';
import {
  parseRemoteSessionReference,
  peerRequestHeaders,
  peerSessionReference,
  verifyPeerRequest,
  type SessionPeerConfig,
  type SessionPeerReplayGuardAsync,
} from '@agimon-ai/po-network';
import { type Path, Context, Effect, Schema, Semaphore } from 'effect';

import { VoiceRelayFailure } from '../../dataTypes/voiceServiceErrors';
import { VOICE_MEDIA_ROUTES } from '../../types/clientMedia';
import {
  MAX_HOP_BUDGET_MS,
  VOICE_PAIRED_COMMAND_TIMEOUT_MS,
  parseVoiceOwnershipAcknowledgement,
  parseVoiceOwnershipCommand,
  parseVoiceOwnershipRegistration,
  type VoiceOwnershipAcknowledgement,
  type VoiceOwnershipCommand,
  type VoiceOwnershipRegistration,
} from '../../types/voiceOwnership';
import { parseVoiceMediaRegistration } from '../clientMediaApi';
import { joinAudio } from '../voiceBytes';
import { voiceReceiptDigest } from '../voiceReceiptDigest';
import { VoiceSessionOwners } from '../voiceSessionOwners';
import { inboundAgent } from './agent';
import {
  PeerAuthority,
  type RemoteBinding,
  type VoicePeerRuntime,
  controlFetch,
  parseBinding,
  peerSessionFetch,
  readVoicePeerConfig,
  renewRemoteBinding,
  requireVoicePeerCrypto,
  revokeRemoteBinding,
  verifyBinding,
} from './grants';
import { mediaSessionWire, verifyMediaSession } from './mediaTransport';
export { requestPairedVoiceAgent, createAgentBindings, clearAgentBindings } from './agent';
export type { VoicePeerRuntime } from './grants';
const PEER_PATH = '/peer';
const PEER_OWNERSHIP_PATH = '/peer-ownership';
const PEER_AGENT_PATH = '/peer-agent';
const PEER_MEDIA_PATH = '/peer-media';
const MAX_AGENT_RESPONSE_BYTES = 128 * 1024;

const PEER_OWNERSHIP_ROUTE = '/api/plugins/voice/peer-ownership';
export const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BINDINGS = 512;
const DISCOVERY_LIMIT = 4;
const DISCOVERY_MS = 7_000;
export const PEER_REQUEST_MS = 7_000;

export interface VoicePeerRelayState {
  readonly authority: PeerAuthority;
  readonly promotedIds: Map<string, string>;
  readonly replay: () => SessionPeerReplayGuardAsync | undefined;
  readonly discoveryPermits: Semaphore.Semaphore;
  readonly brokers: Map<string, PoApiHandler>;
  readonly sessionOwners: VoiceSessionOwners;
  readonly bindings: Map<
    string,
    {
      caller: string;
      grant: string;
      registration: PoHubMediaRegistration;
      connectNonce: string;
      opening?: boolean;
      remote?: RemoteBinding;
      lease: { warm?: VoiceOwnershipRegistration; activationId?: string };
      deviceId: string;
      instanceId: string;
      hostId: string;
      sessionId: string;
      connectionId: string;
      expiresAt: number;
    }
  >;
  ownershipEndpoint?: VoicePeerOwnershipEndpoint;
  ownershipClient?: VoicePeerOwnershipClient;
}

export function createVoicePeerRelayState(
  hostPath: Path.Path,
  replay: VoicePeerRelayState['replay'] = () => undefined,
  runtime?: VoicePeerRuntime,
): VoicePeerRelayState {
  return {
    authority: new PeerAuthority(hostPath, runtime),
    promotedIds: new Map(),
    replay,
    discoveryPermits: Semaphore.makeUnsafe(DISCOVERY_LIMIT),
    brokers: new Map(),
    bindings: new Map(),
    sessionOwners: new VoiceSessionOwners(),
  };
}

const BINDING_TTL_MS = 5 * 60_000;

interface RelayRequest {
  targetSessionId: string;
  method: 'GET' | 'POST';
  path: string;
  headers: Array<[string, string]>;
  body: string;
}

export interface PairedVoiceOwnershipTarget {
  verifiedPrincipal?: string;
  sessionId: string;
  registration: VoiceOwnershipRegistration;
}

interface VoicePeerOwnershipEndpoint {
  registration?(sessionId: string, media: PoHubMediaRegistration): VoiceOwnershipRegistration | undefined;
  discover(verifiedPrincipal?: string): readonly PairedVoiceOwnershipTarget[];
  command(
    sessionId: string,
    command: VoiceOwnershipCommand,
    verifiedPrincipal?: string,
    media?: PoHubMediaRegistration,
  ): Promise<VoiceOwnershipAcknowledgement>;
}

export interface PairedVoiceDiscovery {
  coldTargets?: string[];
  targets: PairedVoiceOwnershipTarget[];
  skipped: ReadonlySet<string>;
}

interface VoicePeerOwnershipClient {
  discover(verifiedPrincipal?: string): Promise<PairedVoiceOwnershipTarget[]>;
  discoverRound?(signal?: AbortSignal, verifiedPrincipal?: string): Promise<PairedVoiceDiscovery | undefined>;
  command(
    sessionId: string,
    command: VoiceOwnershipCommand,
    verifiedPrincipal?: string,
    media?: PoHubMediaRegistration,
  ): Promise<VoiceOwnershipAcknowledgement>;
}

export function registerVoicePeerOwnership(
  state: VoicePeerRelayState,
  endpoint: VoicePeerOwnershipEndpoint,
): () => void {
  state.ownershipEndpoint = endpoint;
  return () => {
    if (state.ownershipEndpoint === endpoint) state.ownershipEndpoint = undefined;
  };
}

export function isPairedVoiceTargetGranted(
  hostPath: Path.Path,
  homeDirectory: string,
  reference: string,
  runtime?: VoicePeerRuntime,
): boolean {
  const target = parseRemoteSessionReference(reference);
  const config = readVoicePeerConfig(hostPath, homeDirectory, runtime);
  return (
    target !== undefined &&
    config?.peers.some(
      (peer) => peer.hostId === target.hostId && peer.allowedVoiceSessionIds.includes(target.sessionId),
    ) === true
  );
}

/** Host-owner identities are local to one host, never portable across a peer grant. */
function pairedMember(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const fields: unknown = JSON.parse(value);
    return (
      Array.isArray(fields) &&
      fields.length === 5 &&
      fields[0] === 'member' &&
      typeof fields[1] === 'string' &&
      fields[1].length > 0 &&
      typeof fields[2] === 'string' &&
      fields[2].length > 0 &&
      (fields[3] === null || typeof fields[3] === 'string') &&
      Number.isSafeInteger(fields[4]) &&
      fields[4] > 0 &&
      JSON.stringify(fields) === value
    );
  } catch {
    return false;
  }
}

/** Keep the array contract for callers that do not manage leases. */
export async function discoverPairedVoiceTargets(
  state: VoicePeerRelayState,
  verifiedPrincipal?: string,
): Promise<PairedVoiceOwnershipTarget[]> {
  return (await discoverPairedVoiceRound(state, undefined, verifiedPrincipal))?.targets ?? [];
}

export async function discoverPairedVoiceRound(
  state: VoicePeerRelayState,
  signal?: AbortSignal,
  verifiedPrincipal?: string,
): Promise<PairedVoiceDiscovery | undefined> {
  if (!pairedMember(verifiedPrincipal)) return undefined;
  const client = state.ownershipClient;
  const result = client?.discoverRound
    ? await client.discoverRound(signal, verifiedPrincipal)
    : { targets: client ? await client.discover(verifiedPrincipal) : [], skipped: new Set<string>() };
  return signal?.aborted || client !== state.ownershipClient ? undefined : result;
}

function sameRegistration(a: PoHubMediaRegistration, b: PoHubMediaRegistration) {
  return (
    a.registrationId === b.registrationId &&
    a.registrationGeneration === b.registrationGeneration &&
    a.hubConnectionId === b.hubConnectionId &&
    a.mediaConnectionId === b.mediaConnectionId &&
    a.verifiedPrincipal === b.verifiedPrincipal &&
    a.originHostId === b.originHostId &&
    a.logicalDeviceId === b.logicalDeviceId &&
    a.instanceId === b.instanceId
  );
}
export function pairedVoiceMediaAuthorized(
  state: VoicePeerRelayState,
  sessionId: string,
  media: PoHubMediaRegistration,
) {
  state.authority.observePeerConfig();
  return [...state.authority.grants.values()].some(
    (row) => row.sessionId === sessionId && row.registration && sameRegistration(media, row.registration),
  );
}
function promoted(state: VoicePeerRelayState, reference: string, media: PoHubMediaRegistration) {
  const config = state.authority.observePeerConfig();
  return [...state.bindings.values()].reverse().find((binding) => {
    const peer = config?.peers.find((row) => row.hostId === binding.hostId);
    return (
      peer &&
      state.authority.epoch(peer, binding.sessionId) === binding.grant &&
      binding.remote &&
      binding.remote.session.expiresAt > Date.now() &&
      binding.expiresAt > Date.now() &&
      peerSessionReference(binding.hostId, binding.sessionId) === reference &&
      sameRegistration(media, binding.registration)
    );
  });
}
export function warmPairedVoiceTarget(state: VoicePeerRelayState, reference: string, media: PoHubMediaRegistration) {
  return promoted(state, reference, media)?.lease.warm;
}
export async function checkColdPairedVoiceTarget(
  state: VoicePeerRelayState,
  reference: string,
  verifiedPrincipal?: string,
) {
  const target = parseRemoteSessionReference(reference);
  const config = state.authority.observePeerConfig();
  const peer = config?.peers.find((candidate) => candidate.hostId === target?.hostId);
  if (
    !config ||
    !target ||
    !peer?.allowedVoiceSessionIds.includes(target.sessionId) ||
    !pairedMember(verifiedPrincipal)
  )
    return false;
  const epoch = state.authority.epoch(peer, target.sessionId);
  try {
    const result = await ownershipRequest(
      config.hostId,
      peer,
      JSON.stringify({
        operation: 'check-cold-target',
        sessionId: target.sessionId,
        verifiedPrincipal,
        nonce: crypto.randomUUID(),
      }),
      AbortSignal.timeout(PEER_REQUEST_MS),
      state.authority.runtime,
    );
    state.authority.observePeerConfig();
    return result.status === 200 && epoch === state.authority.epoch(peer, target.sessionId);
  } catch {
    return false;
  }
}

export async function sendPairedVoiceOwnershipCommand(
  state: VoicePeerRelayState,
  sessionId: string,
  command: VoiceOwnershipCommand,
  verifiedPrincipal?: string,
  media?: PoHubMediaRegistration,
): Promise<VoiceOwnershipAcknowledgement> {
  if (!pairedMember(verifiedPrincipal)) throw new Error('Paired Voice principal is required.');
  if (state.ownershipClient === undefined) throw new Error('Paired Voice ownership transport is unavailable.');
  const client = state.ownershipClient;
  const result = await client.command(sessionId, command, verifiedPrincipal, media);
  if (state.ownershipClient !== client) throw new Error('Paired Voice ownership transport expired.');
  return result;
}

type ResolveRegistration = (client: PoClientMetadata, rotate?: boolean) => PoHubMediaRegistration | undefined;

function controller(request: Request, resolve?: ResolveRegistration, rotate = false) {
  const caller = poApiCallerFrom(request.headers);
  const origin = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
  if (!caller || origin.status !== 'ok') return undefined;
  const registration = parseVoiceMediaRegistration(resolve?.(origin.metadata, rotate));
  if (!registration) return undefined;
  const key = JSON.stringify([
    registration.verifiedPrincipal,
    registration.originHostId,
    registration.registrationId,
    registration.registrationGeneration,
    registration.hubConnectionId,
    registration.mediaConnectionId,
    registration.logicalDeviceId,
    registration.instanceId,
    caller.locality,
    caller.locality === 'remote' ? caller.deviceId : null,
    caller.via?.callingHostId,
    caller.via?.grantId,
  ]);
  return { key, registration, via: caller.via };
}

function grantKey(hostId: string, peer: Peer, sessionId: string) {
  return voiceReceiptDigest([hostId, peer.hostId, sessionId, peer.secret]);
}

function requestIdentity(input: RelayRequest): { connectionId?: string; activationId?: string } {
  const url = new URL(input.path, 'http://po.local');
  // These proof bodies have strict schemas. Bind them through the signed URL instead.
  if (
    input.method === 'POST' &&
    (url.pathname === VOICE_MEDIA_ROUTES.clientDeviceReleased || url.pathname === VOICE_MEDIA_ROUTES.clientDictationAck)
  ) {
    const ids = url.searchParams.getAll('connectionId');
    return ids.length === 1 ? { connectionId: ids[0] } : {};
  }
  if (input.method === 'GET' || url.pathname === VOICE_MEDIA_ROUTES.clientAudio)
    return {
      connectionId: url.searchParams.get('connectionId') ?? undefined,
      activationId: url.searchParams.get('activationId') ?? undefined,
    };
  try {
    const decoded = record(JSON.parse(new TextDecoder().decode(decodeBody(input.body))) as unknown);
    return {
      connectionId: typeof decoded?.connectionId === 'string' ? decoded.connectionId : undefined,
      activationId: typeof decoded?.activationId === 'string' ? decoded.activationId : undefined,
    };
  } catch {
    return {};
  }
}

export function error(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function relayRequest(value: unknown): RelayRequest | undefined {
  const input = record(value);
  if (!input) return undefined;
  if (typeof input.targetSessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.targetSessionId))
    return undefined;
  if (input.method !== 'GET' && input.method !== 'POST') return undefined;
  if (typeof input.path !== 'string' || !input.path.startsWith('/client/')) return undefined;
  let url: URL;
  try {
    url = new URL(input.path, 'http://po.local');
  } catch {
    return undefined;
  }
  if (url.origin !== 'http://po.local' || !url.pathname.startsWith('/client/')) return undefined;
  if (
    !Array.isArray(input.headers) ||
    input.headers.length > 32 ||
    input.headers.some(
      (entry) =>
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        typeof entry[1] !== 'string' ||
        entry[0].length > 100 ||
        entry[1].length >
          (entry[0].toLowerCase() === PO_CLIENT_METADATA_HEADER ? MAX_PO_CLIENT_METADATA_ENCODED_BYTES : 1_000),
    ) ||
    typeof input.body !== 'string'
  )
    return undefined;
  const origins = (input.headers as Array<[string, string]>).filter(
    ([name]) => name.toLowerCase() === PO_CLIENT_METADATA_HEADER,
  );
  if (origins.length > 1 || (origins.length === 1 && poClientMetadataFrom({ header: origins[0]![1] }).status !== 'ok'))
    return undefined;
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = decodeBody(input.body);
  } catch {
    return undefined;
  }
  if (body.byteLength > MAX_REQUEST_BYTES) return undefined;
  return {
    targetSessionId: input.targetSessionId,
    method: input.method,
    path: `${url.pathname}${url.search}`,
    headers: input.headers as Array<[string, string]>,
    body: input.body,
  };
}

export const runRelay = Effect.runPromiseWith(Context.empty());

// The reader belongs to this request, including early exits on untrusted sizes.
const boundedBytes = Effect.fnUntraced(function* (message: Request | Response, limit: number) {
  const oversized = Number(message.headers.get('content-length')) > limit;
  const stream = message.body;
  if (!stream) return oversized ? undefined : new Uint8Array(0);
  let consumed = false;
  const reader = yield* Effect.acquireRelease(
    Effect.try({ try: () => stream.getReader(), catch: (cause) => new VoiceRelayFailure({ cause }) }),
    (reader) =>
      Effect.sync(() => {
        // A remote sender need not cooperate with cancellation. Do not wait for it.
        if (!consumed) void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
  if (oversized) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const chunk = yield* tryVoicePeerRelay(() => reader.read());
    if (chunk.done) {
      consumed = true;
      return joinAudio(chunks);
    }
    size += chunk.value.byteLength;
    if (size > limit) return undefined;
    if (chunk.value.byteLength) chunks.push(chunk.value);
  }
}, Effect.scoped);

const boundedBody = Effect.fnUntraced(function* (request: Request) {
  const bytes = yield* boundedBytes(request, MAX_REQUEST_BYTES);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
});

export const boundedResponse: (response: Response) => Effect.Effect<Response, VoiceRelayFailure> = Effect.fnUntraced(
  function* (response: Response) {
    const bytes = yield* boundedBytes(response, MAX_AGENT_RESPONSE_BYTES);
    if (bytes === undefined) return error(502, 'Pi Voice agent response exceeded the relay limit.');
    if (!response.body) return new Response(null, { status: response.status });
    return new Response(bytes, {
      status: response.status,
      headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
    });
  },
);

export function registerVoicePeerAgent(
  registry: PoPeerAgentRegistry | undefined,
  sessionId: string,
  agent: { fetch(request: Request): Promise<Response> },
  hubToken: string,
): () => void {
  if (!registry) throw new Error('Voice peer agent host registry is unavailable.');
  return registry.register(sessionId, agent, hubToken);
}

const dispatchLocal = Effect.fnUntraced(function* (
  state: VoicePeerRelayState,
  input: RelayRequest,
  registration: PoHubMediaRegistration,
  signal?: AbortSignal,
) {
  const broker = state.brokers.get(input.targetSessionId);
  if (!broker) return error(404, 'Target Voice session is unavailable.');
  const headers = new Headers();
  for (const [name, value] of input.headers) {
    const normalized = name.toLowerCase();
    if (normalized === 'content-type' || normalized.startsWith('x-po-voice-activity-'))
      headers.append(normalized, value);
    else if (normalized === PO_CLIENT_METADATA_HEADER) {
      const origin = poClientMetadataFrom({ header: value });
      if (origin.status !== 'ok') return error(400, 'Invalid paired Voice origin metadata.');
      headers.set(PO_CLIENT_METADATA_HEADER, encodePoClientMetadata(origin.metadata));
    }
  }
  const metadata = poClientMetadataFrom({ header: headers.get(PO_CLIENT_METADATA_HEADER) });
  if (
    metadata.status !== 'ok' ||
    metadata.metadata.deviceId !== registration.logicalDeviceId ||
    metadata.metadata.instanceId !== registration.instanceId
  )
    return error(403, 'Invalid paired Voice registration.');

  const response = yield* tryVoicePeerRelay(async () =>
    broker.fetch(
      new Request(new URL(input.path, 'http://po.local'), {
        method: input.method,
        signal,
        headers,
        ...(input.method === 'POST' ? { body: decodeBody(input.body) } : {}),
      }),
      undefined,
      {
        resolveMediaRegistration: (client) =>
          !signal?.aborted &&
          client.deviceId === registration.logicalDeviceId &&
          client.instanceId === registration.instanceId
            ? registration
            : undefined,
      },
    ),
  );
  const body = yield* boundedBytes(response, MAX_RESPONSE_BYTES);
  if (state.brokers.get(input.targetSessionId) !== broker) return error(403, 'Voice broker expired.');
  if (body === undefined) return error(502, 'Target Voice response exceeded the relay limit.');
  return Response.json({
    status: response.status,
    headers: [...response.headers.entries()].filter(([name]) => {
      const normalized = name.toLowerCase();
      return (
        normalized === 'content-type' || normalized === 'x-po-playback-state' || normalized.startsWith('x-po-voice-')
      );
    }),
    body: Schema.encodeSync(Schema.Uint8ArrayFromBase64)(body),
  });
});

const authenticatePeer = Effect.fnUntraced(function* (
  state: VoicePeerRelayState,
  config: SessionPeerConfig,
  request: Request,
  body: string,
) {
  const hostCrypto = state.authority.runtime?.hostCrypto;
  if (!hostCrypto) return undefined;
  const peer = verifyPeerRequest(config, request, body, undefined, hostCrypto);
  if (!peer) return undefined;
  const replayGuard = state.replay();
  if (!replayGuard) return undefined;
  // Admission must not transfer a signature to a replacement grant.
  const payload = jsonRecord(body);
  const target = payload?.sessionId ?? payload?.targetSessionId;
  const ids = payload?.operation === 'discover' || typeof target !== 'string' ? peer.allowedVoiceSessionIds : [target];
  const epochs = ids.map((id) => state.authority.epoch(peer, id));
  const result = yield* tryVoicePeerRelay(() => replayGuard.admitResult(request));
  if (result === 'capacity_exceeded')
    return Response.json({ error: result }, { status: 503, headers: { 'Retry-After': '1' } });
  if (result !== 'accepted') return undefined;
  state.authority.observePeerConfig();
  if (ids.some((id, i) => epochs[i] !== state.authority.epoch(peer, id))) return error(403, 'Voice grant expired.');
  return peer;
});

const sessionRoutes: readonly string[] = [
  VOICE_MEDIA_ROUTES.clientAudio,
  VOICE_MEDIA_ROUTES.clientEvents,
  VOICE_MEDIA_ROUTES.clientHeartbeat,
  VOICE_MEDIA_ROUTES.clientPlaybackAudio,
  VOICE_MEDIA_ROUTES.clientPlaybackResult,
  VOICE_MEDIA_ROUTES.clientCaptureStopped,
  VOICE_MEDIA_ROUTES.clientDeviceReleased,
];
function initialConnect(input: RelayRequest) {
  const url = new URL(input.path, 'http://po.local');
  return (
    input.method === 'POST' &&
    url.pathname === VOICE_MEDIA_ROUTES.clientConnect &&
    !url.searchParams.has('refreshCapabilities')
  );
}
function jsonRecord(body: string) {
  try {
    return record(JSON.parse(body));
  } catch {
    return undefined;
  }
}
function decodedRecord(body: string) {
  try {
    return jsonRecord(new TextDecoder().decode(decodeBody(body)));
  } catch {
    return undefined;
  }
}

const inboundMedia = Effect.fnUntraced(function* (state: VoicePeerRelayState, context: PoApiContext, request: Request) {
  const { authority } = state;
  const path = new URL(request.url).pathname;
  const high = path === PEER_MEDIA_PATH;
  const body = yield* boundedBody(request);
  if (body === undefined) return error(413, 'Voice relay request is too large.');
  const config = authority.observePeerConfig();
  if (!config) return error(503, 'Paired Voice is not configured.');
  let peer: Peer | undefined;
  const sessionId = request.headers.get('x-po-voice-media-session');
  const admitted = sessionId ? authority.sessions.get(sessionId) : undefined;
  if (high) {
    if (!admitted) return error(403, 'Voice session expired.');
    if (!(yield* tryVoicePeerRelay(() => verifyMediaSession(request, body, admitted.session))))
      return error(401, 'Invalid Voice session signature.');
    peer = config.peers.find((row) => row.hostId === admitted.peerId);
  } else {
    const authenticated = yield* authenticatePeer(state, config, request, body);
    if (authenticated instanceof Response) return authenticated;
    peer = authenticated;
  }
  if (!peer) return error(401, 'Paired Voice request is unauthorized or replayed.');
  const input = jsonRecord(body);
  if (!input) return error(400, 'Invalid paired Voice payload.');
  const id = input.sessionId ?? input.targetSessionId;
  if (typeof id !== 'string' || !peer.allowedVoiceSessionIds.includes(id))
    return error(403, 'Peer has no Voice grant.');
  const epoch = authority.epoch(peer, id);
  authority.observePeerConfig();
  if (!epoch || epoch !== authority.epoch(peer, id)) return error(403, 'Voice grant expired.');
  const operation = input.operation;
  if (path === PEER_PATH && operation === 'authorize-binding' && input.scopeKind === 'agent') {
    const agent = context.peerAgents?.get(id);
    if (!agent) return error(404, 'Target Pi Voice agent is unavailable.');
    let client: PoClientMetadata | undefined;
    if (input.client !== undefined) {
      const parsed = poClientMetadataFrom({ header: typeof input.client === 'string' ? input.client : undefined });
      if (parsed.status !== 'ok') return error(400, 'Invalid Voice client.');
      client = parsed.metadata;
    }
    const grant = yield* tryVoicePeerRelay(() => authority.issue(peer, id, 'agent', undefined, client));
    if (!grant) return error(503, 'Voice session unavailable.');
    if (context.peerAgents?.get(id)?.hubToken !== agent.hubToken) {
      authority.drop(grant);
      return error(403, 'Agent changed.');
    }
    grant.agentToken = agent.hubToken;
    return Response.json({
      destinationBinding: grant.destinationBinding,
      mediaSession: mediaSessionWire(grant.session),
    });
  }
  if (path === PEER_PATH && operation === 'open-media-session') {
    const relay = relayRequest(input);
    if (!relay || relay.targetSessionId !== id || !initialConnect(relay))
      return error(400, 'Invalid Voice session request.');
    const origin = parseVoiceMediaRegistration(input.registration);
    if (!origin || origin.originHostId !== peer.hostId) return error(403, 'Invalid paired Voice registration.');
    const scope = yield* tryVoicePeerRelay(() => grantKey(config.hostId, peer, id));
    if (epoch !== authority.epoch(peer, id)) return error(403, 'Voice grant expired.');
    const registration = {
      ...origin,
      registrationId: crypto.randomUUID(),
      mediaConnectionId: crypto.randomUUID(),
      verifiedPrincipal: JSON.stringify(['voice-peer', scope, origin.verifiedPrincipal]),
    };
    const grant = yield* tryVoicePeerRelay(() => authority.issue(peer, id, 'media', registration));
    if (!grant) return error(503, 'Voice session unavailable.');
    // Fence only the connection issued by this grant. ClientMediaApi checks the
    // registration and connection again after reading the disconnect payload.
    const broker = state.brokers.get(id);
    grant.lifetime.signal.addEventListener(
      'abort',
      () => {
        if (!broker || state.brokers.get(id) !== broker) return;
        const disconnect = {
          ...relay,
          path: VOICE_MEDIA_ROUTES.clientDisconnect,
          body: btoa(
            JSON.stringify({ clientId: registration.instanceId, connectionId: registration.mediaConnectionId }),
          ),
        };
        void runRelay(dispatchLocal(state, disconnect, registration)).catch(() => undefined);
      },
      { once: true },
    );
    const result = yield* dispatchLocal(state, relay, registration, grant.lifetime.signal).pipe(
      Effect.orElseSucceed(() => error(503, 'Voice session unavailable.')),
    );
    authority.observePeerConfig();
    if (grant.lifetime.signal.aborted) return error(403, 'Voice session expired.');
    if (!result.ok) {
      authority.drop(grant);
      return result;
    }
    const response = record(yield* tryVoicePeerRelay(() => result.json()));
    if (!response || response.status !== 200) {
      authority.drop(grant);
      return Response.json({ response });
    }
    authority.observePeerConfig();
    if (grant.lifetime.signal.aborted) return error(403, 'Voice session expired.');
    const warmRegistration = state.ownershipEndpoint?.registration?.(id, registration);
    return Response.json({
      response,
      warmRegistration,
      destinationBinding: grant.destinationBinding,
      mediaSession: mediaSessionWire(grant.session),
    });
  }
  const grant =
    typeof input.destinationBinding === 'string' ? authority.grants.get(input.destinationBinding) : undefined;
  if (
    !grant ||
    grant.peerId !== peer.hostId ||
    grant.sessionId !== id ||
    (high && (grant !== admitted || sessionId !== grant.session.mediaSessionId))
  )
    return error(403, 'Voice binding expired.');
  if (
    grant.scopeKind === 'agent' &&
    (!grant.agentToken || grant.agentToken !== context.peerAgents?.get(id)?.hubToken)
  ) {
    authority.drop(grant);
    return error(403, 'Voice agent expired.');
  }
  if (path === PEER_PATH && (operation === 'revoke-binding' || operation === 'close-media-session')) {
    authority.drop(grant);
    return new Response(null, { status: 204 });
  }
  if (path === PEER_PATH && operation === 'renew-' + grant.scopeKind + '-session') {
    authority.renew(grant);
    return Response.json({ mediaSession: mediaSessionWire(grant.session) });
  }
  if ((path === PEER_PATH && operation === 'verify-binding') || (high && operation === 'verify-session'))
    return new Response(null, { status: 204 });
  if (grant.scopeKind === 'agent') {
    if (path === PEER_PATH || typeof input.path !== 'string') return error(403, 'Invalid agent scope.');
    if (!URL.canParse(input.path, 'http://po.local')) return error(400, 'Invalid agent route.');
    const route = new URL(input.path, 'http://po.local').pathname;
    if (high !== ['/live/agent/results', '/live/agent/results/ack'].includes(route))
      return error(403, 'Invalid agent transport.');
    if ((grant.client ? encodePoClientMetadata(grant.client) : undefined) !== input.clientMetadata)
      return error(403, 'Agent identity changed.');
    const result = yield* inboundAgent(
      state,
      context,
      peer,
      input,
      high ? AbortSignal.any([request.signal, grant.lifetime.signal]) : grant.lifetime.signal,
    );
    authority.observePeerConfig();
    return grant.lifetime.signal.aborted ? error(403, 'Voice grant expired.') : result;
  }
  const relay = relayRequest(input);
  if (
    path === PEER_AGENT_PATH ||
    !relay ||
    relay.targetSessionId !== id ||
    !grant.registration ||
    initialConnect(relay) ||
    requestIdentity(relay).connectionId !== grant.registration.mediaConnectionId ||
    high !== sessionRoutes.includes(new URL(relay.path, 'http://po.local').pathname)
  )
    return error(403, 'Invalid media scope.');
  const result = yield* dispatchLocal(
    state,
    relay,
    grant.registration,
    AbortSignal.any([request.signal, grant.lifetime.signal]),
  );
  authority.observePeerConfig();
  if (grant.lifetime.signal.aborted) return error(403, 'Voice grant expired.');
  if (!result.ok) return result;
  const response = yield* tryVoicePeerRelay(() => result.json());
  return Response.json({ response, warmRegistration: state.ownershipEndpoint?.registration?.(id, grant.registration) });
});

function pairedCommand(command: VoiceOwnershipCommand): boolean {
  if (!command.handoffId || command.action === 'catalog') return false;
  if (command.action === 'deactivate' || command.action === 'fence') return true;
  return command.commitMode === 'origin_commit' && !!command.activationRequestId && !!command.commitToken;
}

const inboundOwnership = Effect.fnUntraced(function* (
  state: VoicePeerRelayState,
  context: PoApiContext,
  request: Request,
) {
  if (!context.homeDirectory) return error(503, 'Paired Voice is not configured.');
  const body = yield* boundedBody(request);
  const config = state.authority.observePeerConfig();
  if (!config || body === undefined) return error(503, 'Paired Voice is not configured.');
  const peer = yield* authenticatePeer(state, config, request, body);
  if (peer instanceof Response) return peer;
  if (!peer) return error(401, 'Paired Voice request is unauthorized or replayed.');
  let input: Record<string, unknown> | undefined;
  try {
    input = record(JSON.parse(body) as unknown);
  } catch {
    input = undefined;
  }
  const verifiedPrincipal = input?.verifiedPrincipal;
  if (!pairedMember(verifiedPrincipal)) return error(403, 'Paired Voice principal is required.');
  if (input?.operation === 'check-cold-target')
    return typeof input.sessionId === 'string' &&
      peer.allowedVoiceSessionIds.includes(input.sessionId) &&
      state.brokers.has(input.sessionId)
      ? Response.json({ ok: true })
      : error(403, 'Voice target unavailable.');
  if (input?.operation === 'discover') {
    // A peer can bootstrap only its own registration, never a local one.
    return Response.json({
      targets: [],
      coldTargets: peer.allowedVoiceSessionIds.filter((id) => state.brokers.has(id)),
    });
  }
  if (input?.operation === 'command' && typeof input.sessionId === 'string') {
    if (!peer.allowedVoiceSessionIds.includes(input.sessionId)) return error(403, 'Peer has no Voice grant.');
    const command = parseVoiceOwnershipCommand(input.command);
    const budget = input.remainingBudgetMs;
    if (
      !command ||
      !pairedCommand(command) ||
      command.transactionDeadlineMono !== undefined ||
      typeof budget !== 'number' ||
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > MAX_HOP_BUDGET_MS ||
      !state.ownershipEndpoint
    )
      return error(400, 'Paired Voice ownership command is invalid.');
    // Signed timestamps are for replay admission only. Monotonic clocks are host-local.
    const transactionDeadlineMono = performance.now() + budget;
    const grant =
      typeof input.destinationBinding === 'string' ? state.authority.grants.get(input.destinationBinding) : undefined;
    if (!grant?.registration || grant.peerId !== peer.hostId || grant.sessionId !== input.sessionId)
      return error(403, 'Voice activation is unbound.');
    state.authority.observePeerConfig();
    if (grant.lifetime.signal.aborted) return error(403, 'Voice grant expired.');
    const registration = grant.registration;
    const endpoint = state.ownershipEndpoint;
    const sessionId = input.sessionId;
    const acknowledgement = yield* tryVoicePeerRelay(() =>
      endpoint.command(
        sessionId,
        {
          ...command,
          transactionDeadlineMono,
          controllerId: `peer:${peer.hostId}:${command.controllerId!}`,
        },
        registration.verifiedPrincipal,
        registration,
      ),
    ).pipe(Effect.orElseSucceed(() => undefined));
    if (!acknowledgement) return error(403, 'Voice ownership unavailable.');
    state.authority.observePeerConfig();
    if (grant.lifetime.signal.aborted) return error(403, 'Voice activation expired.');
    if (endpoint !== state.ownershipEndpoint) return error(403, 'Paired Voice endpoint expired.');
    if (performance.now() >= transactionDeadlineMono) return error(408, 'Paired Voice command expired.');
    if (command.action === 'fence' && acknowledgement.ok) state.authority.drop(grant);
    return Response.json(acknowledgement);
  }
  return error(400, 'Paired Voice ownership request is invalid.');
});

function connectionKey(caller: string, host: string, session: string, connection: string) {
  return JSON.stringify([caller, host, session, connection]);
}
function forgetBinding(state: VoicePeerRelayState, id: string) {
  const row = state.bindings.get(id);
  if (!row) return;
  const key = connectionKey(row.caller, row.hostId, row.sessionId, row.connectionId);
  if (state.promotedIds.get(key) === id) state.promotedIds.delete(key);
  state.bindings.delete(id);
}
function pruneBindings(state: VoicePeerRelayState, now = Date.now()): void {
  for (const [id, binding] of state.bindings)
    if (binding.expiresAt <= now || (binding.remote && binding.remote.session.expiresAt <= now))
      forgetBinding(state, id);
  while (state.bindings.size > MAX_BINDINGS) {
    const oldest = state.bindings.keys().next().value;
    if (oldest === undefined) break;
    forgetBinding(state, oldest);
  }
}

const createBinding = Effect.fnUntraced(function* (
  state: VoicePeerRelayState,
  context: PoApiContext,
  request: Request,
  resolve?: ResolveRegistration,
) {
  const caller = controller(request, resolve);
  if (!caller) return error(401, 'Authenticated controller identity is required.');
  if (!context.homeDirectory) return error(503, 'Paired Voice is not configured.');
  let input: Record<string, unknown> | undefined;
  try {
    const body = yield* boundedBody(request).pipe(Effect.catch(() => Effect.succeed(undefined)));
    input = record(JSON.parse(body ?? '') as unknown);
  } catch {
    input = undefined;
  }
  const target = typeof input?.target === 'string' ? parseRemoteSessionReference(input.target) : undefined;
  const connectionId = typeof input?.connectionId === 'string' ? input.connectionId : undefined;
  if (!target || !connectionId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(connectionId))
    return error(400, 'Voice binding request is invalid.');
  const origin = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
  if (origin.status !== 'ok' || !origin.metadata.instanceId)
    return error(400, 'Voice binding requires client instance metadata.');
  const config = readVoicePeerConfig(state.authority.path, context.homeDirectory, state.authority.runtime);
  const peer = config?.peers.find((candidate) => candidate.hostId === target.hostId);
  if (!config || !peer?.allowedVoiceSessionIds.includes(target.sessionId))
    return error(403, 'Remote Voice target is not granted.');
  if (
    origin.metadata.deviceId !== caller.registration.logicalDeviceId ||
    origin.metadata.instanceId !== caller.registration.instanceId
  )
    return error(403, 'Voice media origin binding mismatch.');
  const grant = state.authority.epoch(peer, target.sessionId);
  if (!grant || controller(request, resolve)?.key !== caller.key)
    return error(403, 'Voice media registration expired.');
  pruneBindings(state);
  const binding = crypto.randomUUID();
  const expiresAt = Date.now() + BINDING_TTL_MS;
  const key = connectionKey(caller.key, target.hostId, target.sessionId, connectionId);
  const oldId = state.promotedIds.get(key);
  if (oldId || input?.renewBinding !== undefined) {
    const old = oldId ? state.bindings.get(oldId) : undefined;
    const requested = typeof input?.renewBinding === 'string' ? state.bindings.get(input.renewBinding) : undefined;
    if (!old?.remote || old.grant !== grant || (input?.renewBinding !== undefined && requested?.remote !== old.remote))
      return error(403, 'Voice renewal denied.');
    old.expiresAt = Math.min(old.expiresAt, Date.now() + 10000);
    state.bindings.set(binding, { ...old, expiresAt });
    state.promotedIds.set(key, binding);
    pruneBindings(state);
    return Response.json({ binding, expiresAt });
  }
  state.bindings.set(binding, {
    caller: caller.key,
    grant,
    registration: caller.registration,
    connectNonce: connectionId,
    lease: {},
    deviceId: origin.metadata.deviceId,
    instanceId: origin.metadata.instanceId,
    hostId: target.hostId,
    sessionId: target.sessionId,
    connectionId,
    expiresAt,
  });
  pruneBindings(state);
  return Response.json({ binding, expiresAt });
});

const outbound = Effect.fnUntraced(function* (
  state: VoicePeerRelayState,
  context: PoApiContext,
  request: Request,
  resolve?: ResolveRegistration,
) {
  const caller = controller(request, resolve);
  if (!caller) return error(401, 'Authenticated controller identity is required.');
  if (!context.homeDirectory) return error(503, 'Paired Voice is not configured.');
  pruneBindings(state);
  const bindingId = new URL(request.url).searchParams.get('binding');
  const binding = bindingId === null ? undefined : state.bindings.get(bindingId);
  if (!binding || binding.caller !== caller.key) return error(403, 'Voice media binding is invalid or expired.');
  const origin = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
  if (
    origin.status !== 'ok' ||
    origin.metadata.deviceId !== binding.deviceId ||
    origin.metadata.instanceId !== binding.instanceId
  )
    return error(403, 'Voice media origin binding mismatch.');
  const config = readVoicePeerConfig(state.authority.path, context.homeDirectory, state.authority.runtime);
  const peer = config?.peers.find((candidate) => candidate.hostId === binding.hostId);
  if (!config || !peer?.allowedVoiceSessionIds.includes(binding.sessionId))
    return error(403, 'Remote Voice target is not granted.');
  const body = yield* boundedBody(request);
  if (body === undefined) return error(413, 'Voice relay request is too large.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return error(400, 'Voice relay request is invalid.');
  }
  const input = relayRequest({ ...record(parsed), targetSessionId: binding.sessionId });
  const identity = input === undefined ? {} : requestIdentity(input);
  if (!input || identity.connectionId !== binding.connectionId) return error(400, 'Voice relay binding mismatch.');
  const innerOrigin = poClientMetadataFrom({
    header: input.headers.find(([name]) => name.toLowerCase() === PO_CLIENT_METADATA_HEADER)?.[1],
  });
  if (
    innerOrigin.status !== 'ok' ||
    innerOrigin.metadata.deviceId !== binding.deviceId ||
    innerOrigin.metadata.instanceId !== binding.instanceId
  )
    return error(403, 'Voice relay origin binding mismatch.');
  input.headers = input.headers.filter(([name]) => name.toLowerCase() !== PO_CLIENT_METADATA_HEADER);
  input.headers.push([PO_CLIENT_METADATA_HEADER, encodePoClientMetadata(innerOrigin.metadata)]);
  if (identity.activationId !== undefined) {
    if (binding.lease.activationId !== undefined && binding.lease.activationId !== identity.activationId)
      return error(403, 'Voice relay activation binding mismatch.');
    binding.lease.activationId = identity.activationId;
  }
  const path = new URL(input.path, 'http://po.local').pathname;
  const initial = initialConnect(input);
  const high = sessionRoutes.includes(path);
  const home = context.homeDirectory;
  const current = () => {
    state.authority.observePeerConfig(home);
    return (
      state.authority.epoch(peer, binding.sessionId) === binding.grant &&
      bindingId !== null &&
      state.bindings.get(bindingId) === binding &&
      binding.expiresAt > Date.now() &&
      controller(request, resolve)?.key === caller.key
    );
  };
  if (!current() || binding.opening || initial === !!binding.remote) return error(403, 'Voice media binding expired.');
  if (initial) binding.opening = true;
  let remote = binding.remote;
  const purge = () => {
    for (const [id, row] of state.bindings)
      if (row === binding || (remote && row.remote === remote)) forgetBinding(state, id);
  };
  const response = yield* tryVoicePeerRelay(async () => {
    if (!remote) {
      const verifiedPrincipal = await voiceReceiptDigest([
        caller.registration.verifiedPrincipal,
        caller.registration.originHostId,
        caller.via?.callingHostId,
        caller.via?.grantId,
        binding.grant,
      ]);
      if (!current()) return error(403, 'Voice registration expired.');
      return controlFetch(
        state.authority.path,
        home,
        peer,
        {
          ...input,
          sessionId: binding.sessionId,
          operation: 'open-media-session',
          registration: { ...caller.registration, originHostId: config.hostId, verifiedPrincipal },
        },
        state.authority.runtime,
      );
    }
    if (!(await renewRemoteBinding(state.authority.path, home, peer, remote, state.authority.runtime)) || !current())
      return error(403, 'Voice session expired.');
    const payload = { ...input, sessionId: binding.sessionId, destinationBinding: remote.destinationBinding };
    return high
      ? peerSessionFetch(
          peer,
          remote,
          JSON.stringify(payload),
          path === VOICE_MEDIA_ROUTES.clientEvents,
          state.authority.runtime?.fetch,
        )
      : controlFetch(state.authority.path, home, peer, payload, state.authority.runtime);
  }).pipe(Effect.orElseSucceed(() => error(503, 'Paired Voice host is unavailable.')));
  const bytes = yield* boundedBytes(response, 2 * MAX_RESPONSE_BYTES).pipe(Effect.orElseSucceed(() => undefined));
  const envelope = bytes ? jsonRecord(new TextDecoder().decode(bytes)) : undefined;
  const result = record(envelope?.response);
  if (initial && envelope) remote = parseBinding(envelope, binding.sessionId, 'media');
  if (!current() || [401, 403].includes(response.status) || result?.status === 401 || result?.status === 403) {
    purge();
    if (remote)
      yield* Effect.promise(() =>
        revokeRemoteBinding(state.authority.path, home, peer, remote!, state.authority.runtime),
      );
    return error(
      403,
      envelope?.error === 'paired_media_transport_unsupported'
        ? 'paired_media_transport_unsupported'
        : 'Voice binding expired.',
    );
  }
  if (
    !response.ok ||
    !result ||
    typeof result.body !== 'string' ||
    !Array.isArray(result.headers) ||
    !Number.isSafeInteger(result.status)
  ) {
    purge();
    if (remote)
      yield* Effect.promise(() =>
        revokeRemoteBinding(state.authority.path, home, peer, remote!, state.authority.runtime),
      );
    return error(response.ok ? 502 : response.status, 'Voice relay request failed.');
  }
  if (!remote) {
    purge();
    return error(403, 'Voice binding unavailable.');
  }
  const playbackActive = result.headers.some(
    (row) => Array.isArray(row) && row[0] === 'x-po-playback-state' && row[1] === 'active',
  );
  const noop =
    result.status === 204 &&
    ((input.method === 'POST' &&
      [
        VOICE_MEDIA_ROUTES.clientAudio,
        VOICE_MEDIA_ROUTES.clientPlaybackResult,
        VOICE_MEDIA_ROUTES.clientCaptureStopped,
        VOICE_MEDIA_ROUTES.clientDeviceReleased,
      ].some((route) => route === path)) ||
      (input.method === 'GET' &&
        (path === VOICE_MEDIA_ROUTES.clientEvents ||
          (path === VOICE_MEDIA_ROUTES.clientPlaybackAudio && playbackActive))));
  if (
    (!noop &&
      !(yield* Effect.promise(() =>
        verifyBinding(state.authority.path, home, peer, remote!, high, state.authority.runtime),
      ))) ||
    !current()
  ) {
    purge();
    yield* Effect.promise(() =>
      revokeRemoteBinding(state.authority.path, home, peer, remote!, state.authority.runtime),
    );
    return error(403, 'Voice binding expired.');
  }
  const warm = parseVoiceOwnershipRegistration(envelope?.warmRegistration);
  if (
    warm &&
    (!binding.lease.warm || warm.leaseId !== binding.lease.warm.leaseId || warm.revision >= binding.lease.warm.revision)
  )
    binding.lease.warm = { ...warm, deviceId: binding.deviceId };
  if (initial) {
    const issued = decodedRecord(result.body)?.mediaConnectionId;
    if (typeof issued !== 'string' || !issued || issued.length > 200) {
      purge();
      yield* Effect.promise(() =>
        revokeRemoteBinding(state.authority.path, home, peer, remote!, state.authority.runtime),
      );
      return error(403, 'Voice media promotion failed.');
    }
    binding.connectionId = issued;
    binding.opening = false;
    binding.remote = remote;
    state.promotedIds.set(connectionKey(binding.caller, binding.hostId, binding.sessionId, issued), bindingId!);
    return Response.json({
      status: result.status,
      headers: result.headers,
      body: result.body,
      relayBinding: { id: bindingId, connectionId: issued, expiresAt: binding.expiresAt },
    });
  }
  if (path === VOICE_MEDIA_ROUTES.clientDisconnect) {
    purge();
    yield* Effect.promise(() =>
      revokeRemoteBinding(state.authority.path, home, peer, remote!, state.authority.runtime),
    );
  }
  return Response.json({ status: result.status, headers: result.headers, body: result.body });
});

type Peer = SessionPeerConfig['peers'][number];

function ownershipRequest(hostId: string, peer: Peer, body: string, signal: AbortSignal, runtime?: VoicePeerRuntime) {
  const fetchImpl = runtime?.fetch ?? globalThis.fetch;
  return fetchImpl(new URL(PEER_OWNERSHIP_ROUTE, peer.url), {
    method: 'POST',
    headers: peerRequestHeaders(
      hostId,
      peer,
      'POST',
      PEER_OWNERSHIP_PATH,
      body,
      undefined,
      requireVoicePeerCrypto(runtime),
    ),
    body,
    redirect: 'error',
    signal,
  });
}

const discoverPeer = Effect.fnUntraced(
  function* (hostId: string, peer: Peer, verifiedPrincipal: string, cold: Set<string>, runtime?: VoicePeerRuntime) {
    // The signal spans both fetch and decoding. Interrupt even a non-cooperative response.
    const signal = yield* Effect.abortSignal;
    const response = yield* tryVoicePeerRelay(() =>
      ownershipRequest(hostId, peer, JSON.stringify({ operation: 'discover', verifiedPrincipal }), signal, runtime),
    );
    const value = record(yield* tryVoicePeerRelay(() => response.json()));
    if (!response.ok || !Array.isArray(value?.targets)) return [];
    if (Array.isArray(value.coldTargets))
      for (const id of value.coldTargets)
        if (typeof id === 'string' && peer.allowedVoiceSessionIds.includes(id))
          cold.add(peerSessionReference(peer.hostId, id));
    const discovered: PairedVoiceOwnershipTarget[] = [];
    for (const target of value.targets) {
      const item = record(target);
      if (
        item?.verifiedPrincipal !== verifiedPrincipal ||
        typeof item.sessionId !== 'string' ||
        !peer.allowedVoiceSessionIds.includes(item.sessionId)
      )
        continue;
      const registration = parseVoiceOwnershipRegistration(item.registration);
      if (registration === undefined) continue;
      discovered.push({
        verifiedPrincipal,
        sessionId: peerSessionReference(peer.hostId, item.sessionId),
        registration,
      });
    }
    return discovered;
  },
  Effect.catch(() => Effect.succeed([] as PairedVoiceOwnershipTarget[])),
);

function createOwnershipClient(
  state: VoicePeerRelayState,
  homeDirectory: string,
  permits: Semaphore.Semaphore,
  closed: AbortSignal,
): VoicePeerOwnershipClient {
  let cursor = 0;
  return {
    async discover(verifiedPrincipal) {
      return (await this.discoverRound?.(undefined, verifiedPrincipal))?.targets ?? [];
    },
    async discoverRound(signal, verifiedPrincipal) {
      if (!pairedMember(verifiedPrincipal)) return undefined;
      const cancellation = signal ? AbortSignal.any([closed, signal]) : closed;
      if (cancellation.aborted) return undefined;
      const deadline = performance.now() + DISCOVERY_MS;
      const config = state.authority.observePeerConfig(homeDirectory);
      if (!config?.peers.length) return { targets: [], skipped: new Set<string>() };
      const peers = config.peers.filter((peer) => peer.allowedVoiceSessionIds.length > 0);
      if (!peers.length) return { targets: [], skipped: new Set<string>() };
      const start = cursor % peers.length;
      cursor = (start + DISCOVERY_LIMIT) % peers.length;
      const epochs = new Map(
        peers.flatMap((peer) =>
          peer.allowedVoiceSessionIds.map(
            (id) => [peerSessionReference(peer.hostId, id), state.authority.epoch(peer, id)] as const,
          ),
        ),
      );
      const cold = new Set<string>();
      const results = new Map<string, PairedVoiceOwnershipTarget[]>();
      const round = Effect.forEach(
        peers,
        (_, offset) => {
          const peer = peers[(start + offset) % peers.length]!;
          return permits.withPermits(1)(
            Effect.gen(function* () {
              if (performance.now() >= deadline) return;
              const targets = yield* Effect.scoped(
                discoverPeer(config.hostId, peer, verifiedPrincipal, cold, state.authority.runtime),
              );
              if (performance.now() < deadline) results.set(peer.hostId, targets);
            }),
          );
        },
        { concurrency: DISCOVERY_LIMIT, discard: true },
      );
      // Timeouts return partial observations; explicit cancellation invalidates the entire round.
      try {
        await runRelay(Effect.timeoutOption(round, Math.max(0, Math.ceil(deadline - performance.now()))), {
          signal: cancellation,
        });
      } catch (cause) {
        if (!cancellation.aborted) throw cause;
      }
      if (cancellation.aborted) return undefined;
      // Recheck grants after network I/O, including peers whose lease may only age in place.
      const grants = new Set(
        state.authority
          .observePeerConfig(homeDirectory)
          ?.peers.flatMap((peer) =>
            peer.allowedVoiceSessionIds
              .filter((id) => epochs.get(peerSessionReference(peer.hostId, id)) === state.authority.epoch(peer, id))
              .map((id) => peerSessionReference(peer.hostId, id)),
          ),
      );
      const skipped = new Set<string>();
      const targets: PairedVoiceOwnershipTarget[] = [];
      for (const peer of peers) {
        const seen = results.get(peer.hostId);
        if (seen) targets.push(...seen.filter((target) => grants.has(target.sessionId)));
        else
          for (const id of peer.allowedVoiceSessionIds) {
            const ref = peerSessionReference(peer.hostId, id);
            if (grants.has(ref)) skipped.add(ref);
          }
      }
      return { targets, skipped, ...(cold.size ? { coldTargets: [...cold].filter((id) => grants.has(id)) } : {}) };
    },
    async command(sessionId, command, verifiedPrincipal, media) {
      if (!pairedMember(verifiedPrincipal)) throw new Error('Paired Voice principal is required.');
      const target = parseRemoteSessionReference(sessionId);
      if (!target) throw new Error('Paired Voice target is invalid.');
      const config = state.authority.observePeerConfig(homeDirectory);
      const peer = config?.peers.find((candidate) => candidate.hostId === target.hostId);
      if (!config || !peer?.allowedVoiceSessionIds.includes(target.sessionId))
        throw new Error('Paired Voice target is not granted.');
      const binding = media && promoted(state, sessionId, media);
      if (!binding?.remote || binding.registration.verifiedPrincipal !== verifiedPrincipal)
        throw new Error('Paired Voice activation is unbound.');
      const { transactionDeadlineMono, ...wireCommand } = command;
      if (!pairedCommand(command) || transactionDeadlineMono === undefined || !Number.isFinite(transactionDeadlineMono))
        throw new Error('Paired Voice ownership command is invalid.');
      const remainingBudgetMs = Math.min(MAX_HOP_BUDGET_MS, Math.floor(transactionDeadlineMono - performance.now()));
      if (remainingBudgetMs < 1) throw new Error('Paired Voice command expired.');
      const body = JSON.stringify({
        operation: 'command',
        sessionId: target.sessionId,
        command: wireCommand,
        destinationBinding: binding.remote.destinationBinding,
        verifiedPrincipal,
        remainingBudgetMs,
        attempt: crypto.randomUUID(),
      });
      const { acknowledgement, status } = await runRelay(
        Effect.gen(function* () {
          const lifetime = yield* Effect.abortSignal;
          const response = yield* tryVoicePeerRelay(() =>
            ownershipRequest(config.hostId, peer, body, lifetime, state.authority.runtime),
          );
          const acknowledgement = response.ok
            ? parseVoiceOwnershipAcknowledgement(yield* tryVoicePeerRelay(() => response.json()))
            : undefined;
          return { acknowledgement, status: response.status };
        }).pipe(Effect.scoped, Effect.timeout(Math.min(remainingBudgetMs, VOICE_PAIRED_COMMAND_TIMEOUT_MS))),
        { signal: closed },
      );
      const latest = state.authority.observePeerConfig(homeDirectory);
      if (!media || promoted(state, sessionId, media)?.remote !== binding.remote)
        throw new Error('Paired Voice binding expired.');
      if (
        latest?.hostId !== config.hostId ||
        !latest.peers.some(
          (candidate) =>
            candidate.hostId === peer.hostId &&
            candidate.secret === peer.secret &&
            candidate.url === peer.url &&
            candidate.allowedVoiceSessionIds.includes(target.sessionId),
        )
      )
        throw new Error('Paired Voice grant expired.');
      if (performance.now() >= transactionDeadlineMono) throw new Error('Paired Voice command expired.');
      if (
        !acknowledgement ||
        acknowledgement.commandId !== wireCommand.commandId ||
        acknowledgement.action !== wireCommand.action
      )
        throw new Error('Paired Voice ownership command failed with HTTP ' + String(status) + '.');
      if (acknowledgement.ok) {
        for (const [id, row] of state.bindings) {
          if (row.remote !== binding.remote) continue;
          if (command.action === 'fence') forgetBinding(state, id);
          else if (row.lease.warm) row.lease.warm = { ...row.lease.warm, active: acknowledgement.active };
        }
      }
      return acknowledgement;
    },
  };
}

export function registerVoicePeerBroker(
  state: VoicePeerRelayState,
  sessionId: string,
  broker: PoApiHandler,
): () => void {
  if (state.brokers.has(sessionId)) throw new Error(`Voice peer broker '${sessionId}' is already registered.`);
  state.brokers.set(sessionId, broker);
  return () => {
    if (state.brokers.get(sessionId) === broker) {
      state.brokers.delete(sessionId);
      state.authority.retire(sessionId);
    }
  };
}

export function createVoicePeerRelayApi(state: VoicePeerRelayState): PoApi {
  return {
    basePath: 'voice',
    start(context) {
      state.authority.observePeerConfig(context.homeDirectory);
      const closed = new AbortController();
      const client =
        context.homeDirectory === undefined
          ? undefined
          : createOwnershipClient(state, context.homeDirectory, state.discoveryPermits, closed.signal);
      state.ownershipClient = client;
      return {
        fetch(request, _member, access) {
          if (closed.signal.aborted) return error(403, 'Voice relay closed.');
          const config = state.authority.observePeerConfig(context.homeDirectory);
          for (const [id, row] of state.bindings) {
            const peer = config?.peers.find((candidate) => candidate.hostId === row.hostId);
            if (!peer || row.grant !== state.authority.epoch(peer, row.sessionId)) forgetBinding(state, id);
          }
          const path = new URL(request.url).pathname;
          if (request.method === 'POST' && [PEER_PATH, PEER_AGENT_PATH, PEER_MEDIA_PATH].includes(path))
            return runRelay(inboundMedia(state, context, request));
          if (request.method === 'POST' && path === PEER_OWNERSHIP_PATH)
            return runRelay(inboundOwnership(state, context, request));

          if (request.method === 'POST' && path === '/relay-binding')
            return runRelay(createBinding(state, context, request, access?.resolveMediaRegistration));
          if (request.method === 'POST' && path === '/relay')
            return runRelay(outbound(state, context, request, access?.resolveMediaRegistration));
          return error(404, 'Not found.');
        },
        close() {
          closed.abort();
          if (state.ownershipClient !== client) return;
          state.ownershipClient = undefined;
          const home = context.homeDirectory;
          const config = readVoicePeerConfig(state.authority.path, home, state.authority.runtime);
          const sent = new Set<RemoteBinding>();
          for (const row of state.bindings.values()) {
            const peer = config?.peers.find((candidate) => candidate.hostId === row.hostId);
            if (!home || !peer || !row.remote || sent.has(row.remote)) continue;
            sent.add(row.remote);
            void revokeRemoteBinding(state.authority.path, home, peer, row.remote, state.authority.runtime);
          }
          state.promotedIds.clear();
          state.bindings.clear();
          state.authority.retire();
        },
      };
    },
  };
}

function decodeBody(value: string) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function tryVoicePeerRelay<A>(work: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({ try: work, catch: (cause) => new VoiceRelayFailure({ cause }) });
}
