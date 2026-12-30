import { encodePoClientMetadata, type PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import {
  peerRequestHeaders,
  type PeerTransportCrypto,
  type SessionPeer,
  type SessionPeerConfig,
} from '@agimon-ai/po-network';
import type { Path } from 'effect';

import { createMediaSession, mediaSessionFetch, parseMediaSession, type MediaSession } from './mediaTransport';

export interface VoicePeerRuntime {
  readonly hostCrypto?: PeerTransportCrypto;
  readonly readPeerConfig?: (homeDirectory: string) => SessionPeerConfig | undefined;
  readonly fetch?: typeof globalThis.fetch;
}

export function readVoicePeerConfig(
  _hostPath: Path.Path,
  homeDirectory: string | undefined,
  runtime?: VoicePeerRuntime,
): SessionPeerConfig | undefined {
  if (!homeDirectory) return undefined;
  if (runtime?.readPeerConfig) return runtime.readPeerConfig(homeDirectory);
  return undefined;
}

export function requireVoicePeerCrypto(runtime?: VoicePeerRuntime): PeerTransportCrypto {
  if (!runtime?.hostCrypto) throw new Error('Peer transport requires HostCrypto.');
  return runtime.hostCrypto;
}

export interface RemoteBinding {
  destinationBinding: string;
  sessionId: string;
  scopeKind: 'agent' | 'media';
  session: MediaSession;
  renewal?: Promise<boolean>;
}
export interface DestinationGrant extends RemoteBinding {
  peerId: string;
  agentToken?: string;
  epoch: string;
  registration?: PoHubMediaRegistration;
  client?: PoClientMetadata;
  lifetime: AbortController;
}

function peerKey(peer: SessionPeer, sessionId: string) {
  return JSON.stringify([peer.hostId, sessionId]);
}

// Host-owned. A withdrawn grant cannot come back to life by restoring the same config bytes.
export class PeerAuthority {
  constructor(
    readonly path: Path.Path,
    readonly runtime?: VoicePeerRuntime,
  ) {}
  private readonly destinationHostIncarnation = crypto.randomUUID();
  private readonly sessionIncarnations = new Map<string, string>();
  private readonly grantEpochs = new Map<string, { link: string; epoch: string }>();
  readonly grants = new Map<string, DestinationGrant>();
  readonly sessions = new Map<string, DestinationGrant>();
  private readonly issuer = crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  homeDirectory?: string;
  observePeerConfig(homeDirectory = this.homeDirectory): SessionPeerConfig | undefined {
    this.homeDirectory = homeDirectory;
    const config = readVoicePeerConfig(this.path, homeDirectory, this.runtime);
    const seen = new Set<string>();
    for (const peer of config?.peers ?? []) {
      const link = JSON.stringify([config?.hostId, peer.secret, peer.linkGeneration, peer.url, peer.urlGeneration]);
      for (const id of peer.allowedVoiceSessionIds) {
        const key = peerKey(peer, id);
        seen.add(key);
        if (this.grantEpochs.get(key)?.link !== link) this.grantEpochs.set(key, { link, epoch: crypto.randomUUID() });
      }
    }
    for (const key of this.grantEpochs.keys()) if (!seen.has(key)) this.grantEpochs.delete(key);
    for (const grant of this.grants.values()) {
      if (
        grant.session.expiresAt <= Date.now() ||
        this.grantEpochs.get(JSON.stringify([grant.peerId, grant.sessionId]))?.epoch !== grant.epoch
      )
        this.drop(grant);
    }
    return config;
  }
  epoch(peer: SessionPeer, id: string) {
    return this.grantEpochs.get(peerKey(peer, id))?.epoch;
  }
  async issue(
    peer: SessionPeer,
    sessionId: string,
    scopeKind: RemoteBinding['scopeKind'],
    registration?: PoHubMediaRegistration,
    client?: PoClientMetadata,
  ) {
    const epoch = this.epoch(peer, sessionId);
    if (!epoch) return;
    const incarnation = this.sessionIncarnations.get(sessionId) ?? crypto.randomUUID();
    this.sessionIncarnations.set(sessionId, incarnation);
    const fields = [
      this.destinationHostIncarnation,
      peer.hostId,
      sessionId,
      incarnation,
      epoch,
      scopeKind,
      registration,
      client,
      crypto.randomUUID(),
    ];
    const signature = await crypto.subtle.sign(
      'HMAC',
      await this.issuer,
      new TextEncoder().encode(JSON.stringify(fields)),
    );
    const destinationBinding = btoa(String.fromCharCode(...new Uint8Array(signature)));
    this.observePeerConfig();
    if (
      this.epoch(peer, sessionId) !== epoch ||
      this.sessionIncarnations.get(sessionId) !== incarnation ||
      this.sessions.size >= 128 ||
      [...this.grants.values()].filter((row) => row.peerId === peer.hostId).length >= 32
    )
      return;
    const grant: DestinationGrant = {
      destinationBinding,
      sessionId,
      peerId: peer.hostId,
      epoch,
      scopeKind,
      registration,
      client,
      session: createMediaSession(),
      lifetime: new AbortController(),
    };
    this.grants.set(destinationBinding, grant);
    this.track(grant);
    return grant;
  }
  private track(grant: DestinationGrant) {
    const session = grant.session;
    this.sessions.set(session.mediaSessionId, grant);
    const timer = AbortSignal.timeout(Math.max(0, session.expiresAt - Date.now()));
    timer.addEventListener(
      'abort',
      () => {
        if (this.sessions.get(session.mediaSessionId) === grant) this.drop(grant);
      },
      { once: true, signal: grant.lifetime.signal },
    );
  }
  renew(grant: DestinationGrant) {
    this.sessions.delete(grant.session.mediaSessionId);
    grant.session = createMediaSession();
    this.track(grant);
  }
  drop(grant: DestinationGrant) {
    this.sessions.delete(grant.session.mediaSessionId);
    this.grants.delete(grant.destinationBinding);
    grant.lifetime.abort();
  }
  retire(sessionId?: string) {
    for (const grant of this.grants.values()) if (!sessionId || grant.sessionId === sessionId) this.drop(grant);
    if (sessionId) this.sessionIncarnations.delete(sessionId);
    else {
      this.sessionIncarnations.clear();
      this.grantEpochs.clear();
      this.homeDirectory = undefined;
    }
  }
}

export function controlFetch(
  hostPath: Path.Path,
  homeDirectory: string,
  peer: SessionPeer,
  payload: Record<string, unknown>,
  runtime?: VoicePeerRuntime,
) {
  const config = readVoicePeerConfig(hostPath, homeDirectory, runtime);
  if (
    !config?.peers.some(
      (candidate) =>
        candidate.hostId === peer.hostId &&
        candidate.secret === peer.secret &&
        candidate.linkGeneration === peer.linkGeneration &&
        candidate.url === peer.url &&
        candidate.allowedVoiceSessionIds.includes(String(payload.sessionId)),
    )
  )
    throw new Error('Voice peer grant expired.');
  const body = JSON.stringify({ ...payload, nonce: crypto.randomUUID() });
  const fetchImpl = runtime?.fetch ?? globalThis.fetch;
  return fetchImpl(new URL('/api/plugins/voice/peer', peer.url), {
    method: 'POST',
    headers: peerRequestHeaders(config.hostId, peer, 'POST', '/peer', body, undefined, requireVoicePeerCrypto(runtime)),
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(7_000),
  });
}
export function parseBinding(
  input: Record<string, unknown>,
  sessionId: string,
  scopeKind: RemoteBinding['scopeKind'],
): RemoteBinding | undefined {
  const session = parseMediaSession(input.mediaSession);
  if (typeof input.destinationBinding !== 'string' || !input.destinationBinding || !session) return;
  return { sessionId, scopeKind, destinationBinding: input.destinationBinding, session };
}
export async function authorizeBinding(
  hostPath: Path.Path,
  homeDirectory: string,
  peer: SessionPeer,
  sessionId: string,
  scopeKind: 'agent',
  client?: PoClientMetadata,
  runtime?: VoicePeerRuntime,
): Promise<RemoteBinding> {
  const response = await controlFetch(
    hostPath,
    homeDirectory,
    peer,
    {
      operation: 'authorize-binding',
      scopeKind,
      sessionId,
      client: client ? encodePoClientMetadata(client) : undefined,
    },
    runtime,
  );
  const binding = response.ok && parseBinding((await response.json()) as Record<string, unknown>, sessionId, scopeKind);
  if (!binding) throw new Error('Voice agent binding denied.');
  return binding;
}
export function peerSessionFetch(
  peer: SessionPeer,
  binding: RemoteBinding,
  payload: string,
  longPoll = false,
  fetchImpl?: typeof globalThis.fetch,
) {
  return mediaSessionFetch(peer, binding.session, payload, longPoll, fetchImpl);
}
function control(binding: RemoteBinding, operation: string) {
  return {
    operation,
    scopeKind: binding.scopeKind,
    sessionId: binding.sessionId,
    destinationBinding: binding.destinationBinding,
  };
}
export async function verifyBinding(
  hostPath: Path.Path,
  homeDirectory: string,
  peer: SessionPeer,
  binding: RemoteBinding,
  highRate: boolean,
  runtime?: VoicePeerRuntime,
) {
  try {
    const result = highRate
      ? await peerSessionFetch(peer, binding, JSON.stringify(control(binding, 'verify-session')), false, runtime?.fetch)
      : await controlFetch(hostPath, homeDirectory, peer, control(binding, 'verify-binding'), runtime);
    return result.status === 204;
  } catch {
    return false;
  }
}
export async function revokeRemoteBinding(
  hostPath: Path.Path,
  homeDirectory: string,
  peer: SessionPeer,
  binding: RemoteBinding,
  runtime?: VoicePeerRuntime,
) {
  try {
    await controlFetch(hostPath, homeDirectory, peer, control(binding, 'revoke-binding'), runtime);
  } catch {
    /* Expiry fences unreachable destinations. */
  }
}
export function renewRemoteBinding(
  hostPath: Path.Path,
  homeDirectory: string,
  peer: SessionPeer,
  binding: RemoteBinding,
  runtime?: VoicePeerRuntime,
): Promise<boolean> {
  if (binding.session.expiresAt - Date.now() > 35_000) return Promise.resolve(true);
  if (binding.session.expiresAt <= Date.now()) return Promise.resolve(false);
  return (binding.renewal ??= (async () => {
    const result = await controlFetch(
      hostPath,
      homeDirectory,
      peer,
      control(binding, binding.scopeKind === 'agent' ? 'renew-agent-session' : 'renew-media-session'),
      runtime,
    );
    const session = result.ok && parseMediaSession(((await result.json()) as Record<string, unknown>).mediaSession);
    if (!session) return false;
    binding.session = session;
    return true;
  })()
    .catch(() => false)
    .finally(() => {
      binding.renewal = undefined;
    }));
}
