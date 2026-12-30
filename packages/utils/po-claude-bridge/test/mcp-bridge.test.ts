import type { Context, Tool } from '@earendil-works/pi-ai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, test } from 'vitest';

import type { McpResult } from '../extract-tool-results.js';
import { waitForTool, buildMcpServers, contextForToolResults, resolveMcpTools } from '../mcp-bridge.js';
import { QueryContext } from '../query-state.js';

const tool = (name: string): Tool =>
  ({
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {} },
  }) as unknown as Tool;

const contextWith = (...tools: Tool[]) => ({ tools }) as unknown as Context;

describe('resolveMcpTools', () => {
  test('builds two-way name maps with the custom-tools prefix', () => {
    const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(
      contextWith(tool('grep'), tool('MyTool')),
    );
    expect(mcpTools.map((t) => t.name)).toEqual(['grep', 'MyTool']);
    expect(customToolNameToSdk.get('grep')).toBe('mcp__custom-tools__grep');
    expect(customToolNameToSdk.get('MyTool')).toBe('mcp__custom-tools__MyTool');
    expect(customToolNameToSdk.get('mytool')).toBe('mcp__custom-tools__MyTool');
    expect(customToolNameToPi.get('mcp__custom-tools__grep')).toBe('grep');
    expect(customToolNameToPi.get('mcp__custom-tools__mytool')).toBe('MyTool');
  });

  test('strips one mcp__ layer from already-prefixed external MCP tools', () => {
    const { customToolNameToSdk, customToolNameToPi } = resolveMcpTools(contextWith(tool('mcp__linear_search')));
    expect(customToolNameToSdk.get('mcp__linear_search')).toBe('mcp__custom-tools__linear_search');
    expect(customToolNameToPi.get('mcp__custom-tools__linear_search')).toBe('mcp__linear_search');
  });

  test('excludes the AskClaude tool and handles missing tools', () => {
    const { mcpTools } = resolveMcpTools(contextWith(tool('read'), tool('AskClaude')), 'AskClaude');
    expect(mcpTools.map((t) => t.name)).toEqual(['read']);
    expect(resolveMcpTools({} as Context).mcpTools).toEqual([]);
  });
});

describe('contextForToolResults', () => {
  const owner = { modelId: 'model', sessionId: 'session', messages: [] as Context['messages'] };
  const liveContext = () => {
    const c = new QueryContext();
    c.modelId = owner.modelId;
    c.sessionId = owner.sessionId;
    c.activeQuery = {};
    return c;
  };

  test('finds the context owning the tool call id', () => {
    const a = liveContext();
    const b = liveContext();
    b.turnToolCallIds = ['tc9'];
    expect(contextForToolResults([result('tc9')], [a, b], owner)).toBe(b);
  });

  test('matches pending calls and queued results too', () => {
    const c = liveContext();
    c.pendingToolCalls.set('waiting', { toolName: 'x', resolve: () => {} });
    expect(contextForToolResults([result('waiting')], [c], owner)).toBe(c);

    const d = liveContext();
    d.pendingResults.set('queued', result('queued'));
    expect(contextForToolResults([result('queued')], [d], owner)).toBe(d);
  });

  test('returns undefined when nothing matches', () => {
    expect(contextForToolResults([result('nope')], [liveContext()], owner)).toBeUndefined();
    expect(contextForToolResults([{ content: [{ type: 'text', text: '' }] }], [liveContext()], owner)).toBeUndefined();
  });
});

describe('tool result owner filtering', () => {
  const result: McpResult = { toolCallId: 'same', content: [] };
  const message = { role: 'assistant', content: [] } as unknown as NonNullable<QueryContext['turnOutput']>;
  const live = () => {
    const c = new QueryContext();
    c.activeQuery = {};
    c.modelId = 'model';
    c.sessionId = 'session';
    c.turnToolCallIds = ['same'];
    c.turnOutput = message;
    return c;
  };
  const owner = { modelId: 'model', sessionId: 'session', messages: [] as Context['messages'] };

  test.each(['session', 'model', 'ended', 'released'])(
    'ignores a colliding %s candidate and finds the live owner',
    (kind) => {
      const foreign = live();
      const current = live();
      if (kind === 'session') foreign.sessionId = 'other';
      if (kind === 'model') foreign.modelId = 'other';
      if (kind === 'ended') foreign.activeQuery = null;
      if (kind === 'released') foreign.released = true;
      expect(contextForToolResults([result], [foreign, current], owner)).toBe(current);
      expect(contextForToolResults([result], [foreign], owner)).toBeUndefined();
    },
  );

  test('sessionless early results require the original assistant message', () => {
    const c = live();
    c.sessionId = undefined;
    const sessionless = { ...owner, sessionId: undefined, messages: [message] };
    // No MCP handler is registered yet, so matching relies on turnToolCallIds.
    expect(contextForToolResults([result], [c], sessionless)).toBe(c);
    expect(contextForToolResults([result], [c], { ...sessionless, messages: [{ ...message }] })).toBeUndefined();
    expect(contextForToolResults([result], [c], owner)).toBeUndefined();
  });
});

describe('buildMcpServers', () => {
  test('returns undefined for no tools and a custom-tools server otherwise', () => {
    expect(buildMcpServers([], new QueryContext())).toBeUndefined();
    const servers = buildMcpServers([tool('grep')], new QueryContext());
    expect(servers).toHaveProperty('custom-tools');
  });

  test('advertises exact nested task schemas with mapped wire names and descriptions', async () => {
    const parameters = {
      type: 'object' as const,
      description: 'Delegate structured tasks',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          description: 'Tasks to delegate',
          items: {
            type: 'object',
            properties: {
              agent: { type: 'string', enum: ['scout', 'builder'], description: 'Agent role' },
              task: { type: 'string', minLength: 1 },
              context: {
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    properties: { files: { type: 'array', items: { type: 'string' } } },
                    required: ['files'],
                    additionalProperties: false,
                  },
                ],
              },
              priority: { type: 'integer', minimum: 0, maximum: 3, default: 1 },
            },
            required: ['agent', 'task'],
            additionalProperties: false,
          },
        },
        mode: { anyOf: [{ const: 'parallel' }, { const: 'serial' }], default: 'parallel' },
      },
      required: ['tasks'],
      additionalProperties: false,
    };
    const task = { ...tool('task'), parameters } as unknown as Tool;
    const external = { ...tool('mcp__linear_search'), parameters } as unknown as Tool;
    const unionParameters = {
      oneOf: [
        {
          type: 'object',
          properties: { action: { const: 'members' } },
          required: ['action'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { action: { const: 'send' }, to: { type: 'string' } },
          required: ['action', 'to'],
          additionalProperties: false,
        },
      ],
    };
    const intercom = { ...tool('intercom'), parameters: unionParameters } as unknown as Tool;
    const server = buildMcpServers([task, external, intercom], new QueryContext())!['custom-tools'].instance;
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools).toEqual([
        { name: 'task', description: task.description, inputSchema: parameters },
        { name: 'linear_search', description: external.description, inputSchema: parameters },
        { name: 'intercom', description: intercom.description, inputSchema: { type: 'object', ...unionParameters } },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test('keeps the advertised schema but returns Pi validation errors without skipping call ids', async () => {
    const queryCtx = new QueryContext();
    queryCtx.turnToolCallIds = ['bad', 'good'];
    queryCtx.pendingResults.set('bad', {
      content: [{ type: 'text', text: 'Pi validation: path is required' }],
      isError: true,
    });
    queryCtx.pendingResults.set('good', {
      content: [{ type: 'text', text: 'file contents' }],
    });
    const read = {
      ...tool('read'),
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    } as unknown as Tool;
    const server = buildMcpServers([read], queryCtx)!['custom-tools'].instance;
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const listed = await client.listTools();
      expect(listed.tools[0].inputSchema.required).toContain('path');
      expect(await client.callTool({ name: 'read', arguments: {} })).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'Pi validation: path is required' }],
      });
      expect(await client.callTool({ name: 'read', arguments: { path: 'file' } })).toMatchObject({
        content: [{ type: 'text', text: 'file contents' }],
      });
      expect(queryCtx.pendingResults.size).toBe(0);
      expect(queryCtx.nextHandlerIdx).toBe(2);
      await expect(client.callTool({ name: 'unknown', arguments: {} })).rejects.toThrow('Unknown tool: unknown');
      expect(queryCtx.nextHandlerIdx).toBe(2);
      await expect(client.callTool({ name: 'read', arguments: { path: 'file' } })).rejects.toThrow(
        'no matching Pi tool call',
      );
      expect(queryCtx.pendingToolCalls.size).toBe(0);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

test('MCP claims once, rejects mismatches and retires cancelled waiters', async () => {
  const c = new QueryContext();
  c.turnToolCallIds = ['pre', 'wrong', 'mid', 'done'];
  c.toolNames.set('wrong', 'write');
  expect(await waitForTool(c, 'read', AbortSignal.abort())).toMatchObject({ isError: true });
  expect(await waitForTool(c, 'read')).toMatchObject({ isError: true });
  const controller = new AbortController();
  const waiting = waitForTool(c, 'read', controller.signal);
  const late = c.pendingToolCalls.get('mid')!;
  controller.abort();
  late.resolve(result('mid'));
  expect(await waiting).toMatchObject({ isError: true });
  expect(c.settledCalls.has('mid')).toBe(true);
  const success = waitForTool(c, 'read');
  c.pendingToolCalls.get('done')!.resolve(result('done'));
  expect(await success).toEqual(result('done'));
  c.released = true;
  expect(await waitForTool(c, 'read')).toMatchObject({ isError: true });
  expect(c.pendingToolCalls.size).toBe(0);
});

const result = (toolCallId: string): McpResult => ({
  content: [{ type: 'text', text: 'r' }],
  toolCallId,
});
