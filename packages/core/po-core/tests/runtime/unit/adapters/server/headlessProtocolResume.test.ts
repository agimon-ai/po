import { createNodePlatform } from '@agimon-ai/po-host-node';

import { bindGenerationContext } from '../../../../../src/server/generationGate';

bindGenerationContext(createNodePlatform().asyncContext);

import { memoryLinkPair, type ProtocolLink } from '@agimon-ai/po-contract';
import {
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
} from '@agimon-ai/po-transport';
import { describe, expect, it, vi } from 'vitest';

import { poHubMediaIdentity } from '../../../../../src/schemas/hubChannelConnection';
import {
  PoHubAccessContract,
  PoHubContract,
  PoHubLifecycleContract,
  PoHubRevisionsContract,
} from '../../../../../src/schemas/protocolHubContract';
import type { HeadlessHub } from '../../../../../src/server/headlessHub';
import { createHeadlessProtocol } from '../../../../../src/server/headlessProtocol';

const decoder = new TextDecoder();
const decodeFrame = (message: Uint8Array): readonly [string, ...unknown[]] =>
  JSON.parse(decoder.decode(message)) as readonly [string, ...unknown[]];

function makeHub(visible: () => string[], revisions: () => Record<string, number>) {
  const listeners = new Set<(event: unknown) => void>();
  const row = (id: string) => ({
    id,
    workspaceId: 'w1',
    name: id,
    cwd: '/tmp',
    createdAt: 1,
    updatedAt: 1,
    phase: 'idle',
    phaseSince: 1,
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: true,
    awaitingInput: false,
  });
  const hub = {
    workspaces: () => [{ id: 'w1', name: 'W1', root: '/tmp', kind: 'local', available: true }],
    snapshot: () => visible().map(row),
    session: (id: string) => (visible().includes(id) ? row(id) : undefined),
    revisions,
    lifecycle: {
      list: () =>
        visible().map((sessionId) => ({
          sessionId,
          workspaceId: 'w1',
          phase: 'idle',
          updatedAt: 1,
          attached: true,
          sleeping: false,
          held: false,
          awaitingInput: false,
        })),
      subscribe: () => () => {},
    },
    onEvent: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    disconnectChannels: () => {},
    childThread: () => undefined,
    emit: (event: unknown) => {
      for (const listener of listeners) listener(event);
    },
  } as unknown as HeadlessHub;
  return hub;
}

describe('headlessProtocol Wire v2 delta resume integration', () => {
  it('resumes hub, lifecycle, access, and revisions with delta frames for verified identity', async () => {
    const visible = Array.from({ length: 100 }, (_, index) => `s${index + 1}`);
    let rev = 1;
    const hub = makeHub(
      () => [...visible],
      () => ({ 'host:config': rev }),
    );
    const protocol = createHeadlessProtocol({
      hub,
      protocol: {
        createServer: (options) => createProtocolServer({ ...options, resume: true }),
      },
    });

    const hostIdentity = poHubMediaIdentity({ kind: 'host' }, 'host-a')!;
    const framesByConn: (readonly [string, ...unknown[]])[][] = [];
    const hubBytes: number[] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const [serverRaw, clientRaw] = memoryLinkPair();
        const sent: (readonly [string, ...unknown[]])[] = [];
        framesByConn.push(sent);
        const serverLink: ProtocolLink = {
          ...serverRaw,
          send(message, meta) {
            const frame = decodeFrame(message);
            sent.push(frame);
            // The first hold is po.hub. Measure encoded bytes, excluding the other three contracts.
            if (frame[1] === 0 && (frame[0] === 'b' || frame[0] === 's')) hubBytes.push(message.byteLength);
            serverRaw.send(message, meta);
          },
        };
        protocol.accept(serverLink, {
          mediaIdentity: hostIdentity,
          client: {
            clientKind: 'web',
            version: 1,
            platform: 'macos',
            deviceId: 'd1',
            deviceName: 'Mac',
            instanceId: 'i1',
            nameUpdatedAt: 0,
          },
        });
        return clientRaw;
      },
    });

    try {
      const hubRef = client.hold(PoHubContract, {});
      const lifeRef = client.hold(PoHubLifecycleContract, {});
      const accessRef = client.hold(PoHubAccessContract, {});
      const revRef = client.hold(PoHubRevisionsContract, {});
      await client.connect();
      await Promise.all([hubRef.ready, lifeRef.ready, accessRef.ready, revRef.ready]);

      client.disconnect();
      await vi.waitFor(() => expect(client.connected).toBe(false), { interval: 1 });
      await new Promise((resolve) => setTimeout(resolve, 5));

      rev = 2;
      await client.connect();
      await vi.waitFor(
        () =>
          expect(
            hubRef.status === 'live' &&
              lifeRef.status === 'live' &&
              accessRef.status === 'live' &&
              revRef.status === 'live',
          ).toBe(true),
        { interval: 5 },
      );

      expect(hubBytes).toHaveLength(2);
      expect(hubBytes[1]).toBeLessThan(hubBytes[0]!);
      const secondFrames = framesByConn[1]!;
      const firstByHold = new Map<number, string>();
      for (const frame of secondFrames) {
        if (frame[0] === 'b' || frame[0] === 's') {
          const hold = frame[1] as number;
          if (!firstByHold.has(hold)) firstByHold.set(hold, frame[0]);
        }
      }
      // All 4 opted-in hub contracts must resume with delta frames ('s').
      expect(firstByHold.size).toBe(4);
      for (const tag of firstByHold.values()) expect(tag).toBe('s');
    } finally {
      client.dispose();
      await protocol.close();
    }
  });

  it('fails closed when verified identity is absent, cloudChat is true, or client metadata tries to spoof', async () => {
    const hub = makeHub(
      () => ['s1'],
      () => ({ 'host:config': 1 }),
    );
    const protocol = createHeadlessProtocol({
      hub,
      protocol: {
        createServer: (options) => createProtocolServer({ ...options, resume: true }),
      },
    });

    const hostA = poHubMediaIdentity({ kind: 'host' }, 'host-a')!;
    const hostB = poHubMediaIdentity({ kind: 'host' }, 'host-b')!;
    let mode: 'anon' | 'cloud' | 'hostA' | 'hostB' = 'anon';
    const framesByConn: (readonly [string, ...unknown[]])[][] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const [serverRaw, clientRaw] = memoryLinkPair();
        const sent: (readonly [string, ...unknown[]])[] = [];
        framesByConn.push(sent);
        const serverLink: ProtocolLink = {
          ...serverRaw,
          send(message, meta) {
            sent.push(decodeFrame(message));
            serverRaw.send(message, meta);
          },
        };
        const sameSpoofedClient = {
          clientKind: 'web' as const,
          version: 1 as const,
          platform: 'macos' as const,
          deviceId: 'same-device',
          deviceName: 'Spoof',
          instanceId: 'same-instance',
          nameUpdatedAt: 0,
        };
        if (mode === 'anon') protocol.accept(serverLink, { client: sameSpoofedClient });
        else if (mode === 'cloud')
          protocol.accept(serverLink, { mediaIdentity: hostA, cloudChat: true, client: sameSpoofedClient });
        else if (mode === 'hostA') protocol.accept(serverLink, { mediaIdentity: hostA, client: sameSpoofedClient });
        else protocol.accept(serverLink, { mediaIdentity: hostB, client: sameSpoofedClient });
        return clientRaw;
      },
    });

    try {
      const ref = client.hold(PoHubRevisionsContract, {});
      // Absent verified identity -> no token.
      await client.connect();
      await ref.ready;
      expect(framesByConn[0]!.find((f) => f[0] === 'h')).toEqual(['h', 2]);
      client.disconnect();
      await vi.waitFor(() => expect(client.connected).toBe(false), { interval: 1 });

      // cloudChat -> no token.
      mode = 'cloud';
      await client.connect();
      await vi.waitFor(() => expect(framesByConn[1]!.some((f) => f[0] === 'h')).toBe(true), { interval: 5 });
      expect(framesByConn[1]!.find((f) => f[0] === 'h')).toEqual(['h', 2]);
      client.disconnect();
      await vi.waitFor(() => expect(client.connected).toBe(false), { interval: 1 });

      // hostA connects -> gets token. Then hostB reconnects with identical spoofed client metadata -> must miss ('b').
      mode = 'hostA';
      const ref2 = client.hold(PoHubRevisionsContract, {});
      await client.connect();
      await ref2.ready;
      expect(typeof (framesByConn[2]!.find((f) => f[0] === 'h')?.[2] as { resume?: string } | undefined)?.resume).toBe(
        'string',
      );
      client.disconnect();
      await vi.waitFor(() => expect(client.connected).toBe(false), { interval: 1 });
      await new Promise((resolve) => setTimeout(resolve, 5));

      mode = 'hostB';
      await client.connect();
      await vi.waitFor(() => expect(ref2.status).toBe('live'), { interval: 5 });
      expect(framesByConn[3]!.find((f) => f[0] === 'b' || f[0] === 's')?.[0]).toBe('b');
    } finally {
      client.dispose();
      await protocol.close();
    }
  });

  it('purges retained baselines on reauthorize() even while disconnected', async () => {
    let sessions = ['s1', 's2'];
    const hub = makeHub(
      () => [...sessions],
      () => ({ 'host:config': 1 }),
    );
    const protocol = createHeadlessProtocol({
      hub,
      protocol: {
        createServer: (options) => createProtocolServer({ ...options, resume: true }),
      },
    });

    const hostIdentity = poHubMediaIdentity({ kind: 'host' }, 'host-a')!;
    const framesByConn: (readonly [string, ...unknown[]])[][] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const [serverRaw, clientRaw] = memoryLinkPair();
        const sent: (readonly [string, ...unknown[]])[] = [];
        framesByConn.push(sent);
        const serverLink: ProtocolLink = {
          ...serverRaw,
          send(message, meta) {
            sent.push(decodeFrame(message));
            serverRaw.send(message, meta);
          },
        };
        protocol.accept(serverLink, { mediaIdentity: hostIdentity });
        return clientRaw;
      },
    });

    try {
      const ref = client.hold(PoHubContract, {});
      await client.connect();
      await ref.ready;
      expect(Object.keys(ref.sessions.value)).toEqual(['s1', 's2']);

      client.disconnect();
      await vi.waitFor(() => expect(client.connected).toBe(false), { interval: 1 });
      await new Promise((resolve) => setTimeout(resolve, 5));

      // Authority changes while disconnected.
      sessions = ['s1'];
      protocol.reauthorize();

      await client.connect();
      await vi.waitFor(() => expect(Object.keys(ref.sessions.value)).toEqual(['s1']), { interval: 5 });
      expect(framesByConn[1]!.find((f) => f[0] === 'b' || f[0] === 's')?.[0]).toBe('b');
    } finally {
      client.dispose();
      await protocol.close();
    }
  });

  it('emits removal delta when session access narrows without reauthorize()', async () => {
    let sessions = ['s1', 's2'];
    const hub = makeHub(
      () => [...sessions],
      () => ({ 'host:config': 1 }),
    );
    const protocol = createHeadlessProtocol({
      hub,
      protocol: {
        createServer: (options) => createProtocolServer({ ...options, resume: true }),
      },
    });

    const hostIdentity = poHubMediaIdentity({ kind: 'host' }, 'host-a')!;
    const framesByConn: (readonly [string, ...unknown[]])[][] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const [serverRaw, clientRaw] = memoryLinkPair();
        const sent: (readonly [string, ...unknown[]])[] = [];
        framesByConn.push(sent);
        const serverLink: ProtocolLink = {
          ...serverRaw,
          send(message, meta) {
            sent.push(decodeFrame(message));
            serverRaw.send(message, meta);
          },
        };
        protocol.accept(serverLink, {
          mediaIdentity: hostIdentity,
          authorizeSession: (id) => sessions.includes(id),
        });
        return clientRaw;
      },
    });

    try {
      const ref = client.hold(PoHubContract, {});
      await client.connect();
      await ref.ready;
      expect(Object.keys(ref.sessions.value)).toEqual(['s1', 's2']);

      client.disconnect();
      await vi.waitFor(() => expect(client.connected).toBe(false), { interval: 1 });
      await new Promise((resolve) => setTimeout(resolve, 5));

      sessions = ['s1'];
      await client.connect();
      await vi.waitFor(() => expect(Object.keys(ref.sessions.value)).toEqual(['s1']), { interval: 5 });
      expect(framesByConn[1]!.find((f) => f[0] === 'b' || f[0] === 's')?.[0]).toBe('s');
    } finally {
      client.dispose();
      await protocol.close();
    }
  });
});
