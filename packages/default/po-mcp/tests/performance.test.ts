import fs from 'node:fs';
import os from 'node:os';

import { McpClientManagerService, createProxyContainer, MemoryTokenStore } from '@agimon-ai/po-mcp-proxy';
import { createNodeProxyHost } from '@agimon-ai/po-mcp-proxy/cli';
import pkg from '@agimon-ai/po-mcp-proxy/package.json' with { type: 'json' };
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import * as runtime from '../src/services/mcpRuntime';
import { McpSession } from '../src/services/mcpSession';
import { configFiles, hostFs, path } from './hostPath';

it('measures isolated MCP lifecycle and discovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-bench-'));
  const cache = path.join(root, 'definitions.json');
  const configFilePath = path.join(root, '.mcp.json');
  const config = { repoRoot: root, stagingDirectory: path.join(root, 'stage') };
  const timings = new Map<string, number[]>();
  async function measure(name: string, work: () => Promise<unknown>) {
    const before = performance.now();
    await work();
    const values = timings.get(name) ?? [];
    values.push(performance.now() - before);
    timings.set(name, values);
  }
  let peak = 0,
    pending = 0,
    duplicates = 0,
    calls = 0;
  const dialed = new Set<string>();
  const manager = McpClientManagerService.prototype;
  const client = {
    callTool: async () => {
      calls++;
      return { content: [] };
    },
    listTools: async () => [{ name: 'ping', inputSchema: { type: 'object' } }],
  };
  try {
    vi.spyOn(runtime, 'cachePathForHome').mockReturnValue(() => cache);
    const reads = vi.spyOn(configFiles, 'readFile');
    vi.spyOn(manager, 'connectToServer').mockImplementation(async (name) => {
      if (dialed.has(name)) duplicates++;
      dialed.add(name);
      peak = Math.max(peak, ++pending);
      try {
        if (name !== 'fake') await Effect.runPromise(Effect.sleep(name === 's0' ? 20 : 1));
        return client as never;
      } finally {
        pending--;
      }
    });
    vi.spyOn(manager, 'ensureConnected').mockImplementation(async () => client as never);
    const dispose = vi.spyOn(manager, 'dispose');
    fs.writeFileSync(
      cache,
      JSON.stringify({
        oneMcpVersion: pkg.version,
        servers: { fake: { serverName: 'fake', tools: await client.listTools() } },
      }),
    );
    const fake = { command: 'po-nonexistent-test-command' };
    fs.writeFileSync(configFilePath, JSON.stringify({ mcpServers: { fake } }));
    for (let i = 0; i < 100; i++) {
      dialed.clear();
      const active = new McpSession({
        fs: hostFs,
        path,
        proxyHost: createNodeProxyHost(),
        homeDirectory: root,
        tokenStore: new MemoryTokenStore(),
      });
      await measure('empty', async () => {
        await active.install({ ...config, sources: [] });
        await active.start();
      });
      expect(dialed.size).toBe(0);
      await measure('cached', async () => {
        await active.install(config);
        await active.start();
      });
      const tools = active.activeToolDefinitions();
      expect(tools).toHaveLength(1);
      const invoke = active.bindToolInvocation(tools[0]!);
      await measure('dispatch', () => Promise.all(Array.from({ length: 8 }, () => invoke({}))));
      await measure('reload', () => active.install({ ...config, sources: [] }));
      expect(active.activeToolDefinitions()).toHaveLength(0);
      await measure('dispose', () => active.dispose());
    }
    expect(calls).toBe(800);
    const lifecycleDisposals = dispose.mock.calls.length;
    fs.writeFileSync(
      configFilePath,
      JSON.stringify({ mcpServers: Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['s' + i, fake])) }),
    );
    for (let i = 0; i < 25; i++) {
      dialed.clear();
      await measure('discovery', async () => {
        const options = {
          host: createNodeProxyHost(),
          configFilePath,
          startupMode: 'background' as const,
          noCache: true,
          backgroundConcurrency: 16,
          tokenStore: new MemoryTokenStore(),
        };
        const proxy = await createProxyContainer(options);
        await proxy.connectionsSettled;
        await proxy.dispose();
      });
      expect(dialed.size).toBe(100);
    }
    const summary = Object.fromEntries(
      [...timings].map(([k, v]) => {
        v.sort((a, b) => a - b);
        return [k, [0.5, 0.95].map((q) => v[Math.ceil(v.length * q) - 1]?.toFixed(3))];
      }),
    );
    process.stdout.write(
      `${JSON.stringify({
        summary,
        peak,
        duplicates,
        pending,
        lifecycleDisposals,
        reads: reads.mock.calls.filter(([p]) => p === cache).length,
      })}\n`,
    );
    expect({ pending, duplicates, lifecycleDisposals }).toEqual({ pending: 0, duplicates: 0, lifecycleDisposals: 100 });
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);
