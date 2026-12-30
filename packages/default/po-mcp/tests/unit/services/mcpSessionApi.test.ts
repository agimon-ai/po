import { describe, expect, it, vi } from 'vitest';

import { McpSecretSupplyError } from '../../../src/dataTypes/mcpSecretsErrors';
import type { CatalogTool } from '../../../src/services/mcpCatalog';
import { createMcpSessionApi } from '../../../src/services/mcpSessionApi';

const tool: CatalogTool = {
  piName: 'boomlink_mcp_send_link',
  toolName: 'send_link',
  serverName: 'boomlink-mcp',
  description: 'Send a link.',
  inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
};

function handler() {
  const api = createMcpSessionApi({ activeToolDefinitions: () => [tool] }, async () => (text) => text.length);
  return api.start({ scope: 'session', onNotice: () => undefined });
}

describe('MCP session API', () => {
  it('bounds the readiness wait and cancels checks when the tab closes', async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn(() => undefined);
      const api = createMcpSessionApi({ activeToolDefinitions: () => [] }, async () => () => 0, list).start({
        scope: 'session',
        onNotice: () => undefined,
      });
      const controller = new AbortController();
      const closed = api.fetch(new Request('http://session/servers', { signal: controller.signal }));
      controller.abort();
      expect((await closed).status).toBe(503);
      expect(vi.getTimerCount()).toBe(0);
      const waiting = api.fetch(new Request('http://session/servers'));
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await waiting).status).toBe(503);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('lists unconnected session servers without exposing secrets or inspecting tool context', async () => {
    const servers = [{ name: 'docs', state: 'not-connected' as const, headers: { Authorization: 'private' } }];
    const api = createMcpSessionApi(
      {
        activeToolDefinitions: () => {
          throw new Error('unexpected discovery');
        },
      },
      async () => () => 0,
      () => ({ servers }),
    ).start({ scope: 'session', onNotice: () => undefined });
    const read = () => api.fetch(new Request('http://session/servers'));
    const response = await read();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ servers: [{ name: 'docs', state: 'not-connected' }] });
    servers.length = 0;
    expect(await (await read()).json()).toEqual({ servers: [] });
  });
  it('returns selected profile and permitted names without leaking connection or tool details', async () => {
    const tool = { name: 'lookup', piName: 'docs_lookup', inputSchema: { private: true } };
    const server = { name: 'docs', state: 'connected' as const, tools: [tool], authorizationUrl: 'private' };
    const api = createMcpSessionApi(
      { activeToolDefinitions: () => [] },
      async () => () => 0,
      () => ({ environmentId: 'prod', environmentLabel: 'Production', servers: [server] }),
    ).start({ scope: 'session', onNotice: () => undefined });
    const response = await api.fetch(new Request('http://session/servers'));
    expect(await response.json()).toEqual({
      environmentId: 'prod',
      environmentLabel: 'Production',
      servers: [{ name: 'docs', state: 'connected', tools: [{ name: 'lookup', piName: 'docs_lookup' }] }],
    });
  });

  it('requires an exact removal review and does not retry a conflict', async () => {
    const seen: string[] = [];
    const api = createMcpSessionApi(
      {
        activeToolDefinitions: () => [],
        unauthorize: async (server, token) => {
          seen.push(server);
          if (token !== 'a'.repeat(64)) throw new Error('conflict');
        },
      },
      async () => () => 0,
    ).start({ scope: 'session', onNotice: () => undefined });
    const send = (confirmation?: string) =>
      api.fetch(
        new Request('http://session/sign-in/remove', {
          method: 'POST',
          body: JSON.stringify({ server: 'example', confirmation }),
        }),
      );
    expect((await send()).status).toBe(400);
    expect((await send('b'.repeat(64))).status).toBe(409);
    expect(await (await send('a'.repeat(64))).json()).toEqual({ removed: true });
    expect(seen).toEqual(['example', 'example']);
  });
  it('previews only the current session target and refuses a target override', async () => {
    const api = createMcpSessionApi(
      { activeToolDefinitions: () => [], previewSignIn: async () => ({ environmentId: 'dev' }) },
      async () => () => 0,
    ).start({ scope: 'session', onNotice: () => undefined });
    const response = await api.fetch(new Request('http://session/sign-in?server=example'));
    expect(await response.json()).toEqual({ environmentId: 'dev' });
    expect((await api.fetch(new Request('http://session/sign-in?server=example&environmentId=prod'))).status).toBe(400);
  });
  it('answers a reachable tool with its description, schema, and token cost', async () => {
    const response = await handler().fetch(new Request('http://session/tool?server=boomlink-mcp&tool=send_link'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      server: 'boomlink-mcp',
      tool: 'send_link',
      piName: 'boomlink_mcp_send_link',
      description: 'Send a link.',
      inputSchema: tool.inputSchema,
    });
    expect(body.tokens).toBe(
      JSON.stringify({ name: tool.piName, description: tool.description, parameters: tool.inputSchema }).length,
    );
  });

  it('refuses unavailable tools and a request that names none', async () => {
    const api = handler();
    expect((await api.fetch(new Request('http://session/tool?server=boomlink-mcp&tool=other'))).status).toBe(404);
    expect((await api.fetch(new Request('http://session/tool?server=boomlink-mcp'))).status).toBe(400);
    expect((await api.fetch(new Request('http://session/elsewhere'))).status).toBe(404);
  });
  it('keeps configured accounts and warnings separate when downstream names match', async () => {
    const personal = { ...tool, serverName: 'personal', toolName: 'search', piName: 'personal_search' };
    const work = { ...tool, serverName: 'work', toolName: 'search', piName: 'work_search' };
    const warning = { source: 'work/search (tools/call)', path: '/value', message: 'Expected string' };
    const api = createMcpSessionApi(
      {
        activeToolDefinitions: () => [personal, work],
        getToolWarnings: () => ({ work_search: [warning] }),
      },
      async () => (text) => text.length,
    ).start({ scope: 'session', onNotice: () => undefined });
    const personalDetail = await (
      await api.fetch(new Request('http://session/tool?server=personal&tool=search'))
    ).json();
    const workDetail = await (await api.fetch(new Request('http://session/tool?server=work&tool=search'))).json();
    expect(personalDetail).toMatchObject({ server: 'personal', tool: 'search', piName: 'personal_search' });
    expect(personalDetail).not.toHaveProperty('warnings');
    expect(workDetail).toMatchObject({ server: 'work', tool: 'search', piName: 'work_search', warnings: [warning] });
    expect((await api.fetch(new Request('http://session/tool?server=work&tool=work_search'))).status).toBe(404);
  });
  it('reports sanitized diagnostics for unexpected secret, removal, and preview failures', async () => {
    const canary = 'secret-canary-value';
    const onNotice = vi.fn();
    const supplySecret = vi
      .fn<(server: string, name: string, value: string) => Promise<void>>()
      .mockRejectedValueOnce(new McpSecretSupplyError({ status: 404, message: 'Not missing.' }))
      .mockRejectedValueOnce(new Error(`vault exploded: ${canary}`));
    const unauthorize = vi.fn(async () => {
      throw new Error(`revoke failed: ${canary}`);
    });
    const previewSignIn = vi.fn(async () => {
      throw new Error(`preview failed: ${canary}`);
    });
    const api = createMcpSessionApi(
      { activeToolDefinitions: () => [], supplySecret, unauthorize, previewSignIn },
      async () => () => 0,
    ).start({ scope: 'session', onNotice });

    const supply = () =>
      api.fetch(
        new Request('http://session/secrets', {
          method: 'POST',
          body: JSON.stringify({ server: 'example', name: 'TOKEN', value: canary }),
        }),
      );

    const expectedFailure = await supply();
    expect(expectedFailure.status).toBe(404);
    expect(await expectedFailure.json()).toEqual({ error: 'Not missing.' });
    expect(onNotice).not.toHaveBeenCalled();

    const secretFailure = await supply();
    expect(secretFailure.status).toBe(500);
    expect(await secretFailure.json()).toEqual({ error: 'Po could not save that secret.' });

    const removalFailure = await api.fetch(
      new Request('http://session/sign-in/remove', {
        method: 'POST',
        body: JSON.stringify({ server: 'example', confirmation: 'a'.repeat(64) }),
      }),
    );
    expect(removalFailure.status).toBe(409);
    expect(await removalFailure.json()).toEqual({
      error: 'Sign-in removal could not be confirmed. Check the current sign-in.',
    });

    const previewFailure = await api.fetch(new Request('http://session/sign-in?server=example'));
    expect(previewFailure.status).toBe(409);
    expect(await previewFailure.json()).toEqual({ error: 'MCP sign-in unavailable.' });

    expect(onNotice.mock.calls).toEqual([
      ['MCP secret save failed: unclassified error.'],
      ['MCP sign-in removal failed: unclassified error.'],
      ['MCP sign-in preview failed: unclassified error.'],
    ]);
    expect(JSON.stringify(onNotice.mock.calls)).not.toContain(canary);
  });
});
