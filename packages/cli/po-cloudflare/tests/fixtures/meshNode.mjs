import { createPrivateKey } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { decodeRelayRpc } from '@agimon-ai/po-mesh';
import { createRosterPeerLink } from '@agimon-ai/po-mesh/rosterPeerLink';
import { signEnvelope, verifyEnvelope } from '@agimon-ai/po-web-security/deviceProof';

import { connectNetworkRelay } from '../../../po-cli/src/builders/server/networkRelay.ts';

const [config] = await once(process, 'message');
const { issuer, origin, networkId, hostId, privateKey, snapshot } = config;
function isExecution(target) {
  return (
    !!config.executionOrigin &&
    target.origin === 'https://po.local' &&
    /^\/api\/network\/workspaces\/[^/]+\/(execution\/(probe|admit|read|observe|control)|directory\/discover)$/.test(
      target.pathname,
    )
  );
}
const key = createPrivateKey(privateKey);
const hosts = snapshot.hosts.map((h) => h.payload);
const hostKey = (id) => hosts.find((h) => h.hostId === id)?.publicKey;
const peer = createRosterPeerLink({
  crypto: nodeWebSecurityCrypto,
  hostId,
  now: Date.now,
  roster: () => ({ networkId, epoch: snapshot.epoch, hosts }),
  sign: (p) => signEnvelope(key, 'po/host-request/v1', p, nodeWebSecurityCrypto),
  authorize: async (_, id, network) => network === networkId && !!hostKey(id),
  // The Cloud destination, not the forwarding Node, checks device proofs and replay.
  verifyRequest: async (bytes, id) => {
    const rpc = decodeRelayRpc(bytes);
    return rpc?.kind === 'response'
      ? verifyEnvelope(hostKey(id), 'po/host-request/v1', rpc.response, Date.now(), nodeWebSecurityCrypto)
      : rpc?.kind === 'request' &&
          (new URL(rpc.request.url).origin === issuer || isExecution(new URL(rpc.request.url)));
  },
});
const path = '/api/networks/' + networkId + '/relay';
// Only loopback transport is downgraded to ws. The production client signs the challenge.
const events = new EventEmitter();
const socket = new WebSocket(origin.replace('http', 'ws') + path + '?hostId=' + hostId);
socket.addEventListener('message', (event) => events.emit('message', Buffer.from(event.data)));
socket.addEventListener('close', () => events.emit('close'));
socket.addEventListener('error', () => events.emit('error', new Error('Relay upgrade failed')));
const wire = [];
const relay = connectNetworkRelay({
  url: 'wss://cloud.test' + path,
  hostId,
  networkId,
  gatewayHostId: 'po-cloud',
  now: Date.now,
  peer,
  channels: new Map(),
  epoch: () => snapshot.epoch,
  hostKey,
  current: () => true,
  crypto: nodeWebSecurityCrypto,
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
  sign: (p) => signEnvelope(key, 'po/host-request/v1', p, nodeWebSecurityCrypto),
  signReply: (p) => signEnvelope(key, 'po/host-request/v1', p, nodeWebSecurityCrypto),
  acceptLease: async (lease) => lease.candidate === 'po-cloud',
  socket: () =>
    Object.assign(events, {
      readyState: 1,
      send(data) {
        wire.push(String(data));
        socket.send(String(data));
      },
      close() {
        socket.close();
      },
    }),
  deliver: async (bytes) => {
    const rpc = decodeRelayRpc(bytes);
    if (rpc?.kind === 'request') {
      const { url, method, headers, body } = rpc.request;
      const target = new URL(url);
      if (isExecution(target)) {
        return fetch(config.executionOrigin + target.pathname + target.search, {
          method,
          headers,
          body,
          redirect: 'manual',
        });
      }
      if (config.chatOrigin && target.pathname.includes('/sessions/room/chat/')) {
        const proof = new Headers(headers);
        const token = proof.get('x-po-identity-token');
        const { payload } = JSON.parse(proof.get('x-po-federation-envelope') ?? '{}');
        if (
          !token ||
          proof.has('authorization') ||
          proof.has('cookie') ||
          payload?.destinationHostId !== hostId ||
          payload.canonicalTarget !== target.pathname ||
          payload.networkId !== networkId ||
          payload.tokenHash !==
            Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('base64url')
        )
          return new Response(null, { status: 403 });
        return fetch(config.chatOrigin + target.pathname + target.search, {
          method,
          headers,
          body,
          redirect: 'manual',
        });
      }
      return fetch(origin + target.pathname + target.search, { method, headers, body, redirect: 'manual' });
    }
    return undefined;
  },
});
while (!relay.admitted() && relay.alive()) await delay(10);
if (!relay.admitted()) throw new Error('Relay admission failed');
process.on('message', async ({ destination, request }) => {
  try {
    const result = await relay.request(destination, request, AbortSignal.timeout(15000));
    process.send({ status: result.status, body: await result.text(), wire: wire.splice(0) });
  } catch (error) {
    process.send({ error: String(error) });
  }
});
process.send({ ready: true });
