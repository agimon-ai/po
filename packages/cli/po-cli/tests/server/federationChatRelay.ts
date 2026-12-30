import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import {
  createFederationTransport,
  decodeRelayRpc,
  type NetworkRelayFrame,
  type RelayLinkFrame,
  type RelayApplicationRequest,
} from '@agimon-ai/po-mesh';
import { createRosterPeerLink } from '@agimon-ai/po-mesh/rosterPeerLink';
import { signEnvelope, verifyEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { vi, expect } from 'vitest';
import type WebSocket from 'ws';

import { connectNetworkRelay } from '../../src/builders/server/networkRelay';

// The Worker composition belongs to the Cloud package's TypeScript build. Use its
// outbound transport, with a provisioned roster and an in-process socket pair.
export async function cloudChatRelay(
  hostId: string,
  privateKey: KeyObject,
  deliver: (request: Request) => Promise<Response>,
) {
  const file = fileURLToPath(new URL('../../../po-cloudflare/src/composition/networkRelay.ts', import.meta.url));
  const workerAsyncContext = fileURLToPath(new URL('../../../po-cloudflare/workerAsyncContext.ts', import.meta.url));
  const workerCrypto = fileURLToPath(new URL('../../../po-cloudflare/workerCrypto.ts', import.meta.url));
  vi.doMock('virtual:po-worker-async-context', () => import(workerAsyncContext));
  vi.doMock('virtual:po-worker-crypto', () => import(workerCrypto));
  const networkId = 'personal-org';
  const cloudId = 'po-cloud';
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const hosts = [
    { hostId, publicKey: hostId, endpoints: [] },
    {
      hostId: cloudId,
      publicKey: key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      endpoints: [],
    },
  ];
  const roster = () => ({ networkId, epoch: 1, hosts, tombstones: [] });
  const wire: string[] = [];
  const events = new EventEmitter();
  function receive(frame: unknown) {
    events.emit('message', Buffer.from(JSON.stringify(frame)));
  }
  const ports = {
    networkId,
    hostId: cloudId,
    peerId: hostId,
    current: () => true,
    storage: {
      roster,
      storage: { sql: { exec: vi.fn() } },
      signRelay: <T extends { issuedAt: number; expiresAt: number }>(payload: T) =>
        signEnvelope(key.privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto),
    },
    dispatch: async () => {
      throw new Error('Unexpected local Cloud dispatch');
    },
    send(frame: NetworkRelayFrame | RelayLinkFrame) {
      wire.push(JSON.stringify(frame));
      receive(frame);
    },
  };
  type Endpoint = {
    receive(frame: NetworkRelayFrame | RelayLinkFrame): Promise<void>;
    close(): void;
    request(value: RelayApplicationRequest, signal: AbortSignal): Promise<Response>;
  };
  const worker = (await import(file)) as {
    createCloudRelay(options: typeof ports): Endpoint;
    createCloudFederationTransport(
      options: typeof ports & { relay(id: string): Endpoint | undefined },
    ): ReturnType<typeof createFederationTransport>;
  };
  const cloud = worker.createCloudRelay(ports);
  const transport = worker.createCloudFederationTransport({
    ...ports,
    relay: (id) => (id === hostId ? cloud : undefined),
  });
  const socket = Object.assign(events, {
    readyState: 1 as const,
    close() {
      events.emit('close');
    },
    send(json: string) {
      const value = JSON.parse(json);
      if (
        value.payload?.method === 'RELAY' &&
        verifyEnvelope(hostId, 'po/host-request/v1', value, Date.now(), nodeWebSecurityCrypto)
      )
        return receive({ admitted: true, hostId });
      wire.push(json);
      void cloud.receive(value);
    },
  });
  const sign = <T extends { issuedAt: number; expiresAt: number }>(payload: T) =>
    signEnvelope(privateKey, 'po/host-request/v1', payload, nodeWebSecurityCrypto);
  const peer = createRosterPeerLink({
    crypto: nodeWebSecurityCrypto,
    hostId,
    now: Date.now,
    roster,
    sign,
    authorize: async (_, id, network) => id === cloudId && network === networkId,
    verifyRequest: async (bytes, id) => id === cloudId && decodeRelayRpc(bytes)?.kind === 'request',
  });
  const node = connectNetworkRelay({
    url: 'wss://cloud.example/api/networks/personal-org/relay',
    networkId,
    hostId,
    gatewayHostId: cloudId,
    now: Date.now,
    sign,
    signReply: sign,
    peer,
    epoch: () => 1,
    channels: new Map(),
    hostKey: (id) => hosts.find((h) => h.hostId === id)?.publicKey,
    current: () => true,
    crypto: nodeWebSecurityCrypto,
    socket: () => socket as unknown as WebSocket,
    sleep: (ms, signal) => delay(ms, undefined, { signal }),
    async deliver(bytes, signal) {
      const rpc = decodeRelayRpc(bytes);
      if (rpc?.kind !== 'request') throw new Error('Expected a chat request');
      return deliver(new Request(rpc.request.url, { ...rpc.request, signal }));
    },
  });
  receive({ challenge: 'a'.repeat(64), expiresAt: Date.now() + 30000 });
  await vi.waitFor(() => expect(node.admitted()).toBe(true));
  return {
    wire,
    hostId,
    close() {
      node.close();
      peer.close();
      cloud.close();
    },
    request(input: RelayApplicationRequest) {
      return transport.request({ networkId, hostId }, input, AbortSignal.timeout(3000));
    },
  };
}
