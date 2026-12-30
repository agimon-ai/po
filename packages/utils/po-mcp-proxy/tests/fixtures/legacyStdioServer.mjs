import { Server } from '@modelcontextprotocol/sdk-v1/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk-v1/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk-v1/types.js';

const server = new Server({ name: 'legacy-stdio-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'legacy_ping',
      description: 'Legacy MCP handshake fixture',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: 'pong-from-legacy' }],
}));

await server.connect(new StdioServerTransport());
