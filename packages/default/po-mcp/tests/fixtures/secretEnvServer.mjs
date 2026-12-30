import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

// Refuses to start without its secret, so a connection proves the child received it.
if (!process.env.API_KEY) process.exit(3);

const server = new McpServer({ name: 'po-secret-fixture', version: '1.0.0' });
server.registerTool('key_length', { description: 'Length of the API key this child received.' }, async () => ({
  content: [{ type: 'text', text: String(process.env.API_KEY?.length ?? 0) }],
}));
await server.connect(new StdioServerTransport());
