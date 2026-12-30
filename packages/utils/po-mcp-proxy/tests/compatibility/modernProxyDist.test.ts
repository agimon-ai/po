import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk-v1/client/index.js';
import { StdioClientTransport as LegacyStdioClientTransport } from '@modelcontextprotocol/sdk-v1/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';

import { registryEnvironment } from '../fixtures/registry';

const proxyCli = fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url));
const modernBackend = new URL('../../../../tooling/po-logsink/dist/index.mjs', import.meta.url).href;
const legacyBackend = fileURLToPath(new URL('../fixtures/legacy-stdio.mjs', import.meta.url));
const temporaryDirectories: string[] = [];

async function createConfig(): Promise<{ configPath: string; environment: NodeJS.ProcessEnv }> {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-proxy-modern-'));
  temporaryDirectories.push(directory);
  const program = `const {createServer,StdioTransportHandler}=await import(${JSON.stringify(modernBackend)});await new StdioTransportHandler(createServer()).start()`;
  const configPath = join(directory, 'config.json');
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: {
        modern: {
          type: 'stdio',
          command: process.execPath,
          args: ['--input-type=module', '-e', program],
          timeout: 8_000,
        },
        legacy: { type: 'stdio', command: process.execPath, args: [legacyBackend], timeout: 8_000 },
      },
    }),
  );
  return {
    configPath,
    environment: {
      ...process.env,
      ...(await registryEnvironment(directory)),
    },
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('built proxy, mixed SDK generations', () => {
  it('exposes modern MCP and forwards calls to both a v1 and a modern backend', async () => {
    expect(existsSync(proxyCli), 'build @agimon-ai/po-mcp-proxy before this contract test').toBe(true);
    expect(existsSync(fileURLToPath(modernBackend)), 'build @agimon-ai/po-logsink before this contract test').toBe(
      true,
    );
    const { configPath, environment } = await createConfig();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [proxyCli, 'mcp-serve', '--type', 'stdio', '--proxy-mode', 'flat', '--config', configPath],
      env: environment as Record<string, string>,
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'modern-host-test', version: '1.0.0' },
      {
        versionNegotiation: { mode: { pin: '2026-07-28' } },
      },
    );
    try {
      await client.connect(transport);
      expect(client.getProtocolEra()).toBe('modern');
      const tools = (await client.listTools()).tools.map(({ name }) => name);
      expect(tools).toContain('legacy_echo');
      expect(tools).toContain('search_logs');
      const result = await client.callTool({ name: 'legacy_echo', arguments: { text: 'mixed-ok' } });
      expect(result.content).toContainEqual({ type: 'text', text: 'mixed-ok' });
    } finally {
      await client.close();
      await transport.close();
    }
  }, 30_000);

  it('does not expose legacy initialize to an SDK v1 host', async () => {
    expect(existsSync(proxyCli), 'build @agimon-ai/po-mcp-proxy before this contract test').toBe(true);
    const { configPath, environment } = await createConfig();
    const transport = new LegacyStdioClientTransport({
      command: process.execPath,
      args: [proxyCli, 'mcp-serve', '--type', 'stdio', '--proxy-mode', 'flat', '--config', configPath],
      env: environment as Record<string, string>,
      stderr: 'pipe',
    });
    const client = new LegacyClient({ name: 'legacy-host-test', version: '1.0.0' }, { capabilities: {} });
    try {
      await expect(client.connect(transport)).rejects.toThrow();
    } finally {
      await client.close();
      await transport.close();
    }
  }, 30_000);
});
