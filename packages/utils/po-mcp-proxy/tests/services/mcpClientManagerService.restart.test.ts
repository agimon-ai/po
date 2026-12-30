import { Server } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { McpClientManagerService } from '../../src/services/McpClientManagerService';
import { HttpTransportHandler } from '../../src/transports/http';
import type { McpServerConfig } from '../../src/types';

describe('McpClientManagerService restart recovery', () => {
  let service: McpClientManagerService;
  let handler: HttpTransportHandler | undefined;
  let generation = 0;
  let portCounter = 19200;

  function getNextPort(): number {
    return portCounter++;
  }

  function createInnerServer(): Server {
    const currentGeneration = generation;
    const server = new Server({ name: 'inner-http-server', version: '1.0.0' }, { capabilities: { tools: {} } });

    server.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'ping',
          description: 'Ping the inner server',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    }));

    server.setRequestHandler('tools/call', async () => ({
      content: [{ type: 'text', text: `pong:${String(currentGeneration)}` }],
    }));

    return server;
  }

  beforeEach(() => {
    service = new McpClientManagerService(
      console,
      process.cwd(),
      undefined,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      createNodeProxyHost(),
    );
    generation = 1;
  });

  afterEach(async () => {
    await handler?.stop().catch(() => undefined);
    await service.disconnectAll().catch(() => undefined);
    handler = undefined;
  });

  it('should reconnect when the inner HTTP server restarts', async () => {
    const port = getNextPort();
    const serverConfig: McpServerConfig = {
      name: 'inner-http-server',
      transport: 'http',
      config: { url: `http://127.0.0.1:${String(port)}/mcp` },
    };

    handler = new HttpTransportHandler(
      () => createInnerServer(),
      {
        mode: 'http',
        port,
        host: '127.0.0.1',
      },
      undefined,
      undefined,
      createNodeProxyHost(),
    );
    await handler.start();

    await service.connectToServer('inner-http-server', serverConfig);
    const client = service.getClient('inner-http-server');
    expect(client).toBeDefined();
    if (!client) return;

    const initialResult = await client.callTool('ping', {});
    expect(initialResult.content[0]).toEqual({ type: 'text', text: 'pong:1' });

    await handler.stop();

    generation = 2;
    handler = new HttpTransportHandler(
      () => createInnerServer(),
      {
        mode: 'http',
        port,
        host: '127.0.0.1',
      },
      undefined,
      undefined,
      createNodeProxyHost(),
    );
    await handler.start();

    const restartedResult = await client.callTool('ping', {});
    expect(restartedResult.content[0]).toEqual({ type: 'text', text: 'pong:2' });
  });
});
