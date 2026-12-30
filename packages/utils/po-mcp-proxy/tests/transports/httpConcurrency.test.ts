import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { HttpTransportHandler } from '../../src/transports/http';

function createServer(): Server {
  const server = new Server({ name: 'modern-proxy-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler('tools/call', async (request) => ({
    content: [{ type: 'text', text: `pong:${request.params.name}` }],
  }));
  return server;
}

function modernClient(): Client {
  return new Client(
    { name: 'modern-proxy-client', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  );
}

describe('modern-only HTTP transport', () => {
  const clients: Client[] = [];
  let handler: HttpTransportHandler | undefined;

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
    await handler?.stop();
    handler = undefined;
  });

  async function start(factory: () => Server = createServer): Promise<URL> {
    handler = new HttpTransportHandler(
      factory,
      { mode: 'http', port: 0, host: '127.0.0.1' },
      undefined,
      undefined,
      createNodeProxyHost(),
    );
    await handler.start();
    return new URL(`http://127.0.0.1:${handler.getPort()}/mcp`);
  }

  it('serves concurrent modern clients without MCP session IDs or shared SDK server instances', async () => {
    const factory = vi.fn(createServer);
    const endpoint = await start(factory);
    const connected = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const client = modernClient();
        clients.push(client);
        await client.connect(new StreamableHTTPClientTransport(endpoint));
        return client;
      }),
    );
    expect(connected.map((client) => client.getProtocolEra())).toEqual(['modern', 'modern', 'modern']);
    const results = await Promise.all(connected.map((client) => client.listTools()));
    expect(results.map((result) => result.tools[0]?.name)).toEqual(['ping', 'ping', 'ping']);
    expect(factory.mock.results.length).toBeGreaterThanOrEqual(3);
    expect(new Set(factory.mock.results.map((call) => call.value)).size).toBe(factory.mock.results.length);
    const tool = await connected[0].callTool({ name: 'ping', arguments: {} });
    expect(tool.content).toEqual([{ type: 'text', text: 'pong:ping' }]);
  });

  it('rejects legacy initialization and never creates an application server for it', async () => {
    const factory = vi.fn(createServer);
    const endpoint = await start(factory);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
      }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32022);
    expect(factory).not.toHaveBeenCalled();
    expect((await fetch(endpoint, { method: 'GET' })).status).toBe(405);
    expect((await fetch(endpoint, { method: 'DELETE' })).status).toBe(405);
  });

  it('closes the modern endpoint and subscriptions on shutdown', async () => {
    const endpoint = await start();
    const client = modernClient();
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(endpoint));
    expect((await client.listTools()).tools).toHaveLength(1);
    await handler?.stop();
    handler = undefined;
    await expect(fetch(endpoint)).rejects.toThrow();
  });
});
