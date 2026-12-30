import type { HostRequests } from '@agimon-ai/po-core/modelGateway';
import type { RosterPeerLinks } from '@agimon-ai/po-mesh/rosterPeerLink';
import { deriveEcdhSecret, deriveHkdfBits, encodeBase64Url, generateEcdhKeyPair } from '@agimon-ai/po-web-security';
import { Effect } from 'effect';

import {
  peerCapacityResponse,
  verifyPeerRequest,
  type PeerTransportCrypto,
  type SessionPeer,
  type SessionPeerReplayGuardAsync,
} from '../peerTransport';
import { PEER_CONTROL_ROUTE, validId } from '../peerTransport/config';
import {
  authenticatedPeerPost,
  createSealedPeerChannels,
  openPeerEpoch,
  signedPeerResponse,
} from '../sealedPeerChannel';
import type { SessionGroupBridge } from '../sessionGroupBridge';
import { peerOrigin, type SessionPeers } from '../sessionPeers';
import type { PeerLinkControl, PeerLinkInvite } from './type';

export function activePeer(peers: SessionPeers, peer: SessionPeer, hostId: string) {
  const current = peers.current();
  return current?.hostId === hostId
    ? current.peers.find(
        (entry) =>
          entry.hostId === peer.hostId && entry.secret === peer.secret && entry.linkGeneration === peer.linkGeneration,
      )
    : undefined;
}

const INVITE_TTL_MS = 60_000;
const MAX_INVITES = 64;
const LINK_INFO = 'po/session-peer/link/v1';

async function exchange(): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  return generateEcdhKeyPair();
}

async function derive(
  privateKey: CryptoKey,
  publicKey: string,
  invite: PeerLinkInvite,
  acceptingHostId: string,
): Promise<string> {
  if (!/^[A-Za-z0-9_-]{87}$/u.test(publicKey)) throw new TypeError('Invalid link public key.');
  const bits = await deriveEcdhSecret(privateKey, publicKey);
  const secret = await deriveHkdfBits(bits, {
    salt: invite.inviteId,
    info: JSON.stringify([LINK_INFO, invite.hostId, acceptingHostId]),
  });
  return encodeBase64Url(secret);
}

function inviteOf(value: unknown, now: number): PeerLinkInvite {
  const invite = value as PeerLinkInvite | null;
  if (
    !invite ||
    !validId(invite.inviteId) ||
    !validId(invite.hostId) ||
    typeof invite.url !== 'string' ||
    typeof invite.ecdhPublicKey !== 'string' ||
    !Number.isSafeInteger(invite.expiresAt) ||
    invite.expiresAt <= now ||
    invite.expiresAt > now + INVITE_TTL_MS
  )
    throw new TypeError('The link invitation is invalid or expired.');
  return { ...invite, url: peerOrigin(invite.url) };
}

/** Public-key-only broker. Link secrets never pass through the paired device. */
export function createPeerLink(options: {
  peers: SessionPeers;
  hostCrypto: PeerTransportCrypto;
  network?: RosterPeerLinks;
  /** Same-owner computers on a fresh account roster. Absent while this computer is not in an account. */
  hosts?: () => Pick<HostRequests, 'hosts' | 'fetch' | 'verify'> | undefined;
  groups?: () => SessionGroupBridge | undefined;
  origin(): string | undefined;
  replay: SessionPeerReplayGuardAsync;
  channels: ReturnType<typeof createSealedPeerChannels>;
  fetch?: typeof fetch;
  now?: () => number;
  runAdvertPass?: (work: Effect.Effect<void>) => Promise<void>;
}): PeerLinkControl {
  const now = options.now ?? Date.now;
  const announced = new Map<string, number>();
  const invites = new Map<string, { invite: PeerLinkInvite; privateKey: CryptoKey }>();
  // Roster hosts that linked or declined. Not retried until restart, so an unlink is not undone a minute later.
  const settled = new Set<string>();
  const publicOrigin = (): string => {
    const origin = options.origin();
    if (!origin) throw new Error('Turn on remote access before linking hosts.');
    return peerOrigin(origin);
  };
  const post = async (peer: SessionPeer, value: unknown): Promise<unknown> => {
    const config = options.peers.current();
    if (!config) throw new Error('Host identity is unavailable.');
    return authenticatedPeerPost({
      config,
      peer,
      path: PEER_CONTROL_ROUTE,
      value,
      hostCrypto: options.hostCrypto,
      fetch: options.fetch,
    });
  };
  const api: PeerLinkControl = {
    network: options.network,
    async prepare() {
      const url = publicOrigin();
      const config = await options.peers.announce(url);
      for (const [id, entry] of invites) if (entry.invite.expiresAt <= now()) invites.delete(id);
      if (invites.size >= MAX_INVITES) throw new Error('Too many pending invitations.');
      const keys = await exchange();
      const invite = {
        inviteId: crypto.randomUUID(),
        hostId: config.hostId,
        url,
        ecdhPublicKey: keys.publicKey,
        expiresAt: now() + INVITE_TTL_MS,
      };
      invites.set(invite.inviteId, { invite, privateKey: keys.privateKey });
      return invite;
    },
    async accept(value) {
      const invite = inviteOf(value, now());
      const url = publicOrigin();
      const config = await options.peers.announce(url);
      if (invite.hostId === config.hostId) throw new Error('A host cannot link itself.');
      const keys = await exchange();
      const secret = await derive(keys.privateKey, invite.ecdhPublicKey, invite, config.hostId);
      const peer: SessionPeer = {
        hostId: invite.hostId,
        url: invite.url,
        secret,
        linkGeneration: invite.inviteId,
        urlGeneration: 0,
        allowedSessionIds: [],
        allowedVoiceSessionIds: [],
      };
      await options.peers.link(peer);
      try {
        const result = (await post(peer, {
          type: 'link-confirm',
          inviteId: invite.inviteId,
          hostId: config.hostId,
          url,
          publicKey: keys.publicKey,
          urlGeneration: config.self?.urlGeneration ?? 0,
        })) as { inviteId?: unknown; hostId?: unknown; self?: { announcedUrl?: string; urlGeneration: number } };
        if (result.inviteId !== invite.inviteId || result.hostId !== invite.hostId)
          throw new Error('The link confirmation did not match.');
        if (result.self?.announcedUrl)
          await options.peers.rebind(peer.hostId, result.self.announcedUrl, result.self.urlGeneration);
      } catch (error) {
        // A lost confirmation can leave A committed. Revoke it there best effort as well.
        await post(peer, { type: 'unlink', hostId: config.hostId, linkGeneration: peer.linkGeneration }).catch(
          () => false,
        );
        await options.peers.unlink(peer.hostId, peer.linkGeneration);
        throw error instanceof Error ? error : new Error('Peer link confirmation failed.', { cause: error });
      }
    },
    async unlink(hostId) {
      const config = options.peers.current();
      const peer = config?.peers.find((entry) => entry.hostId === hostId);
      if (!peer || !config) return;
      await options.peers.unlink(hostId, peer.linkGeneration);
      options.channels.clear();
      // Local revocation is authoritative even while the other host is offline.
      await authenticatedPeerPost({
        config,
        peer,
        path: PEER_CONTROL_ROUTE,
        value: { type: 'unlink', hostId: config.hostId, linkGeneration: peer.linkGeneration },
        hostCrypto: options.hostCrypto,
        fetch: options.fetch,
      }).catch(() => false);
    },
    async hint(hostId, url) {
      const config = options.peers.current();
      const peer = config?.peers.find((entry) => entry.hostId === hostId);
      if (!config || !peer) return false;
      const epoch = await openPeerEpoch({
        config,
        peer: { ...peer, url: peerOrigin(url) },
        hostCrypto: options.hostCrypto,
        fetch: options.fetch,
      });
      return epoch.self?.announcedUrl === undefined
        ? false
        : options.peers.rebind(hostId, epoch.self.announcedUrl, epoch.self.urlGeneration);
    },
    async announce() {
      const origin = options.origin();
      // Do not mint an identity just because the tunnel starts, only for existing links or invitations.
      if (!origin || !options.peers.current()) return;
      const config = await options.peers.announce(origin);
      const send = async (peer: SessionPeer) => {
        const key = `${peer.hostId}/${peer.linkGeneration ?? 'legacy'}`;
        const generation = config.self!.urlGeneration;
        if (announced.get(key) === generation) return;
        try {
          await post(peer, {
            type: 'rebind',
            hostId: config.hostId,
            url: config.self!.announcedUrl,
            urlGeneration: generation,
          });
          announced.set(key, generation);
        } catch {
          return false; // A later pass retries this destination.
        }
        return true;
      };
      if (options.runAdvertPass) {
        await options.runAdvertPass(
          Effect.forEach(config.peers, (peer) => Effect.promise(() => send(peer)), {
            concurrency: 4,
            discard: true,
          }),
        );
      } else {
        for (const peer of config.peers) await send(peer);
      }
    },
    async auto() {
      const hosts = options.hosts?.();
      if (!hosts || !options.origin()) return;
      for (const host of hosts.hosts()) {
        if (!host.https || settled.has(host.hostId)) continue;
        const response = await hosts.fetch(host.hostId, {
          method: 'POST',
          path: PEER_CONTROL_ROUTE,
          body: JSON.stringify({ type: 'link-auto', invite: await api.prepare() }),
        });
        if (response?.ok || response?.status === 409) settled.add(host.hostId);
      }
    },
    async control(request, body) {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return Response.json({ error: 'Malformed control.' }, { status: 400 });
      }
      if (!message || typeof message !== 'object')
        return Response.json({ error: 'Malformed control.' }, { status: 400 });
      let config = options.peers.current();
      if (!config) return Response.json({ error: 'Host links are not configured.' }, { status: 401 });
      let peer: SessionPeer | undefined;
      if (message.type === 'link-auto') {
        // Package dispatch strips its mount prefix. Restore the exact signed path before checking the host proof.
        const url = new URL(request.url);
        url.pathname = PEER_CONTROL_ROUTE;
        const caller = await options
          .hosts?.()
          ?.verify(new Request(url, { method: 'POST', headers: request.headers, body }), '/api/plugins/session-peer');
        if (!caller) return Response.json({ error: 'Host proof was refused.' }, { status: 401 });
        const invite = inviteOf(message.invite, now());
        // The smaller identity invites, so two computers never accept each other at once.
        // An existing link stays as it is, and a link the person removed is not made again.
        if (
          invite.hostId >= config.hostId ||
          config.peers.some((entry) => entry.hostId === invite.hostId) ||
          config.revoked?.some((entry) => entry.hostId === invite.hostId)
        )
          return Response.json({ error: 'Automatic link declined.' }, { status: 409 });
        await api.accept(invite);
        return Response.json({ linked: true });
      }
      if (message.type === 'link-confirm') {
        const pending = typeof message.inviteId === 'string' ? invites.get(message.inviteId) : undefined;
        if (!pending || pending.invite.expiresAt <= now())
          return Response.json({ error: 'Invitation expired or consumed.' }, { status: 403 });
        if (!validId(message.hostId) || typeof message.url !== 'string' || typeof message.publicKey !== 'string')
          return Response.json({ error: 'Malformed confirmation.' }, { status: 400 });
        const secret = await derive(pending.privateKey, message.publicKey, pending.invite, message.hostId);
        const candidate: SessionPeer = {
          hostId: message.hostId,
          url: peerOrigin(message.url),
          secret,
          linkGeneration: pending.invite.inviteId,
          urlGeneration: Number(message.urlGeneration) || 0,
          allowedSessionIds: [],
          allowedVoiceSessionIds: [],
        };
        peer = verifyPeerRequest({ ...config, peers: [candidate] }, request, body, now(), options.hostCrypto);
        if (!peer) return Response.json({ error: 'Unauthorized confirmation.' }, { status: 401 });
        const admission = await options.replay.admitResult(request, now());
        if (admission === 'capacity_exceeded') return peerCapacityResponse();
        if (admission !== 'accepted') return Response.json({ error: 'Unauthorized confirmation.' }, { status: 401 });
        // Consume before awaiting the write, so concurrent confirmations cannot reuse the invitation.
        invites.delete(pending.invite.inviteId);
        await options.peers.link(peer);
        config = options.peers.current()!;
        return signedPeerResponse(
          config,
          peer,
          '/control',
          {
            inviteId: pending.invite.inviteId,
            hostId: config.hostId,
            self: config.self,
          },
          options.hostCrypto,
        );
      }
      peer = verifyPeerRequest(config, request, body, now(), options.hostCrypto);
      if (!peer) return Response.json({ error: 'Unauthorized peer control.' }, { status: 401 });
      const admission = await options.replay.admitResult(request, now());
      if (admission === 'capacity_exceeded') return peerCapacityResponse();
      if (admission !== 'accepted') return Response.json({ error: 'Peer control was replayed.' }, { status: 409 });
      if (!activePeer(options.peers, peer, config.hostId))
        return Response.json({ error: 'Peer link changed.' }, { status: 401 });
      if (message.type === 'groups') {
        const accepted = await options.groups?.()?.merge(peer.hostId, message.groups);
        return accepted
          ? signedPeerResponse(config, peer, '/control', { accepted: true }, options.hostCrypto)
          : Response.json({ error: 'Invalid group advert.' }, { status: 403 });
      }
      if (message.type === 'handshake' && typeof message.publicKey === 'string') {
        const origin = options.origin();
        if (origin) config = await options.peers.announce(origin);
        if (!activePeer(options.peers, peer, config.hostId))
          return Response.json({ error: 'Peer link changed.' }, { status: 401 });
        const result = await options.channels.handshake(
          peer,
          message.publicKey,
          { hostId: config.hostId, self: config.self },
          now(),
        );
        if (!activePeer(options.peers, peer, config.hostId))
          return Response.json({ error: 'Peer link changed.' }, { status: 401 });
        return signedPeerResponse(config, peer, '/control', result, options.hostCrypto);
      }
      if (
        message.type === 'rebind' &&
        message.hostId === peer.hostId &&
        typeof message.url === 'string' &&
        typeof message.urlGeneration === 'number'
      ) {
        const accepted = await options.peers.rebind(peer.hostId, message.url, message.urlGeneration);
        return accepted
          ? signedPeerResponse(config, peer, '/control', { accepted: true }, options.hostCrypto)
          : Response.json({ error: 'Stale rebind.' }, { status: 409 });
      }
      if (
        message.type === 'unlink' &&
        message.hostId === peer.hostId &&
        message.linkGeneration === peer.linkGeneration
      ) {
        await options.peers.unlink(peer.hostId, peer.linkGeneration);
        options.channels.clear();
        return signedPeerResponse(config, peer, '/control', { accepted: true }, options.hostCrypto);
      }
      return Response.json({ error: 'Invalid peer control.' }, { status: 400 });
    },
    close() {
      invites.clear();
      options.channels.clear();
    },
  };
  return api;
}
export type { PeerLinkControl, PeerLinkInvite } from './type';
