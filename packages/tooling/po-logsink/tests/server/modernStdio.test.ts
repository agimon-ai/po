/// <reference types="node" />
import process from 'node:process';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, expect, it } from 'vitest';

// Exercise the built package rather than Vitest's source aliases. The fixture starts
// the published server/transport exports in an isolated real child process.
const childProgram = `
  const { createNodeTelemetryHost, createServer, StdioTransportHandler } = await import(${JSON.stringify(new URL('../../dist/index.mjs', import.meta.url).href)});
  const handler = new StdioTransportHandler(createServer(undefined, { telemetryHost: createNodeTelemetryHost() }));
  await handler.start();
`;

function createClient(mode: 'legacy' | 'modern'): Client {
  return new Client(
    { name: `log-sink-${mode}-fixture`, version: '1.0.0' },
    { versionNegotiation: { mode: mode === 'modern' ? { pin: '2026-07-28' } : 'legacy' } },
  );
}

function createTransport(): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: ['--input-type=module', '-e', childProgram],
    stderr: 'pipe',
  });
}

describe('built log-sink MCP stdio exposure', () => {
  it('serves the modern wire protocol with the existing tool catalog', async () => {
    const client = createClient('modern');
    const transport = createTransport();
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('modern');
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain('search_logs');
      expect(tools.tools.every((tool) => tool.inputSchema.type === 'object')).toBe(true);
      const unknown = await client.callTool({ name: 'no_such_tool', arguments: {} });
      expect(unknown.isError).toBe(true);
    } finally {
      await client.close();
      await transport.close();
    }
  }, 20_000);

  it('does not serve legacy initialize requests', async () => {
    const client = createClient('legacy');
    const transport = createTransport();
    try {
      await expect(client.connect(transport)).rejects.toThrow();
      expect(client.getProtocolEra()).not.toBe('modern');
    } finally {
      await client.close();
      await transport.close();
    }
  }, 20_000);
});
