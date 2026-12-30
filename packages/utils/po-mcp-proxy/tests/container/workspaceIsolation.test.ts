import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { createProxyContainer } from '../../src/container';
import { DefinitionsCacheService } from '../../src/services/DefinitionsCacheService';

const host = {
  ...createNodeProxyHost(),
  registry: {
    request: vi.fn().mockImplementation(async (op: string) => {
      if (op === 'process/register') return { leaseId: crypto.randomUUID(), generation: 1 };
      if (op === 'process/release') return { released: true };
      throw new Error(op);
    }),
  },
};

const root = mkdtempSync(join(tmpdir(), 'mcp-proxy-workspaces-'));
const workspaces = ['one', 'two'].map((name) => join(root, name));
const outputs = workspaces.map((workspace) => join(workspace, 'child.json'));

const child = join(root, 'child.cjs');
writeFileSync(
  child,
  `
const fs = require('node:fs');
const os = require('node:os');
fs.writeFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), project: process.env.PROJECT_PATH, marker: process.env.WORKSPACE_MARKER, unadmitted: process.env.PO_UNADMITTED_MCP_TEST }));
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0' } } }) + '\\n');
  } else if (message.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }) + '\\n');
  } else if (message.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\\n');
  }
});
`,
);

for (const workspace of workspaces) {
  mkdirSync(workspace);
  writeFileSync(join(workspace, '.git'), '');
  writeFileSync(
    join(workspace, 'config.json'),
    JSON.stringify({
      mcpServers: { fixture: { command: process.execPath, args: [child, join(workspace, 'child.json')] } },
    }),
  );
}

afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('independent container workspaces', () => {
  it('keeps a session subdirectory as child pwd while retaining its checkout identity', async () => {
    const workspace = workspaces[0];
    const executionCwd = join(workspace, 'src');
    const relativeCwd = join(executionCwd, 'nested');
    mkdirSync(relativeCwd, { recursive: true });
    const configPath = join(workspace, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { fixture: { command: process.execPath, args: [child, outputs[0]], cwd: 'nested' } },
      }),
    );
    const container = await createProxyContainer({
      host,
      workspaceRoot: workspace,
      executionCwd,
      configFilePath: 'config.json',
      noCache: true,
      startupMode: 'background',
    });
    try {
      await container.connectionsSettled;
      expect(JSON.parse(readFileSync(outputs[0], 'utf8'))).toMatchObject({
        cwd: realpathSync(relativeCwd),
        project: workspace,
      });
    } finally {
      await container.dispose();
      writeFileSync(
        configPath,
        JSON.stringify({
          mcpServers: { fixture: { command: process.execPath, args: [child, outputs[0]] } },
        }),
      );
      rmSync(DefinitionsCacheService.getDefaultCachePath(configPath, host), { force: true });
    }
  });

  it('requires an absolute execution directory', async () => {
    await expect(createProxyContainer({ host, executionCwd: 'relative' })).rejects.toThrow('executionCwd');
  });

  it('keeps child cwd, environment, PROJECT_PATH and default cache scoped to each workspace', async () => {
    vi.stubEnv('PO_UNADMITTED_MCP_TEST', 'must-not-leak');
    expect(process.cwd()).not.toBe(workspaces[0]);
    expect(process.cwd()).not.toBe(workspaces[1]);
    const containers = await Promise.all(
      workspaces.map((workspace, index) =>
        createProxyContainer({
          host,
          workspaceRoot: workspace,
          environment: { WORKSPACE_MARKER: `workspace-${index}`, PROJECT_PATH: '/wrong-project' },
          configFilePath: 'config.json',
          startupMode: 'background',
        }),
      ),
    );
    try {
      await Promise.all(containers.map((container) => container.connectionsSettled));
      for (const [index, workspace] of workspaces.entries()) {
        expect(containers[index].clientManager.getClient('fixture')).toBeDefined();
        expect(JSON.parse(readFileSync(outputs[index], 'utf8'))).toEqual({
          cwd: realpathSync(workspace),
          project: workspace,
          marker: `workspace-${index}`,
        });
      }
      expect(DefinitionsCacheService.getDefaultCachePath(join(workspaces[0], 'config.json'), host)).not.toBe(
        DefinitionsCacheService.getDefaultCachePath(join(workspaces[1], 'config.json'), host),
      );
      expect(process.env.WORKSPACE_MARKER).not.toBe('workspace-0');
      expect(process.env.WORKSPACE_MARKER).not.toBe('workspace-1');
    } finally {
      await Promise.all(containers.map((container) => container.dispose()));
      for (const workspace of workspaces) {
        rmSync(DefinitionsCacheService.getDefaultCachePath(join(workspace, 'config.json'), host), { force: true });
      }
    }
  });
});
