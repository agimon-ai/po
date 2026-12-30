import type { SealedEnvelope } from '@agimon-ai/po-web-security';
import { prepareSealedChannel, type SealedChannel } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

import { PeerExchangeError } from '../../dataTypes/PeerExchangeError';
import {
  peerRequestHeaders,
  verifyPeerRequest,
  type PeerTransportCrypto,
  type SessionPeer,
  type SessionPeerConfig,
} from '../peerTransport';
import { PEER_CONTROL_ROUTE, PEER_ROUTE } from '../peerTransport/config';
import type { PeerEpoch } from './type';

const EPOCH_TTL_MS = 60_000;
const MAX_EPOCHS = 1024;

/** HTTP exchange authenticated in both directions, with redirects explicitly refused. */
type PeerPostOptions = {
  config: SessionPeerConfig;
  peer: SessionPeer;
  path: string;
  value: unknown;
  hostCrypto: PeerTransportCrypto;
  fetch?: typeof fetch;
};

async function post(options: PeerPostOptions, signal: AbortSignal): Promise<unknown> {
  const body = JSON.stringify(options.value);
  const path = new URL(options.path, options.peer.url).pathname;
  const signedPath = path === PEER_ROUTE ? '/inbox' : '/control';
  const response = await (options.fetch ?? fetch)(new URL(path, options.peer.url), {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: peerRequestHeaders(
      options.config.hostId,
      options.peer,
      'POST',
      signedPath,
      body,
      Date.now(),
      options.hostCrypto,
    ),
    body,
  });
  const text = await response.text();
  const verification = new Request(new URL(signedPath, options.peer.url), {
    method: 'RESPONSE',
    headers: response.headers,
  });
  if (
    !response.ok ||
    verifyPeerRequest(options.config, verification, text, Date.now(), options.hostCrypto)?.hostId !==
      options.peer.hostId
  )
    throw new Error('The peer response could not be authenticated.');
  return JSON.parse(text) as unknown;
}

export function authenticatedPeerPost(options: PeerPostOptions): Promise<unknown> {
  return post(options, AbortSignal.timeout(10_000));
}

export const authenticatedPeerPostEffect = Effect.fn('po_network.peer_post', { captureStackTrace: false })(
  (options: PeerPostOptions) =>
    Effect.tryPromise({
      try: (signal) => post(options, signal),
      catch: (cause) => new PeerExchangeError({ cause }),
    }).pipe(Effect.timeout(10_000)),
);

export function signedPeerResponse(
  config: SessionPeerConfig,
  peer: SessionPeer,
  path: string,
  value: unknown,
  hostCrypto: PeerTransportCrypto,
): Response {
  const body = JSON.stringify(value);
  return new Response(body, {
    headers: peerRequestHeaders(config.hostId, peer, 'RESPONSE', path, body, Date.now(), hostCrypto),
  });
}

/** One fresh sealed channel epoch per exchange. Never persist or reuse counters with a new key. */
export function createSealedPeerChannels() {
  const epochs = new Map<string, PeerEpoch>();
  const pending = new Set<string>();
  return {
    async handshake(
      peer: SessionPeer,
      publicKey: string,
      confirmation: unknown,
      now = Date.now(),
    ): Promise<{ epochId: string; publicKey: string; echo: string; confirmation: SealedEnvelope }> {
      for (const [id, epoch] of epochs) if (epoch.expiresAt <= now) epochs.delete(id);
      if (epochs.size + pending.size >= MAX_EPOCHS) throw new Error('Too many pending peer channels.');
      const epochId = crypto.randomUUID();
      // Reserve capacity before yielding. Clearing a link also fences in-flight exchanges.
      pending.add(epochId);
      try {
        const handshake = await prepareSealedChannel('host');
        const channel = await handshake.accept(publicKey);
        if (!channel) throw new TypeError('Invalid peer channel public key.');
        const sealed = await channel.seal(new TextEncoder().encode(JSON.stringify(confirmation)));
        if (!sealed.ok) throw new Error('The peer confirmation could not be sealed.');
        if (!pending.has(epochId)) throw new Error('The host link was revoked.');
        epochs.set(epochId, {
          hostId: peer.hostId,
          linkGeneration: peer.linkGeneration,
          channel,
          expiresAt: now + EPOCH_TTL_MS,
        });
        return { epochId, publicKey: handshake.publicKey, echo: publicKey, confirmation: sealed.envelope };
      } finally {
        pending.delete(epochId);
      }
    },
    take(peer: SessionPeer, epochId: string, now = Date.now()): SealedChannel | undefined {
      const epoch = epochs.get(epochId);
      epochs.delete(epochId);
      return epoch &&
        epoch.expiresAt > now &&
        epoch.hostId === peer.hostId &&
        epoch.linkGeneration === peer.linkGeneration
        ? epoch.channel
        : undefined;
    },
    clear() {
      pending.clear();
      epochs.clear();
    },
  };
}

export async function openPeerEpoch(options: {
  config: SessionPeerConfig;
  peer: SessionPeer;
  hostCrypto: PeerTransportCrypto;
  fetch?: typeof fetch;
}): Promise<{ epochId: string; channel: SealedChannel; self?: { announcedUrl?: string; urlGeneration: number } }> {
  const handshake = await prepareSealedChannel();
  const result = (await authenticatedPeerPost({
    ...options,
    path: PEER_CONTROL_ROUTE,
    value: { type: 'handshake', publicKey: handshake.publicKey },
  })) as Record<string, unknown>;
  if (result.echo !== handshake.publicKey || typeof result.publicKey !== 'string' || typeof result.epochId !== 'string')
    throw new Error('The peer handshake transcript did not match.');
  const channel = await handshake.accept(result.publicKey);
  if (!channel) throw new Error('The peer handshake failed.');
  // A routing hint is trusted only when confirmed inside the authenticated sealed session.
  const opened = await channel.open(result.confirmation);
  if (!opened.ok) throw new Error('The peer channel confirmation failed.');
  const confirmation = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(opened.plaintext)) as {
    hostId?: unknown;
    self?: { announcedUrl?: string; urlGeneration: number };
  };
  if (confirmation.hostId !== options.peer.hostId) throw new Error('The peer identity did not match.');
  return { epochId: result.epochId, channel, self: confirmation.self };
}

export async function sendSealedPeerEnvelope(options: {
  config: SessionPeerConfig;
  peer: SessionPeer;
  envelope: unknown;
  hostCrypto: PeerTransportCrypto;
  fetch?: typeof fetch;
  isCurrent?: () => boolean;
}): Promise<void> {
  if (options.isCurrent?.() === false) throw new Error('The host link was revoked.');
  const { epochId, channel } = await openPeerEpoch(options);
  if (options.isCurrent?.() === false) throw new Error('The host link was revoked.');
  const sealed = await channel.seal(new TextEncoder().encode(JSON.stringify(options.envelope)));
  if (options.isCurrent?.() === false) throw new Error('The host link was revoked.');
  if (!sealed.ok) throw new Error('The peer envelope could not be sealed.');
  const result = await authenticatedPeerPost({
    ...options,
    path: PEER_ROUTE,
    value: { epochId, envelope: sealed.envelope },
  });
  const opened = await channel.open(result);
  if (!opened.ok) throw new Error('The peer acknowledgement could not be opened.');
}
