import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeStreamableHttpHost, NodeStreamableHttpTransportHandler } from '../../src/bin/transportHost';
import { createServer } from '../../src/server/index';
import { StreamableHttpTransportHandler } from '../../src/transports/streamable-http';

const TEST_TOOL_NAME = 'test_tool';

async function getAvailablePort(): Promise<number> {
  const server = createHttpServer();
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to resolve ephemeral port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve((address as AddressInfo).port)));
    });
  });
}

function createTestServer(): Server {
  const server = new Server({ name: 'test-server', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [{ name: TEST_TOOL_NAME, description: 'Test tool', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler('tools/call', async (request) => ({
    content: [{ type: 'text', text: JSON.stringify({ echoedName: request.params.name }) }],
  }));
  return server;
}

function createClient(mode: 'modern' | 'legacy' = 'modern'): Client {
  return new Client(
    { name: `browse-http-${mode}-test-client`, version: '1.0.0' },
    {
      versionNegotiation: { mode: mode === 'modern' ? { pin: '2026-07-28' } : 'legacy' },
    },
  );
}

describe('StreamableHttpTransportHandler', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('serves modern discovery and tool requests with a fresh SDK server for each request', async () => {
    const port = await getAvailablePort();
    const factory = vi.fn(() => ({ server: createTestServer() }));
    const handler = new StreamableHttpTransportHandler(factory, {
      host: '127.0.0.1',
      port,
      httpHost: createNodeStreamableHttpHost(),
    });
    await handler.start();
    const client = createClient();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));

    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('modern');
      const tools = await client.listTools();
      expect(tools.tools.map(({ name }) => name)).toContain(TEST_TOOL_NAME);
      const result = await client.callTool({ name: TEST_TOOL_NAME, arguments: {} });
      expect(result.content).toContainEqual({ type: 'text', text: JSON.stringify({ echoedName: TEST_TOOL_NAME }) });
      expect(factory.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    } finally {
      await client.close();
      await transport.close();
      await handler.stop();
    }
  });

  it('drains one telemetry owner for multiple request servers without writing stdout', async () => {
    const traces: string[] = [];
    const collector = createHttpServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      if (request.url === '/v1/traces') traces.push(body);
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const collectorPort = (collector.address() as AddressInfo).port;
    vi.stubEnv('OTEL_SDK_DISABLED', 'false');
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `http://127.0.0.1:${collectorPort}`);
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', '');
    vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', '');
    const port = await getAvailablePort();
    const handler = new StreamableHttpTransportHandler(() => ({ server: createServer({ tools: {} }) }), {
      host: '127.0.0.1',
      port,
      httpHost: createNodeStreamableHttpHost(),
    });
    const client = createClient();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    const stdout = vi.spyOn(process.stdout, 'write');
    try {
      await handler.start();
      await client.connect(transport);
      await client.listTools();
      await client.listTools();
      await client.close();
      const closing = handler.stop();
      expect(handler.stop()).toBe(closing);
      await closing;
      expect(traces).toHaveLength(1);
      expect(traces[0].match(/"name":"mcp.server.list_tools"/gu)).toHaveLength(2);
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      await client.close();
      await transport.close();
      await handler.stop();
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => collector.close(() => resolve()));
    }
  });

  it('rejects legacy initialization without serving legacy tools', async () => {
    const port = await getAvailablePort();
    const factory = vi.fn(() => ({ server: createTestServer() }));
    const handler = new StreamableHttpTransportHandler(factory, {
      host: '127.0.0.1',
      port,
      httpHost: createNodeStreamableHttpHost(),
    });
    await handler.start();
    const client = createClient('legacy');
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    try {
      await expect(client.connect(transport)).rejects.toThrow();
      expect(factory).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await transport.close();
      await handler.stop();
    }
  });

  it('keeps application resources until shutdown, not client disconnect', async () => {
    const port = await getAvailablePort();
    const onClose = vi.fn().mockResolvedValue(undefined);
    const handler = new StreamableHttpTransportHandler(() => ({ server: createTestServer(), onClose }), {
      host: '127.0.0.1',
      port,
      httpHost: createNodeStreamableHttpHost(),
    });
    await handler.start();
    const client = createClient();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    await client.connect(transport);
    await client.listTools();
    await client.close();
    await transport.close();
    expect(onClose).not.toHaveBeenCalled();
    await handler.stop();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('passes owner and profile headers to each request factory', async () => {
    const port = await getAvailablePort();
    const factory = vi.fn(() => ({ server: createTestServer() }));
    const handler = new StreamableHttpTransportHandler(factory, {
      host: '127.0.0.1',
      port,
      httpHost: createNodeStreamableHttpHost(),
    });
    await handler.start();
    const client = createClient();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { 'x-profile': 'work', 'x-browse-owner': 'agent-a' } },
    });
    try {
      await client.connect(transport);
      await client.listTools();
      expect(factory).toHaveBeenCalledWith(
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-profile': 'work', 'x-browse-owner': 'agent-a' }),
        }),
      );
    } finally {
      await client.close();
      await transport.close();
      await handler.stop();
    }
  });

  it('fails explicitly when no HTTP host is provided', async () => {
    const handler = new StreamableHttpTransportHandler(() => ({ server: createTestServer() }), {
      host: '127.0.0.1',
      port: 0,
    });
    await expect(handler.start()).rejects.toThrow(/StreamableHttpHost/);
  });

  it('wires the Node host adapter by default in NodeStreamableHttpTransportHandler', async () => {
    const port = await getAvailablePort();
    const handler = new NodeStreamableHttpTransportHandler(() => ({ server: createTestServer() }), {
      host: '127.0.0.1',
      port,
    });
    await handler.start();
    try {
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    } finally {
      await handler.stop();
    }
  });
});
