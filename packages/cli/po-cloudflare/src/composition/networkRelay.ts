import { GLOBAL_SETTINGS_READ_OPERATION } from '@agimon-ai/po-core';
import { readBoundedBody } from '@agimon-ai/po-core/verifiedArchive';
import {
  createFederationTransport,
  createRelayPending,
  decodeRelayRpc,
  isRelayLink,
  type HostRef,
  type NetworkRelayFrame,
  type RelayApplicationRequest,
  type RelayLinkFrame,
  type RelayRpc,
} from '@agimon-ai/po-mesh';
import {
  createRosterPeerLink,
  type RosterPeerChannel,
  type SignedRosterLinkProof,
} from '@agimon-ai/po-mesh/rosterPeerLink';
import { federationDigest } from '@agimon-ai/po-web-security/deviceProof';
import { Effect } from 'effect';

import { createDoFederationReplayStore } from './federation';
import type { CloudNetworkStorage } from './network';
import { workerWebSecurityCrypto } from './platform';

interface CloudHost extends HostRef {
  storage: CloudNetworkStorage;
  dispatch(request: Request): Promise<Response>;
}

// Never forward session credentials or host control paths into the directory. The
// normal dispatcher still verifies the original signature, grant and durable nonce.
function application(
  value: RelayApplicationRequest,
  networkId: string,
  destination: string,
  source: string,
  signal: AbortSignal,
  endpoint?: string,
) {
  const headers = new Headers(value.headers);
  const proof = JSON.parse(headers.get('x-po-federation-envelope') ?? headers.get('x-po-envelope') ?? 'null')?.payload;
  const url = new URL(value.url);
  if (
    proof?.networkId !== networkId ||
    proof.destinationHostId !== destination ||
    (proof.callingHostId !== undefined && proof.callingHostId !== source) ||
    headers.has('cookie') ||
    headers.has('host') ||
    (headers.has('x-po-federation-envelope') && headers.has('x-po-envelope')) ||
    url.pathname.startsWith('/api/private-relay/') ||
    headers.has('x-po-host-proof') ||
    headers.has('upgrade') ||
    (url.pathname.startsWith('/api/networks/') &&
      url.pathname !== '/api/networks/' + networkId + '/network/' + GLOBAL_SETTINGS_READ_OPERATION)
  )
    throw new Error('Invalid federation request');
  if (endpoint) {
    const target = new URL(endpoint);
    if (target.protocol !== 'https:' || target.username || target.password)
      throw new Error('Invalid federation endpoint');
    target.pathname = url.pathname;
    target.search = url.search;
    return new Request(target, { method: value.method, headers, body: value.body, signal, redirect: 'manual' });
  }
  return new Request(url, { method: value.method, headers, body: value.body, signal, redirect: 'manual' });
}

export function createCloudFederationTransport(
  ports: CloudHost & {
    relayOnly?: boolean;
    relay(peerId: string): ReturnType<typeof createCloudRelay> | undefined;
  },
) {
  const { networkId, hostId, storage } = ports;
  function peer(id: string) {
    const roster = storage.roster(networkId);
    if (roster.networkId !== networkId || roster.deletedAt || roster.tombstones.includes(id)) return;
    return roster.hosts.find((h) => h.hostId === id);
  }
  return createFederationTransport({
    networkId,
    hostId,
    route(id) {
      const host = peer(id);
      if (!host) return;
      return !ports.relayOnly && host.endpoints.some((e) => e.startsWith('https://')) ? 'direct' : 'relay';
    },
    local: (value, signal) => ports.dispatch(application(value, networkId, hostId, hostId, signal)),
    async direct(id, value, signal) {
      const endpoint = peer(id)?.endpoints.find((e) => e.startsWith('https://'));
      if (!endpoint) throw new Error('Federation destination unavailable');
      // workerd supports manual redirects without the optional fetch redirect compatibility flag.
      const response = await fetch(application(value, networkId, id, hostId, signal, endpoint));
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        throw new Error('Federation redirect refused');
      }
      return response;
    },
    relay(id, value, signal) {
      const endpoint = ports.relay(id);
      if (!endpoint) throw new Error('Relay unavailable');
      application(value, networkId, id, hostId, signal);
      return endpoint.request(value, signal);
    },
  });
}

/** One admitted socket. Keys, in-flight operations and ephemeral offers never hibernate. */
export function createCloudRelay(
  ports: CloudHost & {
    peerId: string;
    current(): boolean;
    send(frame: NetworkRelayFrame | RelayLinkFrame): void;
  },
) {
  const { networkId, hostId, peerId, storage } = ports;
  const replay = createDoFederationReplayStore(storage.storage);
  const pending = createRelayPending(networkId, Date.now, workerWebSecurityCrypto);
  const disconnected = new AbortController();
  const current = () => !disconnected.signal.aborted && ports.current();
  const peer = createRosterPeerLink({
    crypto: workerWebSecurityCrypto,
    hostId,
    now: Date.now,
    roster: () => storage.roster(networkId),
    sign: (payload) => storage.signRelay(payload),
    // Socket admission authenticates this peer; a signed offer grants no application authority.
    authorize: async (challenge, id, network) => {
      if (id !== peerId || network !== networkId || !current()) return false;
      const now = Date.now();
      return replay.admit(JSON.stringify(['relay', network, id]), challenge, now + 90_000, now);
    },
    verifyRequest: async (bytes, id) => id === peerId && current() && !!decodeRelayRpc(bytes),
  });
  let inbound: RosterPeerChannel | undefined;
  let outbound: RosterPeerChannel | undefined;
  let dialing: Promise<RosterPeerChannel> | undefined;
  let offer: { challenge: string; resolve(proof: SignedRosterLinkProof): void } | undefined;
  let callers = 0;
  let running = 0;
  function link(proof: SignedRosterLinkProof) {
    if (!current()) throw new Error('Relay unavailable');
    ports.send({ v: 1, kind: 'link', proof });
  }
  function dial() {
    return (dialing ??= peer
      .connect(peerId, '', (proof) =>
        Effect.runPromise(
          Effect.callback<SignedRosterLinkProof, unknown>((resume) => {
            const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(10_000)]);
            const cleanup = () => signal.removeEventListener('abort', abort);
            const abort = () => {
              cleanup();
              resume(Effect.fail(new Error('Relay unavailable')));
            };
            signal.addEventListener('abort', abort, { once: true });
            offer = {
              challenge: proof.payload.challenge,
              resolve(reply) {
                cleanup();
                resume(Effect.succeed(reply));
              },
            };
            try {
              link(proof);
            } catch (error) {
              cleanup();
              resume(Effect.fail(error));
            }
            return Effect.sync(cleanup);
          }),
        ),
      )
      .then((channel) => {
        if (!current()) throw new Error('Relay unavailable');
        return (outbound = channel);
      })
      .finally(() => {
        dialing = undefined;
        offer = undefined;
      }));
  }
  // Cancelling one waiter must not cancel the shared exchange for other callers.
  async function waitForLink(signal: AbortSignal) {
    const cancelled = Effect.callback<never, Error>((resume) => {
      const abort = () => resume(Effect.fail(new Error('Relay unavailable')));
      signal.addEventListener('abort', abort, { once: true });
      return Effect.sync(() => {
        signal.removeEventListener('abort', abort);
      });
    });
    return await Effect.runPromise(
      Effect.raceFirst(Effect.tryPromise({ try: () => dial(), catch: (error) => error }), cancelled),
    );
  }
  async function send(channel: RosterPeerChannel, bytes: Uint8Array, active: () => boolean) {
    if (!current() || bytes.length > 780_000) return false;
    const sealed = await channel.seal(bytes);
    if (!sealed.ok || !current() || (channel !== inbound && channel !== outbound) || !active()) return false;
    ports.send({ destinationHostId: peerId, sealed: sealed.envelope });
    return true;
  }
  async function receive(frame: NetworkRelayFrame | RelayLinkFrame) {
    if (!current() || running >= 16) throw new Error('Relay unavailable');
    running++;
    try {
      if (isRelayLink(frame)) {
        const p = frame.proof.payload;
        if (p.hostId !== peerId || p.destinationHostId !== hostId || p.networkId !== networkId)
          throw new Error('Wrong link');
        if (p.echo) {
          if (offer?.challenge === p.challenge) offer.resolve(frame.proof);
          return;
        }
        const accepted = await peer.accept(frame.proof, p.challenge);
        link(accepted.proof);
        inbound = accepted.channel;
        return;
      }
      if (frame.destinationHostId !== hostId || (!inbound && !outbound)) throw new Error('Relay reconnect required');
      for (const channel of [outbound, inbound]) {
        if (!channel) continue;
        const bytes = await channel.open(frame.sealed);
        if (!bytes || !current()) continue;
        const message = decodeRelayRpc(bytes);
        if (message?.kind === 'response' && channel === outbound) {
          const key = storage.roster(networkId).hosts.find((h) => h.hostId === peerId)?.publicKey;
          if (key) pending.receive(message, peerId, channel.generation, key);
          return;
        }
        if (message?.kind !== 'request' || channel !== inbound) return;
        const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(30_000)]);
        const result = await ports.dispatch(application(message.request, networkId, hostId, peerId, signal));
        const body = result.body
          ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
              await readBoundedBody(
                result.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal }),
                780_000,
              ),
            )
          : null;
        if (!current() || signal.aborted || channel !== inbound) return;
        const issuedAt = Date.now();
        const response = storage.signRelay({
          kind: 'relay-response',
          networkId,
          hostId,
          generation: channel.generation,
          requestId: message.requestId,
          requestDigest: federationDigest(bytes, workerWebSecurityCrypto),
          issuedAt,
          expiresAt: issuedAt + 60_000,
          status: result.status,
          contentType: result.headers.get('content-type'),
          body,
        });
        const reply = { v: 1, kind: 'response', requestId: message.requestId, response } satisfies RelayRpc;
        await send(channel, new TextEncoder().encode(JSON.stringify(reply)), () => !signal.aborted);
        return;
      }
    } finally {
      running--;
    }
  }
  return {
    receive,
    async request(value: RelayApplicationRequest, signal: AbortSignal) {
      if (!current() || callers >= 8 || signal.aborted) throw new Error('Relay unavailable');
      callers++;
      try {
        const channel = outbound ?? (await waitForLink(signal));
        return await pending.request(peerId, channel.generation, value, signal, (bytes, begin) =>
          send(channel, bytes, begin),
        );
      } finally {
        callers--;
      }
    },
    close() {
      disconnected.abort();
      pending.close();
      peer.close();
    },
  };
}
