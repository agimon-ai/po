import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/sdk-v1/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk-v1/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk-v1/types.js';
import { afterEach, describe, expect, it } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { createProxyContainer, type McpOutputSchemaWarning, type SharedServices } from '../../src/index';
import { OutputSchemaCompatibilityClient } from '../../src/services/OutputSchemaCompatibilityClient';

const resources: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of resources.splice(0).reverse()) await close();
});

async function fixture(
  overrides: {
    outputSchema?: unknown;
    inputSchema?: unknown;
    description?: unknown;
    result?: unknown;
    paginated?: boolean;
    omitOutputSchema?: boolean;
    failSecondPage?: boolean;
    onSecondPage?: () => Promise<void>;
  } = {},
) {
  let calls = 0;
  let lists = 0;
  const defaultOutputSchema = {
    type: 'object',
    properties: { count: { type: 'number' } },
    required: ['count'],
  };
  const sessions: Array<{ server: Server; transport: StreamableHTTPServerTransport }> = [];
  const http: HttpServer = createServer(async (request, response) => {
    const server = new Server({ name: 'v1-output-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      lists++;
      if (request.params?.cursor) await overrides.onSecondPage?.();
      if (request.params?.cursor && overrides.failSecondPage) throw new Error('second page failed');
      const tools = [
        {
          name: 'mutate',
          inputSchema: overrides.inputSchema ?? { type: 'object' },
          ...(overrides.omitOutputSchema ? {} : { outputSchema: overrides.outputSchema ?? defaultOutputSchema }),
          ...(overrides.description !== undefined ? { description: overrides.description } : {}),
        },
        { name: 'other', inputSchema: { type: 'object' } },
      ];
      if (!overrides.paginated) return { tools };
      return request.params?.cursor ? { tools: tools.slice(1) } : { tools: tools.slice(0, 1), nextCursor: 'second' };
    });
    server.setRequestHandler(CallToolRequestSchema, async () => {
      calls++;
      return (
        overrides.result ?? {
          content: [{ type: 'text', text: 'secret-result' }],
          structuredContent: { count: 'secret-value' },
        }
      );
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    sessions.push({ server, transport });
    await server.connect(transport);
    await transport.handleRequest(request, response);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  resources.push(async () => {
    await Promise.all(sessions.map(({ server }) => server.close()));
    http.closeAllConnections();
    await new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())));
  });
  const warnings: McpOutputSchemaWarning[] = [];
  async function container(warn = true, observer?: (warning: McpOutputSchemaWarning) => void): Promise<SharedServices> {
    const shared = await createProxyContainer({
      host: createNodeProxyHost(),
      startupMode: 'lazy',
      noCache: true,
      ...(warn
        ? {
            outputSchemaValidation: {
              mode: 'warn' as const,
              onWarning: observer ?? ((warning) => warnings.push(warning)),
            },
          }
        : {}),
    });
    resources.push(() => shared.dispose());
    await shared.clientManager.connectToServer('legacy', {
      name: 'legacy',
      transport: 'http',
      config: { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` },
    });
    return shared;
  }
  async function cachedClient() {
    const client = new OutputSchemaCompatibilityClient(
      { name: 'test', version: '1.0.0' },
      { defaultCacheTtlMs: 60_000 },
      'legacy',
      { mode: 'warn', onWarning: (warning) => warnings.push(warning) },
      createNodeProxyHost(),
    );
    resources.push(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`)),
    );
    return client;
  }
  return { container, cachedClient, warnings, calls: () => calls, lists: () => lists };
}

describe('opt-in output schema compatibility over real SDK v1 HTTP', () => {
  it('lists the entire inventory despite a root allOf/$ref output descriptor, retaining the descriptor and cache', async () => {
    const outputSchema = { allOf: [{ $ref: '#/$defs/result' }], $defs: { result: { type: 'object' } } };
    const f = await fixture({ outputSchema });
    const client = (await f.container()).clientManager.getClient('legacy')!;
    expect((await client.listTools()).map(({ name }) => name)).toEqual(['mutate', 'other']);
    expect((await client.listTools())[0]).toHaveProperty('outputSchema', outputSchema);
    expect(f.lists()).toBe(2);
    expect(f.warnings).toEqual(
      Array.from({ length: 2 }, () => ({
        serverName: 'legacy',
        toolName: 'mutate',
        method: 'tools/list',
        path: 'tools/0/outputSchema',
        message: 'Output schema descriptor is not MCP-compatible.',
      })),
    );
  });

  it.each(['altered', 'removed'] as const)(
    'retains the complete cached schemas when a refresh has %s metadata then fails',
    async (change) => {
      const original = { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] };
      const options = { paginated: true, outputSchema: original, omitOutputSchema: false, failSecondPage: false };
      const f = await fixture(options);
      const client = await f.cachedClient();
      const inventory = await client.listTools();
      expect(inventory.tools.map(({ name }) => name)).toEqual(['mutate', 'other']);
      options.outputSchema = { ...original, properties: { count: { type: 'string' } } };
      options.omitOutputSchema = change === 'removed';
      options.failSecondPage = true;
      await expect(client.listTools(undefined, { cacheMode: 'refresh' })).rejects.toThrow();
      expect(f.lists()).toBe(4);
      expect(await client.listTools()).toEqual(inventory);
      expect(f.lists()).toBe(4);
      expect(await client.callTool({ name: 'mutate', arguments: {} })).toEqual({
        content: [{ type: 'text', text: 'secret-result' }],
        structuredContent: { count: 'secret-value' },
      });
      expect(f.calls()).toBe(1);
      expect(f.warnings).toHaveLength(1);
      expect(f.warnings[0]).toMatchObject({ method: 'tools/call', path: 'structuredContent' });
    },
  );

  it('keeps overlapping walks and bypass results tied to their own descriptors', async () => {
    let entered!: () => void;
    let release!: () => void;
    const secondPage = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = { type: 'object', properties: { count: { type: 'number' } } };
    const replacement = { type: 'object', properties: { count: { type: 'string' } } };
    const options = {
      paginated: true,
      outputSchema: original,
      onSecondPage: async () => {
        entered();
        await gate;
      },
    };
    const f = await fixture(options);
    const client = await f.cachedClient();
    const olderWalk = client.listTools();
    await secondPage;
    options.onSecondPage = async () => {};
    options.outputSchema = replacement;
    try {
      expect((await client.listTools(undefined, { cacheMode: 'refresh' })).tools[0].outputSchema).toEqual(replacement);
    } finally {
      release();
    }
    expect((await olderWalk).tools[0].outputSchema).toEqual(original);
    expect((await client.listTools()).tools[0].outputSchema).toEqual(original);
    expect((await client.listTools(undefined, { cacheMode: 'bypass' })).tools[0].outputSchema).toEqual(replacement);
    expect((await client.listTools()).tools[0].outputSchema).toEqual(original);
    await client.callTool({ name: 'mutate', arguments: {} });
    expect(f.calls()).toBe(1);
    expect(f.warnings).toHaveLength(1);
    expect(f.lists()).toBe(6);
  });

  it('strips C0, DEL and C1 controls from bounded warning identifiers', async () => {
    const f = await fixture();
    const client = await f.cachedClient();
    // Force a mismatch with a caller-provided schema; identifiers remain advisory.
    await client.callTool(
      { name: `mutate\u0001\u007f\u0080\u009f${'x'.repeat(300)}`, arguments: {} },
      {
        toolDefinition: {
          name: 'mutate',
          inputSchema: { type: 'object' },
          outputSchema: {
            type: 'object',
            properties: { count: { type: 'number' } },
          },
        },
      },
    );
    expect(f.warnings).toHaveLength(1);
    expect(f.warnings[0].toolName).toBe(`mutate${'x'.repeat(246)}`);
    expect(f.calls()).toBe(1);
  });

  it('returns mutating bad output exactly once, without leaking values in diagnostics', async () => {
    const f = await fixture();
    const client = (await f.container()).clientManager.getClient('legacy')!;
    await client.listTools();
    const result = await client.callTool('mutate', {});
    expect(result).toEqual({
      content: [{ type: 'text', text: 'secret-result' }],
      structuredContent: { count: 'secret-value' },
    });
    expect(f.calls()).toBe(1);
    expect(f.warnings).toHaveLength(1);
    expect(f.warnings[0]).toMatchObject({ method: 'tools/call', path: 'structuredContent' });
    expect(JSON.stringify(f.warnings)).not.toContain('secret');
  });

  it('validates valid output without warning', async () => {
    const f = await fixture({ result: { content: [], structuredContent: { count: 1 } } });
    const client = (await f.container()).clientManager.getClient('legacy')!;
    await client.listTools();
    expect(await client.callTool('mutate', {})).toEqual({ content: [], structuredContent: { count: 1 } });
    expect(f.warnings).toEqual([]);
  });

  it('contains observer exceptions and warns on missing structured output', async () => {
    const f = await fixture({ result: { content: [{ type: 'text', text: 'done' }] } });
    let warnings = 0;
    const client = (
      await f.container(true, () => {
        warnings++;
        throw new Error('observer failed');
      })
    ).clientManager.getClient('legacy')!;
    await client.listTools();
    expect(await client.callTool('mutate', {})).toEqual({ content: [{ type: 'text', text: 'done' }] });
    expect(warnings).toBe(1);
    expect(f.calls()).toBe(1);
  });

  it.each([{ inputSchema: { allOf: [] } }, { description: 42 }])(
    'keeps invalid non-output descriptors blocking: %j',
    async (overrides) => {
      const f = await fixture(overrides);
      const client = (await f.container()).clientManager.getClient('legacy')!;
      await expect(client.listTools()).rejects.toThrow();
      expect(f.calls()).toBe(0);
      expect(f.warnings).toEqual([]);
    },
  );

  it('keeps non-output result validation blocking after exactly one mutation', async () => {
    const f = await fixture({ result: { content: [{ type: 'text', text: 42 }], structuredContent: { count: 1 } } });
    const client = (await f.container()).clientManager.getClient('legacy')!;
    await expect(client.callTool('mutate', {})).rejects.toThrow();
    expect(f.calls()).toBe(1);
    expect(f.warnings).toEqual([]);
  });

  it('restores output descriptors across SDK-aggregated pages', async () => {
    const outputSchema = { allOf: [{ type: 'object' }] };
    const f = await fixture({ paginated: true, outputSchema });
    const client = (await f.container()).clientManager.getClient('legacy')!;
    const tools = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(['mutate', 'other']);
    expect(tools[0]).toHaveProperty('outputSchema', outputSchema);
    expect(f.lists()).toBe(2);
    await client.callTool('mutate', {});
    expect(f.calls()).toBe(1);
    expect(f.warnings).toHaveLength(1);
  });

  it('drops removed output metadata and validates replacement schemas', async () => {
    const options = {
      omitOutputSchema: false,
      outputSchema: { type: 'object', properties: { count: { type: 'number' } } },
    };
    const f = await fixture(options);
    const client = (await f.container()).clientManager.getClient('legacy')!;
    await client.listTools();
    options.omitOutputSchema = true;
    expect((await client.listTools())[0]).not.toHaveProperty('outputSchema');
    await client.callTool('mutate', {});
    expect(f.warnings).toEqual([]);
    options.omitOutputSchema = false;
    options.outputSchema = { type: 'object', properties: { count: { type: 'string' } } };
    await client.listTools();
    await client.callTool('mutate', {});
    expect(f.warnings).toEqual([]);
  });

  it('isolates concurrent calls to the same mutating tool', async () => {
    const f = await fixture();
    const client = (await f.container()).clientManager.getClient('legacy')!;
    await client.listTools();
    const results = await Promise.all([client.callTool('mutate', {}), client.callTool('mutate', {})]);
    expect(results).toEqual(
      Array.from({ length: 2 }, () => ({
        content: [{ type: 'text', text: 'secret-result' }],
        structuredContent: { count: 'secret-value' },
      })),
    );
    expect(f.calls()).toBe(2);
    expect(f.warnings).toHaveLength(2);
  });

  it('leaves default strict listing unchanged', async () => {
    const f = await fixture({ outputSchema: { allOf: [{ type: 'object' }] } });
    const client = (await f.container(false)).clientManager.getClient('legacy')!;
    await expect(client.listTools()).rejects.toThrow();
    expect(f.warnings).toEqual([]);
  });

  it('leaves default strict output validation unchanged without replay', async () => {
    const f = await fixture();
    const client = (await f.container(false)).clientManager.getClient('legacy')!;
    await client.listTools();
    await expect(client.callTool('mutate', {})).rejects.toThrow();
    expect(f.calls()).toBe(1);
    expect(f.warnings).toEqual([]);
  });
});
