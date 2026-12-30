import type { NetworkRelayFrame } from '@agimon-ai/po-mesh';
import {
  forwardNetworkFrame,
  isRelayLink,
  type RelayLinkFrame,
  createRelayPending,
  decodeRelayRpc,
  type RelayReply,
  type RelayApplicationRequest,
  type RelayRpc,
} from '@agimon-ai/po-mesh';
import type { RosterPeerChannel, RosterPeerLinks, SignedRosterLinkProof } from '@agimon-ai/po-mesh/rosterPeerLink';
import { isSealedEnvelope, type SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import { federationDigest, type WebSecurityCryptoInput } from '@agimon-ai/po-web-security/deviceProof';
import type WebSocket from 'ws';

const UTF8_DECODER = new TextDecoder('utf-8');
const MAX_PAYLOAD_BYTES = 1_048_576;
const WEBSOCKET_OPEN = 1;

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Outbound only. An unadmitted socket cannot deliver or send application frames. */
export function connectNetworkRelay(ports: {
  url: string;
  networkId: string;
  hostId: string;
  gatewayHostId: string;
  now(): number;
  sign(payload: {
    networkId: string;
    hostId: string;
    destination: string;
    method: string;
    path: string;
    nonce: string;
    issuedAt: number;
    expiresAt: number;
  }): SignedFederationEnvelope<
    {
      networkId: string;
      hostId: string;
      destination: string;
      method: string;
      path: string;
      nonce: string;
      issuedAt: number;
      expiresAt: number;
    },
    'po/host-request/v1'
  >;
  peer: RosterPeerLinks;
  epoch(): number;
  channels: ReadonlyMap<string, RosterPeerChannel>;
  hostKey(hostId: string): string | undefined;
  signReply?(payload: RelayReply): SignedFederationEnvelope<RelayReply, 'po/host-request/v1'>;
  deliver(plaintext: Uint8Array, signal: AbortSignal): Promise<Response | void>;
  current(): boolean;
  acceptLease?(value: unknown): Promise<boolean>;
  crypto: WebSecurityCryptoInput;
  socket(url: URL, options: { maxPayload: number }): Pick<WebSocket, 'on' | 'send' | 'close' | 'readyState'>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  logWarning?(message: string, error: unknown): void | Promise<unknown>;
}) {
  const url = new URL(ports.url);
  if (url.protocol !== 'wss:') throw new Error('Relay requires WSS');
  url.searchParams.set('hostId', ports.hostId);
  const socket = ports.socket(url, { maxPayload: MAX_PAYLOAD_BYTES });
  const pending = createRelayPending(ports.networkId, () => ports.now(), ports.crypto);
  const disconnected = new AbortController();
  const running = new Map<string, number>();
  // Each direction owns its offer, so simultaneous calls cannot replace each other's channels.
  const inbound = new Map<string, RosterPeerChannel>();
  const outbound = new Map<string, RosterPeerChannel>();
  const dialing = new Map<string, Promise<RosterPeerChannel>>();
  const offers = new Map<string, (proof: SignedRosterLinkProof) => void>();
  const callers = new Map<string, number>();
  let epoch = ports.epoch();
  function refresh() {
    if (epoch === ports.epoch()) return;
    epoch = ports.epoch();
    inbound.clear();
    outbound.clear();
    pending.close();
  }
  function current(hostId: string, channel: RosterPeerChannel) {
    return (
      ports.current() &&
      !closed &&
      epoch === ports.epoch() &&
      [inbound, outbound, ports.channels].some((map) => map.get(hostId) === channel)
    );
  }
  function sendProof(proof: SignedRosterLinkProof) {
    if (!admitted || closed || !ports.current() || proof.payload.epoch !== ports.epoch())
      throw new Error('Relay unavailable');
    socket.send(JSON.stringify({ v: 1, kind: 'link', proof } satisfies RelayLinkFrame));
  }
  function dial(hostId: string) {
    const existing = dialing.get(hostId);
    if (existing) return existing;
    const flight = ports.peer
      .connect(hostId, '', (proof) => {
        const { promise, resolve, reject } = Promise.withResolvers<SignedRosterLinkProof>();
        const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(10_000)]);
        let settled = false;
        const cleanup = () => {
          signal.removeEventListener('abort', expire);
          offers.delete(proof.payload.challenge);
        };
        const expire = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Relay unavailable'));
        };
        if (signal.aborted) {
          expire();
          return promise;
        }
        offers.set(proof.payload.challenge, (reply) => {
          if (reply.payload.hostId !== hostId || settled) return;
          settled = true;
          cleanup();
          resolve(reply);
        });
        signal.addEventListener('abort', expire, { once: true });
        try {
          sendProof(proof);
        } catch (error) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(error);
          }
        }
        return promise;
      })
      .then((channel) => {
        if (closed || !ports.current()) throw new Error('Relay unavailable');
        outbound.set(hostId, channel);
        return channel;
      })
      .finally(() => dialing.delete(hostId));
    dialing.set(hostId, flight);
    return flight;
  }
  async function link({ proof }: RelayLinkFrame) {
    const p = proof.payload;
    if (p.destinationHostId !== ports.hostId || p.networkId !== ports.networkId || !ports.hostKey(p.hostId)) return;
    if (p.echo) {
      offers.get(p.challenge)?.(proof);
      return;
    }
    const accepted = await ports.peer.accept(proof, p.challenge);
    sendProof(accepted.proof);
    inbound.set(p.hostId, accepted.channel);
  }
  let queued = 0;
  let admitted = false;
  let challenged = false;
  let closed = false;
  const deadline = new AbortController();
  let serial = Promise.resolve();
  const refuse = () => {
    if (closed) return;
    closed = true;
    admitted = false;
    pending.close();
    disconnected.abort();
    socket.close();
    deadline.abort();
  };
  socket.on('error', refuse);
  socket.on('message', (data) => {
    if (++queued > 32) return refuse();
    serial = serial
      .then(async () => {
        if (closed) return;
        const bytes =
          data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : concatBytes(data);
        if (bytes.byteLength > MAX_PAYLOAD_BYTES) return refuse();
        const value = JSON.parse(UTF8_DECODER.decode(bytes));
        if (!ports.current()) return refuse();
        if (!challenged) {
          if (
            typeof value.challenge !== 'string' ||
            !/^(?:[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/.test(value.challenge) ||
            !Number.isSafeInteger(value.expiresAt) ||
            value.expiresAt <= ports.now() ||
            value.expiresAt > ports.now() + 30_000
          )
            return refuse();
          challenged = true;
          const issuedAt = ports.now();
          socket.send(
            JSON.stringify(
              ports.sign({
                networkId: ports.networkId,
                hostId: ports.hostId,
                destination: ports.gatewayHostId,
                method: 'RELAY',
                path: url.pathname,
                nonce: value.challenge,
                issuedAt,
                expiresAt: issuedAt + 60_000,
              }),
            ),
          );
          return;
        }
        if (!admitted) {
          if (value.admitted !== true || value.hostId !== ports.hostId) return refuse();
          if (value.lease !== undefined && (!ports.acceptLease || !(await ports.acceptLease(value.lease))))
            return refuse();
          if (closed || !ports.current()) return refuse();
          admitted = true;
          deadline.abort();
          return;
        }
        refresh();
        if (isRelayLink(value)) {
          // Invalid peer proofs must not take unrelated RPCs offline.
          await link(value).catch(() => undefined);
          return;
        }
        if (
          value.destinationHostId !== ports.hostId ||
          !isSealedEnvelope(value.sealed) ||
          !forwardNetworkFrame(value, () => true)
        )
          return refuse();
        for (const [hostId, channel] of [...outbound, ...inbound, ...ports.channels]) {
          const bytes = await channel.open(value.sealed);
          if (!bytes) continue;
          const key = ports.hostKey(hostId);
          if (!key || !current(hostId, channel)) return;
          const message = decodeRelayRpc(bytes);
          if (message?.kind === 'response') {
            pending.receive(message, hostId, channel.generation, key);
            return;
          }
          // Keep channel opens ordered, but a slow handler must not block replies.
          const count = running.get(hostId) ?? 0;
          if (count >= 8 || running.size >= 16) return refuse();
          running.set(hostId, count + 1);
          void respond(hostId, channel, bytes, message)
            .catch(refuse)
            .finally(() => {
              const remaining = (running.get(hostId) ?? 1) - 1;
              if (remaining) running.set(hostId, remaining);
              else running.delete(hostId);
            });
          return;
        }
      })
      .catch(refuse)
      .finally(() => {
        queued--;
      });
  });
  async function respond(
    hostId: string,
    channel: RosterPeerChannel,
    bytes: Uint8Array,
    message?: Extract<RelayRpc, { kind: 'request' }>,
  ) {
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(30_000)]);
    const result = await ports.deliver(bytes, signal);
    if (!message || !result || !ports.signReply || signal.aborted) return;
    const body = result.body ? await readReply(result.body, signal, (msg, err) => ports.logWarning?.(msg, err)) : null;
    if (signal.aborted || !current(hostId, channel)) return;
    const issuedAt = ports.now();
    const response = ports.signReply({
      kind: 'relay-response',
      networkId: ports.networkId,
      hostId: ports.hostId,
      generation: channel.generation,
      requestId: message.requestId,
      requestDigest: federationDigest(bytes, ports.crypto),
      issuedAt,
      expiresAt: issuedAt + 60_000,
      status: result.status,
      contentType: result.headers.get('content-type'),
      body,
    });
    const reply = { v: 1, kind: 'response', requestId: message.requestId, response } satisfies RelayRpc;
    await transmit(hostId, channel, new TextEncoder().encode(JSON.stringify(reply)), () => !signal.aborted);
  }
  async function transmit(
    hostId: string,
    channel: RosterPeerChannel,
    bytes: Uint8Array,
    active: () => boolean,
  ): Promise<boolean> {
    if (!admitted || bytes.length > 780_000 || !ports.current()) return false;
    const sealed = await channel.seal(bytes);
    return (
      sealed.ok &&
      current(hostId, channel) &&
      active() &&
      relay.send({ destinationHostId: hostId, sealed: sealed.envelope })
    );
  }
  void ports.sleep(30_000, deadline.signal).then(
    () => {
      if (!admitted) refuse();
    },
    (error: unknown) => {
      if (deadline.signal.aborted) return;
      refuse();
      return ports.logWarning?.('Relay admission deadline failed', error);
    },
  );
  socket.on('close', () => {
    closed = true;
    admitted = false;
    pending.close();
    disconnected.abort();
    deadline.abort();
  });
  const relay = {
    async request(hostId: string, request: RelayApplicationRequest, signal: AbortSignal): Promise<Response> {
      refresh();
      const count = callers.get(hostId) ?? 0;
      if (
        !admitted ||
        !ports.current() ||
        !ports.hostKey(hostId) ||
        signal.aborted ||
        count >= 8 ||
        (!count && callers.size >= 16)
      )
        throw new Error('Relay unavailable');
      callers.set(hostId, count + 1);
      try {
        const channel = outbound.get(hostId) ?? (await dial(hostId));
        try {
          return await pending.request(hostId, channel.generation, request, signal, (bytes, begin) =>
            transmit(hostId, channel, bytes, begin),
          );
        } catch (error) {
          if (outbound.get(hostId) === channel && callers.get(hostId) === 1) outbound.delete(hostId);
          throw error;
        }
      } finally {
        const left = (callers.get(hostId) ?? 1) - 1;
        if (left) callers.set(hostId, left);
        else callers.delete(hostId);
      }
    },
    alive: () => !closed,
    admitted: () => admitted,
    send(frame: NetworkRelayFrame): boolean {
      if (!admitted || closed || !ports.current() || socket.readyState !== WEBSOCKET_OPEN) return false;
      return forwardNetworkFrame(frame, (_destination, sealed) => {
        socket.send(JSON.stringify(sealed));
        return true;
      });
    },
    close: refuse,
  };
  return relay;
}

async function readReply(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  logWarning?: (message: string, error: unknown) => void | Promise<unknown>,
) {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch((error: unknown) => {
      return logWarning?.('Relay reader cancellation failed', error);
    });
  };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      size += part.value.byteLength;
      if (size > 780_000) throw new Error('Relay response too large');
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}
