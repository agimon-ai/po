import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registryEnvironment } from '../fixtures/registry';

const proxyCli = fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url));
const modernServer = fileURLToPath(new URL('../../../../tooling/po-logsink/dist/index.mjs', import.meta.url));
const legacyServer = fileURLToPath(new URL('../fixtures/legacyStdioServer.mjs', import.meta.url));
const legacyHttpFixture = fileURLToPath(new URL('../fixtures/legacyHttpServer.mjs', import.meta.url));
const v2DefaultServer = fileURLToPath(new URL('../fixtures/defaultLegacyStdioServer.mjs', import.meta.url));

let workspace: string;
let registryEnv: Record<string, string>;
let configPath: string;
const fixtureChildren: ChildProcess[] = [];
const fixtureHttpServers: HttpServer[] = [];
beforeEach(async () => {
  expect(existsSync(proxyCli), 'build the proxy before its dist compatibility tests').toBe(true);
  expect(existsSync(modernServer), 'build po-logsink before the proxy test').toBe(true);
  workspace = await mkdtemp(join(tmpdir(), 'mcp-proxy-dist-compat-'));
  configPath = join(workspace, 'mcp-config.json');
  const modernEntry = pathToFileURL(modernServer).href;
  const modernProgram = `const { createServer, StdioTransportHandler } = await import(${JSON.stringify(modernEntry)}); await new StdioTransportHandler(createServer()).start()`;
  registryEnv = await registryEnvironment(workspace);

  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        'modern-log-sink': {
          type: 'stdio',
          command: process.execPath,
          args: ['--input-type=module', '-e', modernProgram],
          timeout: 12_000,
        },
        'legacy-fixture': {
          type: 'stdio',
          command: process.execPath,
          args: [legacyServer],
          timeout: 12_000,
        },
        'v2-default-fixture': {
          type: 'stdio',
          command: process.execPath,
          args: [v2DefaultServer],
          timeout: 12_000,
        },
      },
    }),
    'utf8',
  );
});

afterEach(async () => {
  for (const child of fixtureChildren.splice(0)) child.kill();
  for (const server of fixtureHttpServers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

function proxyTransport(): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [proxyCli, 'mcp-serve', '--type', 'stdio', '--proxy-mode', 'flat', '--config', configPath],
    stderr: 'pipe',
    env: { ...process.env, ...registryEnv } as Record<string, string>,
  });
}
async function startLegacyHttp(mode: 'http' | 'sse'): Promise<string> {
  const child = spawn(process.execPath, [legacyHttpFixture, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  fixtureChildren.push(child);
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Legacy ${mode} fixture exited before readiness: ${code}`)));
    child.stdout?.once('data', (data: Buffer) => {
      const parsed = Number(data.toString().trim());
      if (Number.isInteger(parsed) && parsed > 0) resolve(parsed);
      else reject(new Error(`Legacy ${mode} fixture did not announce a port`));
    });
  });
  return `http://127.0.0.1:${port}/${mode === 'http' ? 'mcp' : 'sse'}`;
}

async function startModernHttp(): Promise<string> {
  const handler = toNodeHandler(
    createMcpHandler(
      () => {
        const server = new Server({ name: 'modern-http-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler('tools/list', async () => ({
          tools: [{ name: 'modern_http_ping', inputSchema: { type: 'object', properties: {} } }],
        }));
        server.setRequestHandler('tools/call', async () => ({
          content: [{ type: 'text', text: 'pong-from-modern-http' }],
        }));
        return server;
      },
      { legacy: 'reject' },
    ),
  );
  const httpServer = createHttpServer((request, response) => {
    void handler(request, response);
  });
  fixtureHttpServers.push(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('Modern HTTP fixture did not bind a port');
  return `http://127.0.0.1:${address.port}/mcp`;
}

describe('built proxy MCP compatibility', () => {
  it('serves modern stdio while routing simultaneously to modern, v2 default-legacy and SDK v1 stdio backends', async () => {
    const client = new Client(
      { name: 'mixed-generation-host', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' }, probe: { timeoutMs: 8_000, maxRetries: 0 } } },
    );
    const transport = proxyTransport();
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('modern');
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain('legacy_ping');
      expect(names).toContain('search_logs');
      expect(names).toContain('v2_default_ping');
      const result = await client.callTool({ name: 'legacy_ping', arguments: {} });
      expect(result.content).toEqual([{ type: 'text', text: 'pong-from-legacy' }]);
      const defaultResult = await client.callTool({ name: 'v2_default_ping', arguments: {} });
      expect(defaultResult.content).toEqual([{ type: 'text', text: 'pong-from-v2-default' }]);
    } finally {
      await client.close();
      await transport.close();
    }
  }, 30_000);

  it('confirms the SDK v2 default-serving fixture can speak legacy wire protocol', async () => {
    const client = new Client(
      { name: 'legacy-fixture-host', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    const transport = new StdioClientTransport({ command: process.execPath, args: [v2DefaultServer], stderr: 'pipe' });
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('legacy');
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('v2_default_ping');
    } finally {
      await client.close();
      await transport.close();
    }
  }, 15_000);
  it('rejects the legacy host protocol instead of serving the old initialize exchange', async () => {
    const client = new Client({ name: 'legacy-host', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
    const transport = proxyTransport();
    try {
      await expect(client.connect(transport)).rejects.toThrow();
    } finally {
      await client.close();
      await transport.close();
    }
  }, 30_000);
  it('routes to SDK v1 HTTP, legacy downstream SSE, and modern HTTP without exposing incoming SSE', async () => {
    const [legacyHttpUrl, legacySseUrl, modernHttpUrl] = await Promise.all([
      startLegacyHttp('http'),
      startLegacyHttp('sse'),
      startModernHttp(),
    ]);
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          'legacy-http': { type: 'http', url: legacyHttpUrl, timeout: 12_000 },
          'legacy-sse': { type: 'sse', url: legacySseUrl, timeout: 12_000 },
          'modern-http': { type: 'http', url: modernHttpUrl, timeout: 12_000 },
        },
      }),
      'utf8',
    );

    const client = new Client(
      { name: 'mixed-http-host', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' }, probe: { timeoutMs: 8_000, maxRetries: 0 } } },
    );
    const transport = proxyTransport();
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('modern');
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(['http_ping', 'sse_ping', 'modern_http_ping']));
      for (const [name, text] of [
        ['http_ping', 'pong-from-legacy-http'],
        ['sse_ping', 'pong-from-legacy-sse'],
        ['modern_http_ping', 'pong-from-modern-http'],
      ]) {
        const result = await client.callTool({ name, arguments: {} });
        expect(result.content).toEqual([{ type: 'text', text }]);
      }
    } finally {
      await client.close();
      await transport.close();
    }
  }, 45_000);
});
