import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

serveStdio(() => {
  const server = new Server({ name: 'v2-default-legacy-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [{ name: 'v2_default_ping', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler('tools/call', async () => ({
    content: [{ type: 'text', text: 'pong-from-v2-default' }],
  }));
  return server;
});
