import fs from 'node:fs';
import os from 'node:os';

import { McpClientManagerService, MemoryTokenStore } from '@agimon-ai/po-mcp-proxy';
import pkg from '@agimon-ai/po-mcp-proxy/package.json' with { type: 'json' };
import { expect, it, vi } from 'vitest';

import * as runtime from '../src/services/mcpRuntime';
import { McpSession } from '../src/services/mcpSession';
import { createMcpSessionToolsService } from '../src/services/mcpSessionTools';
import { hostFs, path, proxyHost } from './hostPath';

it.each([1, 10, 50])(
  'measures catalog and resource bursts of %i',
  async (concurrency) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-catalog-'));
    const cache = path.join(root, 'definitions.json');
    const tools = Array.from({ length: 64 }, (_, i) => ({
      name: 'ping' + i,
      description: 'Test latency',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    }));
    let calls = 0,
      lists = 0;
    const client = {
      listTools: async () => tools,
      listResources: async () => {
        lists++;
        return [];
      },
      callTool: async () => {
        calls++;
        return { content: [] };
      },
    };
    const manager = McpClientManagerService.prototype;
    const session = new McpSession({
      fs: hostFs,
      proxyHost,
      path,
      homeDirectory: root,
      environment: { OTEL_SDK_DISABLED: 'true' },
      tokenStore: new MemoryTokenStore(),
    });
    try {
      vi.spyOn(runtime, 'cachePathForHome').mockReturnValue(() => cache);
      vi.spyOn(manager, 'connectToServer').mockImplementation(async () => client as never);
      vi.spyOn(manager, 'ensureConnected').mockImplementation(async () => client as never);
      fs.writeFileSync(
        cache,
        JSON.stringify({ oneMcpVersion: pkg.version, servers: { fake: { serverName: 'fake', tools } } }),
      );
      fs.writeFileSync(
        path.join(root, '.mcp.json'),
        JSON.stringify({ mcpServers: { fake: { command: 'po-nonexistent-test-command' } } }),
      );
      const heap = process.memoryUsage().heapUsed;
      const start = performance.now();
      await session.install({ repoRoot: root, stagingDirectory: path.join(root, 'stage') });
      await session.start();
      const service = createMcpSessionToolsService(session, 'benchmark');
      const projected = service.project();
      const cold = performance.now() - start;
      expect(projected).toHaveLength(tools.length);
      const burst = (work: () => Promise<unknown>) => Promise.all(Array.from({ length: concurrency }, work));
      await burst(() => session.listResources('fake'));
      const samples: number[] = [];
      for (let i = 0; i < 20; i++)
        await burst(async () => {
          const before = performance.now();
          await service.invoke(projected[0]!.name, {});
          samples.push(performance.now() - before);
        });
      samples.sort((a, b) => a - b);
      const percentile = (q: number) => samples[Math.ceil(samples.length * q) - 1];
      const heapDelta = process.memoryUsage().heapUsed - heap;
      const stop = performance.now();
      service.dispose();
      await session.dispose();
      process.stdout.write(
        `${JSON.stringify({
          concurrency,
          cold,
          p50: percentile(0.5),
          p95: percentile(0.95),
          heapDelta,
          lists,
          calls,
          cleanup: performance.now() - stop,
        })}\n`,
      );
      expect({ lists, calls }).toEqual({ lists: 1, calls: 20 * concurrency });
    } finally {
      await session.dispose();
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
