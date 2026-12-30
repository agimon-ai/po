import { serverPlugin } from '@agimon-ai/po-approval/extensions/server';
import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoHubContract, webSocketLink, type WebSocketLike } from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createPoProtocolClient, memoryLinkPair, poProtocol } from '@agimon-ai/po-transport';
import { Layer } from 'effect';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';
import { cloudChatAcceptor, remoteProtocolAcceptor } from '../../src/builders/server/runtime';

it('carries only transport-admitted channels through approval.decide, not client metadata', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: {} as never,
    computerUse: {
      available: true,
      enabled: false,
      request: vi.fn(),
      authorize: (headers) => headers.get('x-po-desktop') === 'desktop-proof',
      ownsSession: () => false,
    },
  });
  onTestFinished(() => hub.close());
  // Keep the shipped approval methods and substitute only the backing queue.
  const decide = vi.fn(async () => undefined);
  const queue = { open: async () => [{ id: 'request' }], decide };
  const host = serverPlugin.host!;
  const root = host.roots[0]!;
  const plugin = defineEffectServerPlugin({
    name: serverPlugin.name,
    host: { ...host, roots: [{ ...root, layer: Layer.succeed(root.tag, queue) }] },
  });
  await hub.serveScope();
  await hub.installPackages({ scope: 'host' }, [plugin]);
  const server = await serveHeadlessServer({ protocol: poProtocol, headlessHub: hub, port: 0, token: 'secret' });
  onTestFinished(() => server.close());
  const metadata = {
    version: 1,
    deviceId: 'paired',
    deviceName: 'Phone',
    clientKind: 'ios',
    nameUpdatedAt: 1,
  } as const;
  const mount = { scope: 'host' } as const;
  const call = {
    service: 'approval',
    method: 'decide',
    input: { sessionId: 's1', id: 'request', revision: 1, decision: 'approve' },
  };
  const invoke = vi.spyOn(hub, 'invokePlugin');
  const cloud = cloudChatAcceptor(() => server);
  const forged = { ...metadata, interactiveChannel: 'web', trustedDeviceId: 'verified-key' };
  const remote = remoteProtocolAcceptor(() => server);
  // No grant is installed. Even forged interactive metadata cannot open a Cloud approval channel.
  expect(
    cloud(
      '/api/ws',
      memoryLinkPair()[0],
      {
        issuer: 'https://cloud.example',
        org: 'org',
        subject: 'owner',
        protocolVersion: 1,
        deviceAdmissionId: 'phone',
        grantEpoch: 'epoch',
        hostId: 'host',
        linkBinding: 'binding',
        enrollmentGeneration: '1',
      },
      forged,
    ),
  ).toBe(false);
  expect(decide).not.toHaveBeenCalled();
  for (const admission of ['token', 'desktop', 'unpaired', 'paired'] as const) {
    const client = createPoProtocolClient({
      openLink: async () => {
        if (admission === 'paired' || admission === 'unpaired') {
          const [link, peer] = memoryLinkPair();
          expect(
            remote('/api/ws', link, 'paired', forged, undefined, admission === 'paired' ? 'verified-key' : undefined),
          ).toBe(true);
          return peer;
        }
        const socket = new WebSocket(
          server.url.replace('http:', 'ws:') + '/api/ws?poClient=' + encodePoClientMetadata(metadata),
          {
            headers: {
              authorization: 'Bearer secret',
              ...(admission === 'desktop' ? { 'x-po-desktop': 'desktop-proof' } : {}),
            },
          },
        );
        const link = webSocketLink(socket as unknown as WebSocketLike);
        await new Promise<void>((resolve, reject) => {
          socket.once('open', resolve);
          socket.once('error', reject);
        });
        return link;
      },
    });
    try {
      await client.connect();
      const ref = await client.get(PoHubContract, {});
      for (const request of [
        { mount, ...call },
        {
          mount,
          service: 'po.protocol-forward',
          method: 'invoke',
          input: { ...call, client: { ...metadata, clientKind: 'desktop' } },
        },
      ]) {
        decide.mockClear();
        expect(await ref.invoke(request)).toEqual({ ok: true });
        expect(invoke.mock.calls.at(-1)?.[2]?.client?.clientKind).toBe(
          request.service === 'approval' ? 'ios' : 'desktop',
        );
        expect(decide).toHaveBeenCalledWith(
          'request',
          1,
          'approve',
          undefined,
          expect.objectContaining({
            hostOwner: true,
            channel: admission === 'desktop' ? 'web' : admission === 'paired' ? 'phone' : undefined,
          }),
        );
      }
    } finally {
      client.dispose();
    }
  }
});
