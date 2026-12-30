import { afterEach, expect, it, vi } from 'vitest';

import { MemoryTokenStore } from '../../src/auth';
import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { McpClientManagerService } from '../../src/services/McpClientManagerService';
import { McpHttpPool } from '../../src/services/McpHttpPool';

const pools: McpHttpPool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(stateful = false) {
  const pool = new McpHttpPool(100, createNodeProxyHost());
  pools.push(pool);
  const requests: string[] = [];
  const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method } = (await request.json()) as { id?: number; method: string };
    requests.push(method);
    if (id === undefined) return new Response(null, { status: 202 });
    const result =
      method === 'initialize'
        ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } }
        : method === 'tools/call'
          ? { content: [{ type: 'text', text: 'done' }] }
          : { tools: [] };
    return Response.json({ jsonrpc: '2.0', id, result }, stateful ? { headers: { 'mcp-session-id': 'private' } } : {});
  });
  vi.stubGlobal('fetch', fetcher);
  const manager = (identity = async () => 'same') => {
    const service = new McpClientManagerService(
      console,
      undefined,
      undefined,
      {
        tokenStore: new MemoryTokenStore(),
        sharedHttp: { pool, identity },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      createNodeProxyHost(),
    );
    service.registerServerConfigs({
      demo: { name: 'demo', transport: 'http', config: { url: 'https://example.test/mcp', oauth: false } },
    });
    return service;
  };
  return { manager, requests, fetcher, pool };
}

it('starts on demand, shares concurrent dials, survives owner disposal and reopens after idle expiry', async () => {
  vi.useFakeTimers();
  const { manager, requests } = fixture();
  const first = manager();
  const second = manager();
  expect(requests).toEqual([]);
  const [, live] = await Promise.all([first.ensureConnected('demo'), second.ensureConnected('demo')]);
  await first.dispose();
  await vi.advanceTimersByTimeAsync(80);
  await live.listTools();
  await vi.advanceTimersByTimeAsync(80);
  await live.listTools();
  expect(requests.filter((x) => x === 'initialize')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(101);
  await expect(live.callTool('ping', {})).resolves.toMatchObject({ content: [{ text: 'done' }] });
  expect(requests.filter((x) => x === 'tools/call')).toHaveLength(1);
  expect(requests.filter((x) => x === 'initialize')).toHaveLength(2);
  await second.dispose();
});

it('isolates overrides and fences stale leases before sending', async () => {
  const { manager, requests } = fixture();
  let key = 'work';
  const a = manager(async () => key);
  const b = manager();
  const connection = await a.ensureConnected('demo');
  await b.ensureConnected('demo');
  expect(requests.filter((x) => x === 'initialize')).toHaveLength(2);
  key = 'changed';
  const count = requests.length;
  await expect(connection.listTools()).rejects.toThrow();
  expect(requests).toHaveLength(count);
  await Promise.all([a.dispose(), b.dispose()]);
});

it('does not reuse a stateful HTTP session', async () => {
  const { manager, requests } = fixture(true);
  const a = manager();
  const b = manager();
  await a.ensureConnected('demo');
  const count = requests.filter((method) => method === 'initialize').length;
  await b.ensureConnected('demo');
  expect(requests.filter((method) => method === 'initialize').length).toBeGreaterThan(count);
  await Promise.all([a.dispose(), b.dispose()]);
});

it('does not expire an active request or cache a failed initialization', async () => {
  vi.useFakeTimers();
  const { manager, fetcher, requests } = fixture();
  const a = manager();
  const connection = await a.ensureConnected('demo');
  const original = fetcher.getMockImplementation()!;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  fetcher.mockImplementationOnce(async (...args) => {
    await delayed;
    return original(...args);
  });
  const pending = connection.listTools();
  await vi.advanceTimersByTimeAsync(250);
  release();
  await pending;
  await connection.listTools();
  expect(requests.filter((method) => method === 'initialize')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(101);
  fetcher.mockImplementation(async () => {
    throw new Error('unavailable');
  });
  await expect(connection.listTools()).rejects.toThrow();
  fetcher.mockImplementation(original);
  await connection.listTools();
  expect(requests.filter((method) => method === 'initialize')).toHaveLength(2);
  await a.dispose();
});
