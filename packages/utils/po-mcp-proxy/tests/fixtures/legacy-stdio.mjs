import { Server } from '@modelcontextprotocol/sdk-v1/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk-v1/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk-v1/types.js';

const server = new Server({ name: 'legacy-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'legacy_echo',
      description: 'Echo from an SDK v1 server',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const text = request.params.arguments?.text ?? 'legacy';
  if (typeof text !== 'string') throw new Error('text must be a string');
  return { content: [{ type: 'text', text }] };
});

await server.connect(new StdioServerTransport());
