import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

import { Server } from '@modelcontextprotocol/sdk-v1/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk-v1/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk-v1/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk-v1/types.js';

const mode = process.argv[2] === 'sse' ? 'sse' : 'http';
const sessions = new Map();

function createFixtureServer() {
  const server = new Server({ name: `legacy-${mode}-fixture`, version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: `${mode}_ping`, inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text', text: `pong-from-legacy-${mode}` }],
  }));
  return server;
}

const listener = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (mode === 'sse') {
      if (request.method === 'GET' && url.pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', response);
        sessions.set(transport.sessionId, transport);
        transport.onclose = () => sessions.delete(transport.sessionId);
        await createFixtureServer().connect(transport);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/messages') {
        const transport = sessions.get(url.searchParams.get('sessionId'));
        if (transport) return await transport.handlePostMessage(request, response);
      }
    } else if (request.method === 'POST' && url.pathname === '/mcp') {
      const sessionId = request.headers['mcp-session-id'];
      let transport = sessions.get(sessionId);
      if (!transport && sessionId === undefined) {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
        transport.onclose = () => sessions.delete(transport.sessionId);
        await createFixtureServer().connect(transport);
        await transport.handleRequest(request, response);
        if (transport.sessionId) sessions.set(transport.sessionId, transport);
        return;
      }
      if (transport) return await transport.handleRequest(request, response);
    }
    response.writeHead(404).end();
  } catch (error) {
    console.error(error);
    if (!response.headersSent) response.writeHead(500).end();
  }
});

listener.listen(0, '127.0.0.1', () => {
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Fixture failed to bind an HTTP port');
  process.stdout.write(`${address.port}\n`);
});
