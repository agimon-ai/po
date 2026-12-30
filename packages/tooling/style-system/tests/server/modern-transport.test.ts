import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { createServer } from '../../src/server';
import { HttpTransportHandler } from '../../src/transports/http';

describe('modern-only style-system MCP', () => {
  it('serves tools to a modern client', async () => {
    const server = createServer();
    const client = new Client({ name: 'style-modern-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      expect((await client.listTools()).tools.some((tool) => tool.name === 'list_themes')).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('does not accept incoming SSE paths', async () => {
    const transport = new HttpTransportHandler(createServer, 0, undefined, createNodeStyleSystemHost());
    await transport.start();
    try {
      const origin = `http://localhost:${transport.getPort()}`;
      expect((await fetch(`${origin}/sse`)).status).toBe(404);
      expect((await fetch(`${origin}/mcp`)).status).not.toBe(404);
    } finally {
      await transport.stop();
    }
  });
});
