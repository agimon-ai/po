import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { decodeRelayRpc, forwardRelayTraffic } from '@agimon-ai/po-mesh';
import { createRosterPeerLink } from '@agimon-ai/po-mesh/rosterPeerLink';
import { signEnvelope, verifyEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { expect, vi } from 'vitest';
import type WebSocket from 'ws';

import { connectNetworkRelay } from '../../src/builders/server/networkRelay';

// In-process gateway and provisioned host identities. Exercise both Node relay clients,
// including roster negotiation, sealing, reply signatures and pending-call disconnects.
export function childMirrorRelay(deliver: (request: Request) => Promise<Response>) {
  const networkId = 'mesh';
  const hosts = ['source', 'destination'].map((hostId) => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return {
      hostId,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    };
  });
  const hostKey = (id: string) => hosts.find((h) => h.hostId === id)?.publicKey;
  const sockets = new Map<string, Socket>();
  const wire: string[] = [];
  let dropReply = false;
  let lost = false;
  class Socket extends EventEmitter {
    readyState = 1;
    constructor(readonly id: string) {
      super();
      sockets.set(id, this);
    }
    receive(frame: unknown) {
      this.emit('message', Buffer.from(JSON.stringify(frame)));
    }
    send(json: string) {
      wire.push(json);
      const value = JSON.parse(json);
      if (
        value.payload?.method === 'RELAY' &&
        verifyEnvelope(hostKey(this.id)!, 'po/host-request/v1', value, Date.now(), nodeWebSecurityCrypto)
      )
        return this.receive({ admitted: true, hostId: this.id });
      forwardRelayTraffic(value, networkId, this.id, (target, frame) => {
        const socket = sockets.get(target)!;
        if (dropReply && target === 'source' && 'sealed' in frame) {
          dropReply = false;
          lost = true;
          socket.close();
        } else socket.receive(frame);
        return true;
      });
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
  }
  function open({ hostId, privateKey }: (typeof hosts)[number]) {
    const socket = new Socket(hostId);
    const peer = createRosterPeerLink({
      crypto: nodeWebSecurityCrypto,
      hostId,
      now: Date.now,
      roster: () => ({ networkId, epoch: 1, hosts }),
      sign: (payload) => signEnvelope(privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
      authorize: async (_, id, network) => network === networkId && id === 'source' && hostId === 'destination',
      verifyRequest: async (bytes, id) => {
        const message = decodeRelayRpc(bytes);
        if (message?.kind === 'response')
          return verifyEnvelope(
            hostKey(id)!,
            'po/host-request/v1',
            message.response,
            Date.now(),
            nodeWebSecurityCrypto,
          );
        if (message?.kind !== 'request' || id !== 'source') return false;
        const { headers, ...request } = message.request;
        const proof = JSON.parse(new Headers(headers).get('x-test-host')!);
        return (
          verifyEnvelope(hostKey(id)!, 'po/host-request/v1', proof, Date.now(), nodeWebSecurityCrypto) &&
          proof.payload.request === JSON.stringify(request)
        );
      },
    });
    const relay = connectNetworkRelay({
      url: 'wss://gateway/api/networks/mesh/relay',
      networkId,
      hostId,
      gatewayHostId: 'gateway',
      now: Date.now,
      sign: (payload) => signEnvelope(privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
      signReply: (payload) => signEnvelope(privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
      peer,
      epoch: () => 1,
      channels: new Map(),
      hostKey,
      current: () => true,
      crypto: nodeWebSecurityCrypto,
      socket: () => socket as unknown as WebSocket,
      sleep: (ms, signal) => delay(ms, undefined, { signal }),
      deliver: async (bytes) => {
        const rpc = decodeRelayRpc(bytes);
        if (rpc?.kind !== 'request' || hostId !== 'destination') throw new Error('Unexpected child RPC');
        const response = await deliver(new Request(rpc.request.url, rpc.request));
        if (!lost && rpc.request.url.endsWith('/admit') && response.ok) dropReply = true;
        return response;
      },
    });
    socket.receive({ challenge: 'a'.repeat(64), expiresAt: Date.now() + 30000 });
    return relay;
  }
  const clients = new Set<ReturnType<typeof open>>();
  function close() {
    for (const client of clients) client.close();
    clients.clear();
  }
  return {
    close,
    wire,
    lost: () => lost,
    async connect() {
      const source = open(hosts[0]!);
      clients.add(source);
      clients.add(open(hosts[1]!));
      await vi.waitFor(() => expect([...clients].every((c) => c.admitted())).toBe(true));
      return (operation: string, body: unknown) => {
        const request = {
          url: 'https://destination/api/network/workspaces/w/execution/' + operation,
          method: 'POST',
          body: JSON.stringify(body),
        };
        const issuedAt = Date.now();
        const proof = signEnvelope(
          hosts[0]!.privateKey,
          'po/host-request/v1',
          {
            request: JSON.stringify(request),
            issuedAt,
            expiresAt: issuedAt + 60000,
          },
          nodeWebSecurityCrypto,
        );
        return source.request(
          'destination',
          { ...request, headers: [['x-test-host', JSON.stringify(proof)]] },
          AbortSignal.timeout(3000),
        );
      };
    },
  };
}
