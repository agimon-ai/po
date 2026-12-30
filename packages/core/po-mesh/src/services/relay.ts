import { isSealedEnvelope, type SealedEnvelope, type SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import {
  federationDigest,
  resolveWebSecurityCrypto,
  verifyEnvelope,
  type WebSecurityCryptoInput,
} from '@agimon-ai/po-web-security/deviceProof';
import { Effect } from 'effect';

import { RelayRequestFailure } from '../dataTypes/meshErrors';

export interface NetworkHostProof {
  networkId: string;
  hostId: string;
  destination: string;
  method: string;
  path: string;
  nonce: string;
  bodyHash?: string;
  issuedAt: number;
  expiresAt: number;
}

/** Host-only control proof, never workspace/plugin authority. The adapter supplies
 * the current roster key and separately consumes a durable nonce or socket challenge.
 */
export function verifyHostProof(
  publicKey: string,
  value: unknown,
  expected: Pick<NetworkHostProof, 'networkId' | 'hostId' | 'destination' | 'method' | 'path'> & {
    nonce?: string;
    bodyHash?: string;
  },
  now: number,
  crypto: WebSecurityCryptoInput,
): value is SignedFederationEnvelope<NetworkHostProof, 'po/host-request/v1'> {
  if (!value || typeof value !== 'object') return false;
  const envelope = value as SignedFederationEnvelope<NetworkHostProof, 'po/host-request/v1'>;
  const p = envelope.payload;
  return (
    !!p &&
    ['networkId', 'hostId', 'destination', 'method', 'path'].every(
      (key) => p[key as keyof NetworkHostProof] === expected[key as keyof typeof expected],
    ) &&
    typeof p.nonce === 'string' &&
    /^[A-Za-z0-9_-]{16,128}$/.test(p.nonce) &&
    (expected.nonce === undefined || p.nonce === expected.nonce) &&
    p.bodyHash === expected.bodyHash &&
    verifyEnvelope(publicKey, 'po/host-request/v1', envelope, now, crypto)
  );
}

export interface NetworkRelayFrame {
  destinationHostId: string;
  sealed: SealedEnvelope;
}

/** No keys, plaintext, decoding, or authority at the relay. Socket admission and
 * roster lookup belong to the host. The destination authenticates the channel
 * and signed inner request; AES-GCM alone does not authorize an operation.
 */
export function forwardNetworkFrame(
  value: unknown,
  send: (hostId: string, frame: NetworkRelayFrame) => boolean,
): boolean {
  if (!value || typeof value !== 'object') return false;
  const frame = value as NetworkRelayFrame;
  if (
    Object.keys(frame).sort().join(',') !== 'destinationHostId,sealed' ||
    typeof frame.destinationHostId !== 'string' ||
    !frame.destinationHostId ||
    frame.destinationHostId.length > 128 ||
    !isSealedEnvelope(frame.sealed) ||
    Object.keys(frame.sealed).sort().join(',') !== 'c,n,v' ||
    !/^[A-Za-z0-9_-]{16}$/.test(frame.sealed.n) ||
    frame.sealed.c.length < 22 ||
    frame.sealed.c.length > 1_048_576 ||
    !/^[A-Za-z0-9_-]+$/.test(frame.sealed.c) ||
    JSON.stringify(frame).length > 1_048_576
  )
    return false;
  return send(frame.destinationHostId, frame);
}

/** Works with nodeSealedChannel or the async browser channel. Never use the
 * loopback pass-through mode of sealedTransport for network frames.
 */
export async function receiveNetworkFrame(
  frame: NetworkRelayFrame,
  hostId: string,
  channel: {
    open(
      value: unknown,
    ):
      | { ok: true; plaintext: Uint8Array }
      | { ok: false }
      | Promise<{ ok: true; plaintext: Uint8Array } | { ok: false }>;
  },
  verifyRequest: (plaintext: Uint8Array) => Promise<boolean>,
): Promise<Uint8Array | undefined> {
  if (frame.destinationHostId !== hostId || !isSealedEnvelope(frame.sealed)) return undefined;
  const opened = await channel.open(frame.sealed);
  if (!opened.ok || !(await verifyRequest(opened.plaintext))) return undefined;
  return opened.plaintext;
}

/** The caller supplies a C3/C4-signed HTTP request. Only the destination may admit it. */
export interface RelayApplicationRequest {
  url: string;
  method: string;
  headers: [string, string][];
  body?: string;
}
export interface RelayReply {
  kind: 'relay-response';
  networkId: string;
  hostId: string;
  generation: string;
  requestId: string;
  requestDigest: string;
  issuedAt: number;
  expiresAt: number;
  status: number;
  contentType: string | null;
  body: string | null;
}
export type RelayRpc =
  | { v: 1; kind: 'request'; requestId: string; request: RelayApplicationRequest }
  | { v: 1; kind: 'response'; requestId: string; response: SignedFederationEnvelope<RelayReply, 'po/host-request/v1'> };

export function decodeRelayRpc(bytes: Uint8Array): RelayRpc | undefined {
  try {
    const message: RelayRpc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (message?.v !== 1 || typeof message.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(message.requestId))
      return undefined;
    if (
      message.kind === 'response' &&
      message.response?.payload?.kind === 'relay-response' &&
      message.response.payload.requestId === message.requestId
    )
      return message;
    if (message.kind === 'request' && message.request && typeof message.request === 'object') return message;
  } catch {
    return undefined;
  }
  return undefined;
}

/** One connection owns this table. Never retry an admitted operation on reconnect. */
export function createRelayPending(networkId: string, now: () => number, webSecurityCrypto: WebSecurityCryptoInput) {
  const resolvedCrypto = resolveWebSecurityCrypto(webSecurityCrypto);
  const pending = new Map<
    string,
    { hostId: string; generation: string; digest: string; finish(response?: Response): void }
  >();
  return {
    request(
      hostId: string,
      generation: string,
      request: RelayApplicationRequest,
      signal: AbortSignal,
      send: (bytes: Uint8Array, beginSend: () => boolean) => Promise<boolean>,
    ): Promise<Response> {
      if (signal.aborted || pending.size >= 128 || [...pending.values()].filter((p) => p.hostId === hostId).length >= 8)
        return Promise.reject(new Error('Relay unavailable'));
      const requestId = crypto.randomUUID();
      const bytes = new TextEncoder().encode(
        JSON.stringify({ v: 1, kind: 'request', requestId, request } satisfies RelayRpc),
      );
      if (bytes.length > 780_000) return Promise.reject(new Error('Relay request too large'));
      const digest = federationDigest(bytes, resolvedCrypto);
      const write = !['GET', 'HEAD'].includes(request.method.toUpperCase());
      return Effect.runPromise(
        Effect.callback<Response, RelayRequestFailure>((resume) => {
          let sent = false;
          const abort = () => finish();
          const timer = setTimeout(abort, 30_000);
          function finish(response?: Response) {
            if (!pending.delete(requestId)) return;
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            if (response) resume(Effect.succeed(response));
            else
              resume(
                Effect.fail(new RelayRequestFailure({ message: sent && write ? 'uncertain' : 'Relay unavailable' })),
              );
          }
          pending.set(requestId, { hostId, generation, digest, finish });
          signal.addEventListener('abort', abort, { once: true });
          void send(bytes, () => {
            if (!pending.has(requestId)) return false;
            sent = true;
            return true;
          }).then((ok) => {
            sent = ok;
            if (!ok) finish();
          }, abort);
          return Effect.sync(() => {
            pending.delete(requestId);
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
          });
        }),
      );
    },
    receive(message: Extract<RelayRpc, { kind: 'response' }>, hostId: string, generation: string, key: string) {
      const entry = pending.get(message.requestId);
      const p = message.response.payload;
      if (
        !entry ||
        entry.hostId !== hostId ||
        entry.generation !== generation ||
        p.kind !== 'relay-response' ||
        p.requestId !== message.requestId ||
        p.networkId !== networkId ||
        p.hostId !== hostId ||
        p.generation !== generation ||
        p.requestDigest !== entry.digest ||
        !verifyEnvelope(key, 'po/host-request/v1', message.response, now(), resolvedCrypto)
      )
        return;
      entry.finish(
        new Response(p.body, { status: p.status, headers: p.contentType ? { 'content-type': p.contentType } : {} }),
      );
    },
    close() {
      for (const entry of pending.values()) entry.finish();
    },
  };
}

/** Only public, signed ephemeral key material may cross the gateway in clear.
 * This is not a general peer token or a grant to perform application operations. */
export interface RelayLinkFrame {
  v: 1;
  kind: 'link';
  proof: import('./peerLink/type').SignedRosterLinkProof;
}
export function isRelayLink(value: unknown): value is RelayLinkFrame {
  const frame = value as RelayLinkFrame;
  const proof = frame?.proof;
  const p = proof?.payload;
  return (
    frame?.v === 1 &&
    frame.kind === 'link' &&
    Object.keys(frame).sort().join(',') === 'kind,proof,v' &&
    proof?.tag === 'po/host-request/v1' &&
    Object.keys(proof).sort().join(',') === 'payload,signature,tag' &&
    typeof proof.signature === 'string' &&
    /^[A-Za-z0-9_-]{86}$/.test(proof.signature) &&
    !!p &&
    Object.keys(p).sort().join(',') ===
      'challenge,destinationHostId,echo,epoch,expiresAt,hostId,issuedAt,networkId,publicKey' &&
    typeof p.networkId === 'string' &&
    typeof p.hostId === 'string' &&
    typeof p.destinationHostId === 'string' &&
    !!p.destinationHostId &&
    p.destinationHostId.length <= 128 &&
    typeof p.challenge === 'string' &&
    /^[a-f0-9-]{36}$/.test(p.challenge) &&
    typeof p.publicKey === 'string' &&
    /^[A-Za-z0-9_-]{87}$/.test(p.publicKey) &&
    typeof p.echo === 'string' &&
    (!p.echo || /^[A-Za-z0-9_-]{87}$/.test(p.echo)) &&
    [p.epoch, p.issuedAt, p.expiresAt].every(Number.isSafeInteger)
  );
}

export function forwardRelayTraffic(
  value: unknown,
  networkId: string,
  source: string,
  send: (hostId: string, frame: NetworkRelayFrame | RelayLinkFrame) => boolean,
): boolean {
  if (!isRelayLink(value)) return forwardNetworkFrame(value, send);
  const p = value.proof.payload;
  return (
    p.networkId === networkId &&
    p.hostId === source &&
    p.destinationHostId !== source &&
    send(p.destinationHostId, value)
  );
}
