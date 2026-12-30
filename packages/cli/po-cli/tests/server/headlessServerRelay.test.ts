import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol } from '@agimon-ai/po-transport';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';

it.each(['acceptance', 'socket'] as const)(
  'logs network relay %s failures before closing the client',
  async (failure) => {
    const hub = createHeadlessHub({ platform: createNodePlatform(), manager: {} as never });
    const onNotice = vi.fn();
    const acceptNetworkRelay = vi.fn(async () => {
      if (failure === 'acceptance') throw new Error('relay unavailable');
    });
    const server = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      port: 0,
      acceptNetworkRelay,
      onNotice,
    });
    const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}/api/networks/test/relay`);
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      if (failure === 'socket') socket.send('x'.repeat(1024 * 1024 + 1));
      await closed;
      expect(acceptNetworkRelay).toHaveBeenCalledTimes(1);
      expect(onNotice).toHaveBeenCalledWith(
        failure === 'acceptance'
          ? 'Network relay failed: relay unavailable'
          : 'Network relay socket failed: Max payload size exceeded',
      );
    } finally {
      socket.terminate();
      await server.close();
      await hub.close();
    }
  },
);
