import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { HeadlessSessionHost } from '@agimon-ai/po-core/headlessSessionHost';
import { PoSessionContract, webSocketLink, type WebSocketLike } from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createPoProtocolClient as createProtocolClient } from '@agimon-ai/po-transport';
import { poProtocol } from '@agimon-ai/po-transport';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';

const TOKEN = 'host-only-token';

async function fixture(humanInputAttribution: boolean) {
  const submitPrompt = vi.fn(async () => ({ settled: Promise.resolve() }));
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
  });
  const host = {
    runtime: {
      sessionId: 'thread',
      exited: new Promise<number>(() => undefined),
      readEntries: async () => ({ entries: [], leafId: null }),
      readState: async () => ({ sessionId: 'thread', thinkingLevel: 'off' }),
      readLifecycle: async () => ({ revision: 0, operation: null, paused: false, queue: [] }),
      submitPrompt,
      onPresentationFrame: () => () => undefined,
      listCommands: () => [],
      availableModels: async () => [],
      availableThinkingLevels: async () => [],
    },
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: async () => undefined,
  } as unknown as HeadlessSessionHost;
  hub.register({ workspaceId: 'workspace', id: 'thread', name: 'Thread', cwd: '/repo', createdAt: '2025-01-01', host });
  await hub.serveScope({ scope: 'workspace', workspaceId: 'workspace', workspaceRoot: '/repo', onNotice: vi.fn() });
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: TOKEN,
    humanInputAttribution,
  });
  const client = createProtocolClient({
    openLink: async () => {
      const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}/api/ws`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const link = webSocketLink(socket as unknown as WebSocketLike);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      return link;
    },
  });
  await client.connect();
  return { server, hub, client, submitPrompt };
}

describe('human admission transport classification', () => {
  it.each([true, false])(
    'attributes local owner only when the receiving host enables admission (%s)',
    async (enabled) => {
      const f = await fixture(enabled);
      try {
        const session = await f.client.get(PoSessionContract, { sessionId: 'thread' });
        await session.prompt({ text: 'token-only input', waitFor: 'accepted' });
        expect(f.submitPrompt.mock.calls[0]).toEqual(
          enabled
            ? ['token-only input', undefined, 'steer', undefined, { kind: 'host' }]
            : ['token-only input', undefined, 'steer', undefined],
        );
      } finally {
        f.client.dispose();
        await f.server.close();
        await f.hub.close();
      }
    },
  );
});
