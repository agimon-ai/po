import {
  PO_CLIENT_METADATA_HEADER,
  encodePoClientMetadata,
  poClientMetadataFrom,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { parseRemoteSessionReference, peerRequestHeaders, type SessionPeer } from '@agimon-ai/po-network';
import { type Path, Effect, Result } from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';

import {
  boundedResponse,
  error,
  record,
  runRelay,
  MAX_REQUEST_BYTES,
  PEER_REQUEST_MS,
  type VoicePeerRelayState,
} from '.';
import {
  voiceBoundaryCause,
  type VoiceBoundaryFailure,
  voiceBoundaryFailure,
} from '../../dataTypes/voiceBoundaryFailure';
import { PAIRED_AGENT_BINDING_HEADER, PAIRED_AGENT_RESULTS_WAIT_MS } from '../liveAgentSession';
import { voiceReceiptDigest } from '../voiceReceiptDigest';
import {
  authorizeBinding,
  verifyBinding,
  peerSessionFetch,
  readVoicePeerConfig,
  renewRemoteBinding,
  requireVoicePeerCrypto,
  revokeRemoteBinding,
  type RemoteBinding,
  type VoicePeerRuntime,
} from './grants';
const PEER_AGENT_PATH = '/peer-agent';
const PEER_AGENT_ROUTE = '/api/plugins/voice/peer-agent';
const AGENT_ROUTES: Readonly<Partial<Record<string, 'GET' | 'POST'>>> = Object.freeze({
  '/live/agent': 'GET',
  '/live/agent/feedback': 'GET',
  '/live/agent/messages': 'GET',
  '/live/agent/outcome': 'GET',
  '/live/agent/prepare': 'POST',
  '/live/agent/admit': 'POST',
  '/live/agent/results': 'GET',
  '/live/agent/results/ack': 'POST',
  '/live/agent/fence': 'POST',
  '/live/agent/select': 'POST',
  '/live/agent/revoke': 'POST',
});
interface AgentBinding {
  peer: SessionPeer;
  hostId: string;
  binding: Promise<RemoteBinding>;
  snapshot?: string;
}

export function createAgentBindings() {
  return new Map<string, AgentBinding>();
}

export async function clearAgentBindings(
  hostPath: Path.Path,
  homeDirectory: string,
  bindings: Map<string, AgentBinding>,
  runtime?: VoicePeerRuntime,
) {
  const entries = [...bindings.values()];
  bindings.clear();
  await Promise.allSettled(
    entries.map(async (entry) =>
      revokeRemoteBinding(hostPath, homeDirectory, entry.peer, await entry.binding, runtime),
    ),
  );
}

// Normal control requests require a current grant. Only revoke the exact binding
// using the original peer identity after that grant has been withdrawn.
async function revokeStaleAgent(entry: AgentBinding, runtime?: VoicePeerRuntime) {
  try {
    const { sessionId, destinationBinding } = await entry.binding;
    const body = JSON.stringify({
      operation: 'revoke-binding',
      scopeKind: 'agent',
      sessionId,
      destinationBinding,
      nonce: crypto.randomUUID(),
    });
    const fetchImpl = runtime?.fetch ?? globalThis.fetch;
    await fetchImpl(new URL('/api/plugins/voice/peer', entry.peer.url), {
      method: 'POST',
      headers: peerRequestHeaders(
        entry.hostId,
        entry.peer,
        'POST',
        '/peer',
        body,
        undefined,
        requireVoicePeerCrypto(runtime),
      ),
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(PEER_REQUEST_MS),
    });
  } catch {
    /* Authorization may have failed, or expiry will fence an unreachable destination. */
  }
}

function current(
  hostPath: Path.Path,
  entry: AgentBinding,
  home: string,
  sessionId: string,
  runtime?: VoicePeerRuntime,
) {
  const config = readVoicePeerConfig(hostPath, home, runtime);
  const peer = config?.peers.find((candidate) => candidate.hostId === entry.peer.hostId);
  return (
    config?.hostId === entry.hostId &&
    peer?.allowedVoiceSessionIds.includes(sessionId) &&
    peer.secret === entry.peer.secret &&
    peer.url === entry.peer.url &&
    peer.urlGeneration === entry.peer.urlGeneration &&
    peer.linkGeneration === entry.peer.linkGeneration
  );
}
export async function requestPairedVoiceAgent(
  hostPath: Path.Path,
  homeDirectory: string,
  reference: string,
  path: string,
  method: 'GET' | 'POST',
  body?: string,
  client?: PoClientMetadata,
  bindings = createAgentBindings(),
  runtime?: VoicePeerRuntime,
): Promise<Response> {
  const target = parseRemoteSessionReference(reference);
  const config = readVoicePeerConfig(hostPath, homeDirectory, runtime);
  const peer = config?.peers.find((candidate) => candidate.hostId === target?.hostId);
  let entry = bindings.get(reference);
  if (entry && (!target || !current(hostPath, entry, homeDirectory, target.sessionId, runtime))) {
    bindings.delete(reference);
    await revokeStaleAgent(entry, runtime);
    return error(403, 'Remote Voice agent binding is stale.');
  }
  if (!target || !config || !peer?.allowedVoiceSessionIds.includes(target.sessionId))
    throw new Error('Remote Voice agent target is not granted.');
  let url: URL;
  try {
    url = new URL(path, 'http://po.local');
  } catch {
    throw new Error('Invalid paired Voice agent request.');
  }
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    url.origin !== 'http://po.local' ||
    AGENT_ROUTES[url.pathname] !== method ||
    (method === 'GET' && body !== undefined) ||
    new TextEncoder().encode(body ?? '').byteLength > MAX_REQUEST_BYTES
  )
    throw new Error('Invalid paired Voice agent request.');
  const results = url.pathname === '/live/agent/results';
  const ack = url.pathname === '/live/agent/results/ack';
  const release = url.pathname === '/live/agent/revoke' || url.pathname === '/live/agent/fence';
  if (!entry) {
    if (results || ack || release || url.pathname === '/live/agent/admit' || url.pathname === '/live/agent/select')
      return error(403, 'Remote Voice agent binding is stale.');
    if (bindings.size >= 32) return error(429, 'Too many paired agent bindings.');
    entry = {
      peer,
      hostId: config.hostId,
      binding: authorizeBinding(hostPath, homeDirectory, peer, target.sessionId, 'agent', client, runtime),
    };
    bindings.set(reference, entry);
  }
  const denied = () => error(403, 'Remote Voice agent binding is stale.');
  let retire = true;
  try {
    const binding = await entry.binding;
    const live = () =>
      bindings.get(reference) === entry && current(hostPath, entry, homeDirectory, target.sessionId, runtime);
    if (!live() || !(await renewRemoteBinding(hostPath, homeDirectory, peer, binding, runtime)) || !live())
      return denied();
    if (results && !url.searchParams.has('waitMs'))
      url.searchParams.set('waitMs', String(PAIRED_AGENT_RESULTS_WAIT_MS));
    const payload = JSON.stringify({
      destinationBinding: binding.destinationBinding,
      nonce: crypto.randomUUID(),
      sessionId: target.sessionId,
      path: `${url.pathname}${url.search}`,
      method,
      body: body ?? '',
      ...(client === undefined ? {} : { clientMetadata: encodePoClientMetadata(client) }),
    });
    if (new TextEncoder().encode(payload).byteLength > MAX_REQUEST_BYTES)
      throw new Error('Paired Voice agent request is too large.');
    const response =
      results || ack
        ? await runRelay(boundedResponse(await peerSessionFetch(peer, binding, payload, results, runtime?.fetch)))
        : await runRelay(
            Effect.gen(function* () {
              const signal = yield* Effect.abortSignal;
              const fetchImpl = runtime?.fetch ?? (yield* FetchHttpClient.Fetch);
              const response = yield* Effect.tryPromise({
                try: () =>
                  fetchImpl(new URL(PEER_AGENT_ROUTE, peer.url), {
                    method: 'POST',
                    headers: peerRequestHeaders(
                      config.hostId,
                      peer,
                      'POST',
                      PEER_AGENT_PATH,
                      payload,
                      undefined,
                      requireVoicePeerCrypto(runtime),
                    ),
                    body: payload,
                    redirect: 'error',
                    signal,
                  }),
                catch: voiceBoundaryFailure,
              });
              return yield* boundedResponse(response);
            }).pipe(Effect.scoped, Effect.timeout(PEER_REQUEST_MS)),
          );
    if (!live() || response.status === 401 || response.status === 403) return denied();
    let verify = !ack || response.status !== 204;
    let snapshot: string | undefined;
    if (results && response.status === 200) {
      const value = record(await response.clone().json());
      if (
        !value ||
        !Array.isArray(value.events) ||
        !Number.isSafeInteger(value.cursor) ||
        !Array.isArray(value.pendingRequestIds) ||
        !Array.isArray(value.activeRuns)
      )
        return denied();
      snapshot = JSON.stringify([value.cursor, value.contextCursor ?? null, value.pendingRequestIds, value.activeRuns]);
      verify =
        !!value.events.length ||
        (Array.isArray(value.contextEvents) && value.contextEvents.length > 0) ||
        entry.snapshot !== snapshot;
    }
    if (verify && !(await verifyBinding(hostPath, homeDirectory, peer, binding, results || ack, runtime)))
      return denied();
    if (!live()) return denied();
    if (snapshot) entry.snapshot = snapshot;
    retire = release;
    return response;
  } catch {
    return denied();
  } finally {
    if (retire && bindings.get(reference) === entry) {
      bindings.delete(reference);
      await Promise.allSettled([
        entry.binding.then((binding) => revokeRemoteBinding(hostPath, homeDirectory, peer, binding, runtime)),
      ]);
    }
  }
}

export const inboundAgent: (
  state: VoicePeerRelayState,
  context: PoApiContext,
  peer: SessionPeer,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Effect.Effect<Response, VoiceBoundaryFailure> = Effect.fnUntraced(function* (
  _state: VoicePeerRelayState,
  context: PoApiContext,
  peer: SessionPeer,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) {
  if (typeof input?.sessionId !== 'string' || !peer.allowedVoiceSessionIds.includes(input.sessionId))
    return error(403, 'Peer has no Voice grant.');
  if (
    typeof input.path !== 'string' ||
    typeof input.body !== 'string' ||
    (input.method !== 'GET' && input.method !== 'POST')
  )
    return error(400, 'Invalid paired Voice agent request.');
  let url: URL;
  try {
    url = new URL(input.path, 'http://po.local');
  } catch {
    return error(400, 'Invalid paired Voice agent request.');
  }
  if (
    url.origin !== 'http://po.local' ||
    !input.path.startsWith('/') ||
    input.path.startsWith('//') ||
    AGENT_ROUTES[url.pathname] !== input.method ||
    (input.method === 'GET' && input.body !== '') ||
    new TextEncoder().encode(input.body).byteLength > MAX_REQUEST_BYTES
  )
    return error(400, 'Invalid paired Voice agent request.');
  const origin = poClientMetadataFrom({
    header: typeof input.clientMetadata === 'string' ? input.clientMetadata : undefined,
  });
  if (input.clientMetadata !== undefined && origin.status !== 'ok')
    return error(400, 'Invalid paired Voice origin metadata.');
  const agent = context.peerAgents?.get(input.sessionId);
  if (!agent) return error(404, 'Target Pi Voice agent is unavailable.');
  let admission: Record<string, unknown> | undefined;
  if (url.pathname === '/live/agent/admit') {
    try {
      admission = record(JSON.parse(input.body) as unknown);
    } catch {
      return error(400, 'Invalid paired Voice agent request.');
    }
  }
  if (url.pathname === '/live/agent/admit' && !admission) return error(400, 'Invalid paired Voice agent request.');
  const receipts = context.requestReceipts;
  if (admission && !receipts) return error(503, 'Paired Voice admission receipts are unavailable.');
  const activationId = admission?.activationId;
  const requestId = admission?.requestId;
  const incarnation = admission?.sessionIncarnation;
  if (
    admission &&
    (typeof activationId !== 'string' ||
      !activationId ||
      typeof requestId !== 'string' ||
      !requestId ||
      typeof incarnation !== 'string' ||
      !incarnation ||
      typeof admission.transcript !== 'string' ||
      !admission.transcript.trim())
  )
    return error(400, 'Invalid paired Voice admission receipt identity.');
  const key = admission
    ? {
        namespace: 'voice.peer-admission',
        activationId: yield* Effect.tryPromise({
          try: () => voiceReceiptDigest([peer.hostId, activationId, incarnation]),
          catch: voiceBoundaryFailure,
        }),
        requestId: requestId as string,
      }
    : undefined;
  let token: string | undefined;
  if (key && receipts) {
    const reservation = yield* Effect.result(
      Effect.gen(function* () {
        const fingerprint = yield* Effect.tryPromise({
          try: () =>
            voiceReceiptDigest([
              peer.hostId,
              input.sessionId,
              incarnation,
              admission?.transcript,
              admission?.routeGeneration,
              admission?.intent,
            ]),
          catch: voiceBoundaryFailure,
        });
        const transactionId = yield* Effect.tryPromise({
          try: () => voiceReceiptDigest([peer.hostId, activationId, admission?.routeGeneration]),
          catch: voiceBoundaryFailure,
        });
        return yield* Effect.tryPromise({
          try: () =>
            receipts.reserve({
              ...key,
              fingerprint,
              transactionId,
              destination: String(input.sessionId) + ':' + String(incarnation),
            }),
          catch: voiceBoundaryFailure,
        });
      }),
    );
    if (Result.isFailure(reservation)) return error(503, 'Paired Voice admission receipts are unavailable.');
    if (reservation.success.kind !== 'reserved')
      return error(409, 'Paired Voice admission already received or conflicted.');
    token = reservation.success.token;
  }
  const result = yield* Effect.result(
    Effect.tryPromise({
      try: () =>
        agent.fetch(
          new Request(url, {
            ...(signal ? { signal } : {}),
            method: input.method as string,
            headers: {
              authorization: 'Bearer ' + agent.hubToken,
              [PAIRED_AGENT_BINDING_HEADER]: String(input.destinationBinding),
              'content-type': 'application/json',
              ...(origin.status === 'ok'
                ? { [PO_CLIENT_METADATA_HEADER]: encodePoClientMetadata(origin.metadata) }
                : {}),
            },
            ...(input.method === 'POST' ? { body: input.body as string } : {}),
          }),
        ),
      catch: voiceBoundaryFailure,
    }).pipe(Effect.flatMap(boundedResponse)),
  );
  const response = Result.isSuccess(result) ? result.success : error(503, 'Paired Voice admission is uncertain.');
  if (key && token && receipts) {
    const receipt = { ...key, token, outcome: response.ok ? ('admitted' as const) : ('uncertain' as const) };
    const finish = yield* Effect.result(
      Effect.tryPromise({ try: () => receipts.finish(receipt), catch: voiceBoundaryFailure }),
    );
    if (Result.isFailure(finish)) {
      if (Result.isSuccess(result)) return error(503, 'Paired Voice admission receipts are unavailable.');
      context.onNotice('Paired Voice admission receipt finish failed: ' + String(voiceBoundaryCause(finish.failure)));
    }
  }
  return response;
});
