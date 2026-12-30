import { describe, expect, test, vi } from 'vitest';

import { BridgeMcpServer, createBridgeMcpHost, type McpServerCapabilities } from '../mcp-server.js';
import { createTestMcpCapabilities } from './mcpCapabilities.js';

describe('BridgeMcpServer capability injection', () => {
  test('rejects starting without injected HTTP and crypto capabilities', async () => {
    await expect(BridgeMcpServer.start(undefined as unknown as McpServerCapabilities)).rejects.toThrow(
      /injected HTTP and crypto capabilities/,
    );
  });

  test('uses injected timingSafeEqual and enforces host, auth, and body size checks', async () => {
    const base = createTestMcpCapabilities();
    const timingSafeEqual = vi.fn((left: Uint8Array, right: Uint8Array) => base.crypto.timingSafeEqual(left, right));
    const server = await BridgeMcpServer.start({
      http: base.http,
      crypto: { timingSafeEqual },
    });
    try {
      const auth = server.descriptor().headers[0]!.value;
      const wrongSameLength = `Bearer ${'0'.repeat(server.token.length)}`;

      const unauth = await fetch(server.url, {
        method: 'POST',
        headers: { Authorization: wrongSameLength, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(unauth.status).toBe(401);
      expect(timingSafeEqual).toHaveBeenCalledTimes(1);

      const tooLarge = await server.handle(
        new Request(server.url, {
          method: 'POST',
          headers: {
            Authorization: auth,
            'Content-Type': 'application/json',
            'Content-Length': String(16 * 1024 * 1024 + 1),
          },
          body: '{}',
        }),
      );
      expect(tooLarge.status).toBe(413);
      expect(timingSafeEqual).toHaveBeenCalledTimes(2);
    } finally {
      server.close();
    }
  });

  test('scopes loopback HTTP listeners per host instance with no global state', async () => {
    const hostA = createBridgeMcpHost(createTestMcpCapabilities());
    const hostB = createBridgeMcpHost(createTestMcpCapabilities());
    const serverA = await hostA.start();
    const serverB = await hostB.start();
    try {
      const portA = new URL(serverA.url).port;
      const portB = new URL(serverB.url).port;
      expect(portA).not.toBe(portB);

      serverA.close();
      await expect(fetch(serverA.url, { method: 'POST', body: '{}' })).rejects.toThrow();

      // Closing hostA must not affect hostB.
      const stillUp = await fetch(serverB.url, { method: 'POST', body: '{}' });
      expect(stillUp.status).toBe(401);
    } finally {
      serverA.close();
      serverB.close();
    }
  });
});
